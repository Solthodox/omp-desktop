'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  stripSolidityCommentsAndStrings,
  extractEnclosingSymbol,
  citeCheckFinding,
} = require('./solidity-verify.cjs');

const SAMPLE_SOL = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract Vault {
    address public owner;

    // require(msg.sender == owner, "onlyOwner in comment")
    /* nonReentrant in block comment */
    function withdraw(uint256 amount) external nonReentrant {
        string memory msgText = "onlyOwner";
        payable(msg.sender).transfer(amount);
    }
}
`;

test('stripSolidityCommentsAndStrings preserves exact line count and strips comments/strings', () => {
  const stripped = stripSolidityCommentsAndStrings(SAMPLE_SOL);
  assert.equal(stripped.split('\n').length, SAMPLE_SOL.split('\n').length);
  assert.equal(stripped.includes('onlyOwner'), false);
  assert.equal(stripped.includes('nonReentrant in block comment'), false);
  assert.equal(stripped.includes('external nonReentrant'), true);
});

test('extractEnclosingSymbol identifies contract, function, visibility, and modifiers', () => {
  const sym = extractEnclosingSymbol(SAMPLE_SOL, 11);
  assert.equal(sym.contractName, 'Vault');
  assert.equal(sym.functionName, 'withdraw');
  assert.equal(sym.visibility, 'external');
  assert.deepEqual(sym.modifiers, ['nonReentrant']);
});

test('citeCheckFinding catches hallucinated guards in comments/strings and verifies real guards', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-sol-'));
  try {
    await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'src', 'Vault.sol'), SAMPLE_SOL, 'utf8');

    const fakeGuard = await citeCheckFinding(cwd, {
      file: 'src/Vault.sol',
      line: 11,
      claimedGuard: 'onlyOwner',
    });
    assert.equal(fakeGuard.verified, false);
    assert.equal(fakeGuard.guardFoundInCode, false);
    assert.equal(fakeGuard.guardOnlyInComment, true);
    assert.match(fakeGuard.reason, /Hallucinated guard/i);

    const realGuard = await citeCheckFinding(cwd, {
      file: 'src/Vault.sol',
      line: 11,
      claimedGuard: 'nonReentrant',
    });
    assert.equal(realGuard.verified, true);
    assert.equal(realGuard.guardFoundInCode, true);
    assert.equal(realGuard.enclosing.functionName, 'withdraw');

    // Path traversal must be refused
    await assert.rejects(() => citeCheckFinding(cwd, { file: '../etc/passwd', line: 1 }));
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
