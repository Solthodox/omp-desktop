'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// All tests in this file run in their own process and use only temporary app storage.
test.before(async () => { process.env.OMP_AUDIT_STORE_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-warroom-store-')); });
test.after(async () => { await fs.rm(process.env.OMP_AUDIT_STORE_DIR, {recursive:true, force:true}); });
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

test('audit War Room exposes scope/recon state, enforces confirmed scope for Slither, and warns in prompts', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-warroom-recon-'));
  const dispatched = [];
  let srv = null;
  try {
    await fs.mkdir(path.join(repo, 'src'), { recursive: true });
    await fs.mkdir(path.join(repo, '.git', 'info'), { recursive: true });
    await fs.writeFile(
      path.join(repo, 'src', 'Vault.sol'),
      'pragma solidity ^0.8.20;\ncontract Vault {\n  function deposit() external payable {}\n}\n',
      'utf8',
    );
    srv = createAuditWarroomServer({
      cwd: repo,
      profile: 'security',
      onDispatchPrompt: payload => { dispatched.push(payload); },
    });
    const info = await srv.start();
    const base = `http://127.0.0.1:${info.port}`;
    const headers = { 'X-Audit-Token': info.token, 'Content-Type': 'application/json' };

    // Missing scope: state reports missing + blocked recon, prompt warns instead of broadening to defaults
    const initialState = await (await fetch(`${base}/api/state`, { headers })).json();
    assert.equal(initialState.scopeStatus, 'missing');
    assert.equal(initialState.reconStatus.state, 'blocked');

    const promptMissing = await fetch(`${base}/api/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'recon' }),
    });
    assert.equal(promptMissing.status, 200);
    assert.match(dispatched.at(-1).prompt, /UNCONFIRMED/);
    assert.doesNotMatch(dispatched.at(-1).prompt, /Scope: src\/, contracts\//);

    // Slither refuses while scope is missing and records a skipped receipt
    const skippedSlither = await fetch(`${base}/api/slither`, { method: 'POST', headers, body: '{}' });
    assert.equal(skippedSlither.status, 400);
    const skippedData = await skippedSlither.json();
    assert.equal(skippedData.ok, false);
    assert.equal(skippedData.receipt.status, 'skipped');
    assert.match(skippedData.error, /Confirm \.omp-audit\/scope\.json/);

    // Explicitly empty scope persists and returns the scope object in the response
    const emptyScopeRes = await fetch(`${base}/api/scope`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ include: [], exclude: ['test/'] }),
    });
    assert.equal(emptyScopeRes.status, 200);
    const emptyScopeData = await emptyScopeRes.json();
    assert.deepEqual(emptyScopeData.scope.include, []);
    assert.equal(emptyScopeData.scopeStatus, 'explicitly-empty');

    const emptyState = await (await fetch(`${base}/api/state`, { headers })).json();
    assert.equal(emptyState.scopeStatus, 'explicitly-empty');
    assert.equal(emptyState.reconStatus.state, 'blocked');
    const promptEmpty = await fetch(`${base}/api/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'recon' }),
    });
    assert.equal(promptEmpty.status, 200);
    assert.match(dispatched.at(-1).prompt, /BLOCKED: .*explicitly empty/);
    assert.doesNotMatch(dispatched.at(-1).prompt, /Scope: src\/, contracts\//);

    // Named Stage 2 dispatch is refused unless Recon is ready
    const blockedHunt = await fetch(`${base}/api/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'vibe-hunt', prompt: 'custom hunt text' }),
    });
    assert.equal(blockedHunt.status, 409);
    const blockedHuntData = await blockedHunt.json();
    assert.equal(blockedHuntData.ok, false);
    assert.equal(blockedHuntData.reconState, 'blocked');
    assert.match(blockedHuntData.error, /requires a ready Recon snapshot/);

    // Invalid scope.json is surfaced as invalid, not silently defaulted
    await fs.writeFile(path.join(repo, '.omp-audit', 'scope.json'), '{bad json', 'utf8');
    const invalidState = await (await fetch(`${base}/api/state`, { headers })).json();
    assert.equal(invalidState.scopeStatus, 'invalid');
    assert.equal(invalidState.reconStatus.state, 'blocked');
    const promptInvalid = await fetch(`${base}/api/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'recon' }),
    });
    assert.equal(promptInvalid.status, 200);
    assert.match(dispatched.at(-1).prompt, /BLOCKED: .*invalid/);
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

