'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  validateForgePocOptions,
  redactRpcUrl,
  parseSlitherJson,
  matchesScope,
} = require('./web3-tools.cjs');

test('validateForgePocOptions builds safe fork-only args and hard-refuses broadcast/key flags', () => {
  const ok = validateForgePocOptions({
    testPath: 'test/Exploit.t.sol',
    testName: 'test_drainVault',
    forkUrl: 'https://eth-mainnet.g.alchemy.com/v2/secretKey123456',
    forkBlock: 19500000,
  });
  assert.deepEqual(ok.args, [
    'test',
    '-vvv',
    '--match-path', 'test/Exploit.t.sol',
    '--match-test', 'test_drainVault',
    '--fork-url', 'https://eth-mainnet.g.alchemy.com/v2/secretKey123456',
    '--fork-block-number', '19500000',
  ]);

  assert.throws(() => validateForgePocOptions({ extraArgs: ['--broadcast'] }), /Refused unsafe Foundry flag/);
  assert.throws(() => validateForgePocOptions({ extraArgs: ['--private-key=0xabc'] }), /Refused unsafe Foundry flag/);
  assert.throws(() => validateForgePocOptions({ extraArgs: ['--mnemonic'] }), /Refused unsafe Foundry flag/);
  assert.throws(() => validateForgePocOptions({ extraArgs: ['--ledger'] }), /Refused unsafe Foundry flag/);
  assert.throws(() => validateForgePocOptions({ testPath: '../escape.sol' }), /Invalid testPath/);
  assert.throws(() => validateForgePocOptions({ forkUrl: 'file:///etc/passwd' }), /http:\/\/ or https:\/\//);
});

test('redactRpcUrl redacts Alchemy/Infura API keys and query tokens', () => {
  assert.equal(
    redactRpcUrl('forge test --fork-url https://eth-mainnet.g.alchemy.com/v2/AbCdEfGh123456'),
    'forge test --fork-url https://eth-mainnet.g.alchemy.com/v2/[REDACTED]',
  );
  assert.equal(
    redactRpcUrl('https://rpc.example.com?api_key=supersecret'),
    'https://rpc.example.com?api_key=[REDACTED]',
  );
});

test('parseSlitherJson filters to in-scope contracts and maps detectors to source-anchored leads', () => {
  const scope = { include: ['src/'], exclude: ['test/', 'lib/'] };
  assert.equal(matchesScope('src/Vault.sol', scope), true);
  assert.equal(matchesScope('test/Vault.t.sol', scope), false);
  assert.equal(matchesScope('lib/openzeppelin/ERC20.sol', scope), false);

  const raw = JSON.stringify({
    success: true,
    results: {
      detectors: [
        {
          check: 'reentrancy-eth',
          impact: 'High',
          confidence: 'Medium',
          description: 'Reentrancy in Vault.withdraw',
          elements: [{ source_mapping: { filename_relative: 'src/Vault.sol', lines: [42, 43] } }],
        },
        {
          check: 'arbitrary-send-eth',
          impact: 'High',
          confidence: 'High',
          description: 'Out of scope mock',
          elements: [{ source_mapping: { filename_relative: 'test/Mock.sol', lines: [10] } }],
        },
      ],
    },
  });

  const parsed = parseSlitherJson(raw, '/repo', scope);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.totalDetectors, 2);
  assert.equal(parsed.leads.length, 1);
  assert.equal(parsed.leads[0].file, 'src/Vault.sol');
  assert.equal(parsed.leads[0].line, 42);
  assert.equal(parsed.leads[0].provenance, 'source-anchored');
});
