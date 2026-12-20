'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { redactSensitive, renderBountyReport, exportBountyReport } = require('./bounty-report.cjs');

test('redactSensitive removes home paths, RPC keys, and bearer tokens', () => {
  const raw = 'Ran from /home/alice/repo with https://eth-mainnet.g.alchemy.com/v2/mySecretKey1234 and Bearer tok_1234567890abcdef';
  const clean = redactSensitive(raw);
  assert.equal(clean.includes('/home/alice/'), false);
  assert.equal(clean.includes('mySecretKey1234'), false);
  assert.equal(clean.includes('tok_1234567890abcdef'), false);
  assert.match(clean, /~\/repo/);
  assert.match(clean, /\[REDACTED\]/);
});

test('renderBountyReport & exportBountyReport format Immunefi and Code4rena drafts safely', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-report-'));
  try {
    const finding = {
      id: 'F-deadbeef',
      title: 'Unprotected sweep allows draining vault',
      file: 'src/Vault.sol',
      line: 42,
      vulnClass: 'access-control',
      provenance: 'source-anchored',
      claimedSeverity: 'critical',
      effectiveSeverity: 'high',
      severityCapped: true,
      smoke: 2,
      summary: 'Anyone can call sweep() at /home/alice/vault/src/Vault.sol.',
      impact: 'Complete loss of vault funds.',
      recommendation: 'Add onlyOwner modifier.',
    };
    const scope = { programName: 'Vault Bounty', platform: 'immunefi' };

    const imm = await exportBountyReport(cwd, finding, scope, 'immunefi');
    assert.equal(imm.relPath, '.omp-audit/reports/F-deadbeef-immunefi.md');
    assert.match(imm.markdown, /DRAFT — NOT YET POC-PROVEN/);
    assert.match(imm.markdown, /## Brief \/ Intro/);
    assert.equal(imm.markdown.includes('/home/alice/'), false);

    const c4 = renderBountyReport({ ...finding, provenance: 'poc-proven', effectiveSeverity: 'critical', severityCapped: false }, scope, 'code4rena');
    assert.equal(c4.includes('DRAFT — NOT YET POC-PROVEN'), false);
    assert.match(c4, /^# \[H\] Unprotected sweep/m);
    assert.match(c4, /## Recommended Mitigation Steps/);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
