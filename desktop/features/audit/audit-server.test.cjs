'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createAuditWarroomServer } = require('./audit-server.cjs');
const { postLead } = require('./audit-schema.cjs');

test('audit War Room server binds loopback-only, enforces token, serves UI, API, source snippets, cite-check, export, and prompt dispatch', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-warroom-'));
  let dispatched = null;
  let openedExternal = null;
  let srv = null;
  try {
    await fs.mkdir(path.join(repo, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(repo, 'src', 'Vault.sol'),
      [
        'pragma solidity ^0.8.20;',
        'contract Vault {',
        '  function sweep(address to) external {',
        '    // require(msg.sender == owner);',
        '    payable(to).transfer(address(this).balance);',
        '  }',
        '}',
      ].join('\n'),
      'utf8',
    );

    srv = createAuditWarroomServer({
      cwd: repo,
      profile: 'security',
      onDispatchPrompt: payload => { dispatched = payload; },
      onOpenExternal: url => { openedExternal = url; },
    });
    const info = await srv.start();
    assert.match(info.url, /^http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]{48}$/);
    const base = `http://127.0.0.1:${info.port}`;

    // 1. Unauthorized requests without token are rejected
    const noTokHome = await fetch(`${base}/`);
    assert.equal(noTokHome.status, 403);
    const noTokApi = await fetch(`${base}/api/state`);
    assert.equal(noTokApi.status, 403);

    // 2. Authorized HTML & static assets load cleanly
    const home = await fetch(info.url);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /Web3 Audit War Room/);

    const js = await fetch(`${base}/warroom.js`);
    assert.equal(js.status, 200);

    const headers = { 'X-Audit-Token': info.token, 'Content-Type': 'application/json' };

    // 3. Save scope & verify state
    const scopeRes = await fetch(`${base}/api/scope`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ include: ['src/**'], exclude: ['test/**'], forkBlock: 21000000 }),
    });
    assert.equal(scopeRes.status, 200);

    // 4. Post a lead directly to disk (simulating OMP extension audit_post_lead)
    const posted = await postLead(repo, {
      title: 'Unprotected sweep()',
      file: 'src/Vault.sol',
      line: 5,
      vulnClass: 'access-control',
      severity: 'critical',
      provenance: 'source-anchored',
    });

    const stateRes = await fetch(`${base}/api/state`, { headers });
    const state = await stateRes.json();
    assert.equal(state.status, 'ready');
    assert.equal(typeof state.tools?.forge?.available, 'boolean');
    assert.equal(typeof state.tools?.slither?.available, 'boolean');
    assert.equal(state.findings.length, 1);
    assert.equal(state.findings[0].id, posted.finding.id);

    // 5. Source snippet works inside workspace and blocks path traversal
    const srcRes = await fetch(`${base}/api/source?file=src/Vault.sol&line=5`, { headers });
    assert.equal(srcRes.status, 200);
    const srcData = await srcRes.json();
    assert.equal(srcData.ok, true);
    assert.equal(srcData.enclosing.functionName, 'sweep');
    assert.ok(srcData.lines.some(l => l.line === 5 && l.text.includes('payable(to).transfer')));

    const escRes = await fetch(`${base}/api/source?file=../../etc/passwd&line=1`, { headers });
    assert.equal(escRes.status, 400);

    // 6. Cite-check catches comment-only guard
    const citeRes = await fetch(`${base}/api/cite-check`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        findingId: posted.finding.id,
        file: 'src/Vault.sol',
        line: 5,
        claimedGuard: 'require(msg.sender == owner)',
      }),
    });
    assert.equal(citeRes.status, 200);
    const citeData = await citeRes.json();
    assert.equal(citeData.result.verified, false);
    assert.equal(citeData.result.guardOnlyInComment, true);

    // 7. Export report + read back via /api/report
    const expRes = await fetch(`${base}/api/export`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ findingId: posted.finding.id, format: 'immunefi' }),
    });
    assert.equal(expRes.status, 200);
    const expData = await expRes.json();
    assert.match(expData.relPath, /^\.omp-audit\/reports\/F-.*-immunefi\.md$/);

    const reportName = path.basename(expData.relPath);
    const repRes = await fetch(`${base}/api/report?name=${encodeURIComponent(reportName)}`, { headers });
    assert.equal(repRes.status, 200);
    const repData = await repRes.json();
    assert.match(repData.markdown, /Unprotected sweep\(\)/);

    // 8. Prompt dispatch + pop-out external callback
    const promptRes = await fetch(`${base}/api/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'recon' }),
    });
    assert.equal(promptRes.status, 200);
    assert.equal(dispatched.kind, 'recon');
    assert.match(dispatched.prompt, /audit_situation_report/);

    const popRes = await fetch(`${base}/api/open-external`, { method: 'POST', headers, body: '{}' });
    assert.equal(popRes.status, 200);
    assert.equal(openedExternal, info.url);
  } finally {
    if (srv) await srv.stop();
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('audit War Room SSE streams initial state and tears down cleanly on stop()', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-sse-'));
  const srv = createAuditWarroomServer({ cwd: repo, profile: 'security' });
  try {
    const info = await srv.start();
    const firstChunk = await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${info.port}/api/events?token=${info.token}`, res => {
        let buf = '';
        res.on('data', chunk => {
          buf += chunk.toString('utf8');
          if (buf.includes('event: state')) {
            resolve(buf);
            req.destroy();
          }
        });
      });
      req.on('error', reject);
    });
    assert.match(firstChunk, /event: state/);
    assert.match(firstChunk, /"status":"ready"/);
  } finally {
    await srv.stop();
    await fs.rm(repo, { recursive: true, force: true });
  }
});