test('human HTTP and Desktop IPC share receipts, reject path input and cannot cross workspaces', async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),'omp-static-ui-'));
  const srv = createAuditWarroomServer({cwd});
  t.after(async () => { await srv.stop(); await fs.rm(cwd,{recursive:true,force:true}); });
  await fs.mkdir(path.join(cwd,'src'));
  await fs.writeFile(path.join(cwd,'src','Token.sol'),'contract Token {}');
  const {url,token} = await srv.start();
  const call = async (route, body, auth = true) => {
    const res = await fetch(new URL(route,url), {
      method:body === undefined ? 'GET':'POST',
      headers:{...(auth ? {'x-audit-token':token}:{}),'content-type':'application/json'},
      body:body === undefined ? undefined : JSON.stringify(body),
    });
    return [res.status,await res.json()];
  };
  for (const route of ['/api/static/run','/api/static/artifacts','/api/scope'])
    assert.equal((await call(route,{},false))[0],403);
  const [approvalStatus,approval] = await call('/api/scope',{scope:{include:['src/'],exclude:[]}});
  assert.equal(approvalStatus,200);
  assert.equal(approval.scopeApproval.approvedBy,'warroom-human');
  const [stateStatus,state] = await call('/api/state');
  assert.equal(stateStatus,200);
  assert.equal(state.scopeRevision,approval.scopeRevision);
  assert.equal((await call('/api/static/artifacts',{path:'unapproved.json'}))[0],400);
  assert.equal((await call('/api/static/run',{engines:['aderyn'],approved:true}))[0],400);
  const req = {engines:['aderyn'],expectedScopeRevision:state.scopeRevision,
    expectedSourceRevision:state.reconStatus.sourceRevision,requestId:'ui-integration-1'};
  const [status,payload] = await call('/api/static/run',req);
  assert.equal(status,200); assert.equal(payload.result.status,'skipped');
  const ui = require('./audit-ui-state.cjs'), registered = new Map(), trustedEvent={};
  ui.registerStaticIpc({
    ipcMain:{handle:(key,fn) => registered.set(key,fn)},
    trusted:e => assert.equal(e,trustedEvent,'untrusted renderer'),
    activeAuditCwd:() => cwd, stale:() => ({status:'stale'}),
  });
  const run=registered.get('omp:audit-run-static'), upload=registered.get('omp:audit-import-aderyn');
  await assert.rejects(() => run({}, {cwd,...req}), /untrusted renderer/);
  assert.equal((await run(trustedEvent,{cwd:cwd+'-other',...req})).status,'stale');
  assert.equal((await upload(trustedEvent,{cwd,path:'unapproved.json'})).status,'error');
  const replay=await run(trustedEvent,{cwd,...req});
  assert.equal(replay.status,'ready');
  assert.equal(replay.result.runId,payload.result.runId);
  const now=await ui.readState(cwd);
  assert.equal(now.staticAnalysis.attempt?.runId || now.staticAnalysis.latest?.runId,payload.result.runId);
  assert.deepEqual(now.findings,[]);
});

test('SSE sees an out-of-process SQLite generation with no workspace file or legacy notification', {timeout:12000}, async t => {
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'omp-audit-db-events-'));
  const srv=createAuditWarroomServer({cwd});
  const controller=new AbortController();
  const deadline=setTimeout(() => controller.abort(),9500);
  t.after(async()=>{clearTimeout(deadline); controller.abort(); await srv.stop(); await fs.rm(cwd,{recursive:true,force:true});});
  const {url,token}=await srv.start();
  const response=await fetch(new URL('/api/events',url),{headers:{'x-audit-token':token},signal:controller.signal});
  const reader=response.body.getReader();
  let buffer='';
  async function nextState() {
    for (;;) {
      const split=buffer.indexOf('\n\n');
      if(split>=0) {
        const frame=buffer.slice(0,split); buffer=buffer.slice(split+2);
        if(frame.startsWith('event: state\ndata: ')) return JSON.parse(frame.slice(19));
        continue;
      }
      const {value,done}=await reader.read();
      if(done)throw Error('SSE ended before the committed generation was delivered.');
      buffer+=new TextDecoder().decode(value);
    }
  }
  const initial=await nextState();
  assert.equal(initial.generation,0);
  // The child updates only the private database, not this process or workspace.
  await require('node:util').promisify(require('node:child_process').execFile)(process.execPath,['-e',
    "require(process.argv[1]).mutateAuditState(process.argv[2],s=>{s.slitherSeq+=1}).catch(e=>{console.error(e);process.exitCode=1})",
    require.resolve('./audit-store.cjs'),cwd]);
  const next=await nextState();
  assert.equal(next.generation,1);
  await assert.rejects(fs.stat(path.join(cwd,'.omp-audit')),{code:'ENOENT'});
});

test('War Room reopens a refuted finding only with both fresh reason and evidence', async t => {
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'omp-triage-'));
  const server=createAuditWarroomServer({cwd});
  t.after(async()=>{await server.stop();await fs.rm(cwd,{recursive:true,force:true});});
  const {url,token}=await server.start();
  const original=(await postLead(cwd,{title:'Review note',file:'src/Example.sol',line:1,
    provenance:'refuted',refutationReason:'Original evidence was invalid.'})).finding;
  const triage=async (extra={}) => {
    const res=await fetch(new URL('/api/finding/status',url),{method:'POST',headers:{'x-audit-token':token,
      'content-type':'application/json'},body:JSON.stringify({id:original.id,provenance:'survived',
      expectedRowVersion:original.rowVersion,...extra})});
    return [res.status,await res.json()];
  };
  for (const fields of [{},{reopenEvidence:'review-note-1'},{reopenReason:'New evidence'},{reopenReason:'New evidence',reopenEvidence:'  '}]) {
    const [status,payload]=await triage(fields);
    assert.equal(status,400);
    assert.match(payload.error,/reason and a new evidence reference/);
  }
  const fields={reopenReason:'Reviewed source again',reopenEvidence:'review-note-1'};
  const [status,result]=await triage(fields);
  assert.equal(status,200);
  assert.equal(result.finding.provenance,'survived');
  assert.equal(result.finding.refutationReason,null);
  assert.ok(result.finding.notes.includes('Reopened: Reviewed source again [review-note-1]'));
  assert.equal((await triage(fields))[0],409);
});

test('War Room SSE invalidates ready Recon on source and scope changes without a DB write', {timeout:14000}, async t => {
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'omp-audit-input-events-'));
  const {writeScope}=require('./audit-schema.cjs');
  const {saveReconSnapshot,getReconStatus}=require('./audit-recon.cjs');
  await fs.mkdir(path.join(cwd,'src'));
  const source=path.join(cwd,'src','Example.sol');
  await fs.writeFile(source,'contract Example {}');
  await writeScope(cwd,{include:['src/']});
  const revisions=await getReconStatus(cwd);
  const published=await saveReconSnapshot(cwd,{publish:true,expectedScopeRevision:revisions.scopeRevision,
    expectedSourceRevision:revisions.sourceRevision,components:[{name:'Example',file:'src/Example.sol'}],
    entryPoints:[{contract:'Example',fn:'constructor',file:'src/Example.sol',line:1}],
    invariants:[{description:'No mutable state.'}]});
  assert.equal(published.ok,true,JSON.stringify(published));
  const server=createAuditWarroomServer({cwd});
  const controller=new AbortController();
  const deadline=setTimeout(()=>controller.abort(),11000);
  t.after(async()=>{clearTimeout(deadline);controller.abort();await server.stop();await fs.rm(cwd,{recursive:true,force:true});});
  const {url,token}=await server.start();
  const response=await fetch(new URL('/api/events',url),{headers:{'x-audit-token':token},signal:controller.signal});
  const reader=response.body.getReader();
  const text=new TextDecoder();
  let buffer='';
  async function nextState(want) {
    for (;;) {
      const split=buffer.indexOf('\n\n');
      if(split>=0) {
        const frame=buffer.slice(0,split); buffer=buffer.slice(split+2);
        if(frame.startsWith('event: state\ndata: ')) {
          const state=JSON.parse(frame.slice(19));
          if(state.reconStatus.state===want)return state;
        }
        continue;
      }
      const {value,done}=await reader.read();
      if(done)throw Error('SSE ended before the input change was visible.');
      buffer+=text.decode(value,{stream:true});
    }
  }
  const ready=await nextState('ready');
  await fs.appendFile(source,'\n// New revision');
  const stale=await nextState('stale');
  assert.equal(stale.generation,ready.generation);
  assert.notEqual(stale.reconStatus.sourceRevision,ready.reconStatus.sourceRevision);
  const request=await fetch(new URL('/api/prompt',url),{method:'POST',headers:{'x-audit-token':token,
    'content-type':'application/json'},body:JSON.stringify({kind:'vibe-hunt'})});
  assert.equal(request.status,409);
  assert.equal((await request.json()).reconState,'stale');
  await fs.writeFile(path.join(cwd,'.omp-audit','scope.json'),JSON.stringify({include:['src/'],exclude:['test/']}));
  const blocked=await nextState('blocked');
  assert.equal(blocked.generation,ready.generation);
  assert.equal(blocked.scopeStatus,'proposal');
});

test('War Room exposes hunt status, dispatches coordinator director prompt on ready Recon, and starts/cancels hunts', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-warroom-hunt-'));
  const { writeScope } = require('./audit-schema.cjs');
  const { saveReconSnapshot, getReconStatus } = require('./audit-recon.cjs');
  await fs.mkdir(path.join(cwd, 'src'));
  await fs.writeFile(path.join(cwd, 'src', 'Vault.sol'), [
    'pragma solidity ^0.8.20;',
    'contract Vault {',
    '  function deposit() external payable {}',
    '  function sweep(address to) external { payable(to).transfer(address(this).balance); }',
    '}',
  ].join('\n'));
  await writeScope(cwd, { include: ['src/'], exclude: [] });
  const revisions = await getReconStatus(cwd);
  const published = await saveReconSnapshot(cwd, {
    publish: true,
    expectedScopeRevision: revisions.scopeRevision,
    expectedSourceRevision: revisions.sourceRevision,
    components: [{ id: 'CMP-1', name: 'Vault', file: 'src/Vault.sol', assetFlows: ['ETH'] }],
    entryPoints: [
      { id: 'EP-1', contract: 'Vault', fn: 'deposit', file: 'src/Vault.sol', line: 3 },
      { id: 'EP-2', contract: 'Vault', fn: 'sweep', file: 'src/Vault.sol', line: 4 },
    ],
    invariants: [{ id: 'INV-1', category: 'enforced-guard', description: 'Only owner sweeps' }],
  });
  assert.equal(published.ok, true, JSON.stringify(published.errors));
  const dispatched = [];
  const server = createAuditWarroomServer({ cwd, onDispatchPrompt: payload => dispatched.push(payload) });
  t.after(async () => { await server.stop(); await fs.rm(cwd, { recursive: true, force: true }); });
  const { url, token } = await server.start();
  const call = async (route, body = {}, auth = true) => {
    const res = await fetch(new URL(route, url), {
      method: 'POST',
      headers: { ...(auth ? { 'x-audit-token': token } : {}), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return [res.status, await res.json()];
  };
  const state = await (await fetch(new URL('/api/state', url), { headers: { 'x-audit-token': token } })).json();
  assert.equal(state.huntStatus.state, 'none');
  const html = await (await fetch(url)).text();
  assert.match(html, /id="hunt-card"/);
  assert.match(html, /id="btn-cancel-hunt"/);

  const [status1, payload1] = await call('/api/prompt', { kind: 'vibe-hunt', prompt: 'caller prose must be ignored' });
  assert.equal(status1, 200);
  assert.equal(payload1.ok, true);
  assert.match(payload1.huntRunId, /^H-[a-f0-9]{8}$/);
  assert.equal(payload1.reused, false);
  assert.equal(payload1.huntStatus, 'pending');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].kind, 'vibe-hunt');
  assert.equal(dispatched[0].huntRunId, payload1.huntRunId);
  assert.equal(dispatched[0].reused, false);
  assert.equal(dispatched[0].huntStatus, 'pending');
  assert.doesNotMatch(dispatched[0].prompt, /caller prose must be ignored/);
  assert.match(dispatched[0].prompt, new RegExp(`Hunt run: ${payload1.huntRunId}`));
  for (const laneId of ['access-control', 'accounting-rounding', 'oracle-price', 'reentrancy-state',
    'external-integration', 'upgrade-init', 'dos-limits', 'invariants-coverage', 'gap-closure']) {
    assert.ok(dispatched[0].prompt.includes(laneId), `prompt missing ${laneId}`);
  }
  assert.match(dispatched[0].prompt, /audit-gap-closure-2/);

  const [status2, payload2] = await call('/api/prompt', { kind: 'vibe-hunt', prompt: 'second prose' });
  assert.equal(status2, 200);
  assert.equal(payload2.reused, true);
  assert.equal(payload2.huntRunId, payload1.huntRunId);
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[1].reused, true);

  const [startStatus, started] = await call('/api/hunt/start');
  assert.equal(startStatus, 200);
  assert.equal(started.ok, true);
  assert.equal(started.result.reused, true);
  assert.equal(started.result.state, 'pending');
  assert.equal(started.result.runId, payload1.huntRunId);
  assert.ok(started.result.prompt.includes(payload1.huntRunId));
  const startedState = await (await fetch(new URL('/api/state', url), { headers: { 'x-audit-token': token } })).json();


  const [cancelStatus, cancelled] = await call('/api/hunt/cancel');
  assert.equal(cancelStatus, 200);
  assert.equal(cancelled.result.state, 'cancelled');
  const afterCancel = await (await fetch(new URL('/api/state', url), { headers: { 'x-audit-token': token } })).json();
  assert.equal(afterCancel.huntStatus.state, 'cancelled');

  const [startAgainStatus, restarted] = await call('/api/hunt/start');
  assert.equal(startAgainStatus, 200);
  assert.equal(restarted.result.reused, false);
  assert.equal(restarted.result.state, 'pending');
  assert.notEqual(restarted.result.runId, payload1.huntRunId);
  assert.equal((await call('/api/hunt/cancel', {}, false))[0], 403);
});
