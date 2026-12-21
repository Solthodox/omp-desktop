'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const { languageFor, tokenize, limits } = require('./syntax-preview.js');

function checked(source, hint) {
  const rows = tokenize(source, hint);
  assert.ok(Array.isArray(rows), `expected highlighted ${hint}`);
  assert.deepEqual(rows.map(row => row.map(token => token.text).join('')), source.split('\n'));
  const roles = new Set(['', 'keyword', 'type', 'literal', 'string', 'number', 'comment', 'function', 'property', 'tag', 'meta', 'add', 'remove']);
  for (const row of rows) for (const token of row) {
    assert.ok(roles.has(token.kind), token.kind);
    assert.deepEqual(Object.keys(token).sort(), ['kind', 'text']);
  }
  return rows;
}

test('selects language by extension or fence info and refuses unknown keys', () => {
  const cases = {
    'lib/worker.CJS': 'javascript', 'D:\\app\\test.MJS': 'javascript', 'packages/name.d.ts': 'typescript',
    jsx: 'jsx', tsx: 'tsx', 'App.TSX': 'tsx', js: 'javascript', 'package-lock.json': 'json',
    '.github/workflows/ci.yml': 'yaml', 'src/Vault.sol': 'solidity', 'readme.md': 'markdown',
    'config.xml': 'xml', 'assets/icon.svg': 'xml', 'build.bash': 'shell',
  };
  for (const [name, language] of Object.entries(cases)) assert.equal(languageFor(name), language);
  for (const name of ['', 'report.odd', 'toString', 'constructor', '__proto__', 'map.js.bak', 'txt', {}, null]) {
    assert.equal(languageFor(name), '');
    assert.equal(tokenize('const x = 4', name), null);
  }
});

test('colors code languages, configs, markup, markdown and diffs without changing the source', () => {
  const cases = [
    ['app.cjs', 'const name = make(42); // example', ['keyword', 'function', 'number', 'comment']],
    ['view.tsx', 'export const node = <Widget count={3} title="ok" />;', ['keyword', 'tag', 'property', 'number', 'string']],
    ['model.ts', 'type Size = number; function size(x: Size) { return x; }', ['keyword', 'type', 'function']],
    ['sample.json', '{"a":false,"b":"hello","c":21}', ['property', 'literal', 'string', 'number']],
    ['theme.css', '.panel { background-color: #0a0; opacity: 0.6 }', ['tag', 'property', 'number']],
    ['test.html', '<main title="question">Sample</main>', ['tag', 'property', 'string']],
    ['config.xml', '<?xml version="1.0"?>\n<data num="x"/>', ['meta', 'tag', 'property', 'string']],
    ['notes.md', '# Notes\n\n- [x] see `local`', ['meta', 'keyword', 'string']],
    ['task.py', 'def work(x):\n    return str(x or None)  # note', ['keyword', 'function', 'literal', 'comment']],
    ['setup.sh', '#!/bin/sh\necho "$HOME" $USER', ['comment', 'keyword', 'string', 'property']],
    ['ci.yaml', 'job-name: "review"\nneed: false # optional', ['property', 'string', 'literal', 'comment']],
    ['cfg.toml', 'max_time = 155\ntext = "ok"', ['property', 'number', 'string']],
    ['Vault.sol', 'contract Vault { function balance(uint256 n) external view returns (bool) { return n > 0; } }', ['keyword', 'type', 'function', 'number']],
    ['main.go', 'func sum(x int) int { return x + 2 }', ['keyword', 'function', 'type', 'number']],
    ['src.rs', 'pub fn show() { /* hi */ }', ['keyword', 'function', 'comment']],
    ['parts.diff', '--- a\n+++ b\n-a\n+b\n@@ -1 +1 @@', ['add', 'remove', 'meta']],
  ];
  for (const [name, source, kinds] of cases) {
    const seen = new Set(checked(source, name).flat().map(token => token.kind));
    for (const kind of kinds) assert.ok(seen.has(kind), `${name}: ${kind}`);
  }
});

test('carries multiline lexing within a file but never between texts', () => {
  const [a, b, c] = checked('/* open\n# /* still a comment\n */ const x = `literal`;', 'js');
  assert.equal(a[0].kind, 'comment'); assert.equal(b[0].kind, 'comment');
  assert.equal(c[0].kind, 'comment'); assert.equal(c.find(x => x.text === 'const').kind, 'keyword');
  assert.equal(checked('const x = "ok";', 'js')[0][0].kind, 'keyword');

  const template = checked('const x = `title\n // body`; // note', 'js');
  assert.equal(template[1][0].kind, 'string');
  assert.equal(template[1].at(-1).kind, 'comment');
  const docstring = checked('x = """title\n# still text"""\n# note', 'python');
  assert.equal(docstring[1][0].kind, 'string');
  assert.equal(docstring[2][0].kind, 'comment');
  const markup = checked('<root\n key="v">\n<!-- hello\n world -->\n</root>', 'xml');
  assert.equal(markup[1].find(token => token.text === 'key').kind, 'property');
  assert.equal(markup[3][0].kind, 'comment');
  assert.equal(markup[4][0].kind, 'tag');
});

test('preserves blank and trailing lines, CRLF, tabs, non-ASCII and literal angle brackets', () => {
  for (const text of ['', 'a', '\n\n', ' \t\r\n', ' \t😀\r\n\nconst λ = "<synthetic-tag>";\r\n\n']) {
    checked(text, 'javascript');
  }
});

test('keeps a fixed cost budget for long, many-line, dense and oversized inputs', () => {
  for (const text of ['x'.repeat(limits.lineChars + 1), 'x\n'.repeat(limits.lines + 1),
    ('a;'.repeat(25) + '\n').repeat(Math.ceil((limits.chars + 1) / 50)),
    ('1;'.repeat(125) + '\n').repeat(Math.ceil((limits.tokens + 1) / 250))]) {
    assert.equal(tokenize(text, 'js'), null);
  }
  assert.ok(tokenize('1\n'.repeat(1050), 'js'));
});

test('browser API works without DOM, Node, file, process or network privileges', () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('./syntax-preview.js'), 'utf8'), { window });
  const rows = window.ompFileSyntax.tokenize('<item key="value"/>', 'xml');
  assert.equal(rows[0].map(token => token.text).join(''), '<item key="value"/>');
  assert.equal(rows[0].find(token => token.kind === 'property').text, 'key');
});

test('identifies Solidity from real paths, fence aliases, and explicit MIME without content sniffing', () => {
  for (const hint of ['src/vault/VAULT.SOL', 'C:\\project\\Vault.SoL', 'sol', 'SoLiDiTy', 'language-solidity',
    'text/x-solidity; charset=utf-8', 'application/x-solidity', 'text/solidity']) {
    assert.equal(languageFor(hint), 'solidity', hint);
    assert.deepEqual(checked('contract Drawer {}', hint)[0].find(x => x.text === 'Drawer'), { text: 'Drawer', kind: 'type' });
  }
  for (const hint of ['Vault.sol.bak', 'text/plain', 'application/octet-stream', '../src/notsol']) {
    assert.equal(tokenize('pragma solidity ^0.8.28;', hint), null);
  }
});

test('Solidity source roles cover types, multiline declarations, callables, storage and language literals', () => {
  const source = [
    'pragma solidity >=0.8.24 <0.9.0;',
    'interface lowerInterface {} library lowerLib {}',
    'type coins is uint128; abstract contract lowerVault is lowerInterface {',
    '    event Transfer(address indexed who, bytes32 id); error Denied(address who);',
    '    modifier guarded { _; } struct details { bytes data; }',
    '    mapping(address => uint256) internal ledger; bool transient busy;',
    '    uint8 public immutable Limit; string private constant Caption = unicode"Hi";',
    '    function /* name spans a comment */',
    '       spend(bytes calldata data, details storage info) external guarded returns (coins) {',
    '       bytes memory scratch = hex"dead"; ledger[msg.sender] += 1_000 ether;',
    '       if (busy) revert Denied(msg.sender); emit Transfer(msg.sender, bytes32(0xBEEF));',
    '       return coins.wrap(0); }',
    '}',
  ].join('\n');
  const rows = checked(source, 'src/contracts/Drawer.SOL');
  function expect(row, kind, ...names) {
    for (const name of names) assert.ok(rows[row].some(t => t.kind === kind && t.text === name), row + ': ' + name + ' -> ' + kind);
  }
  expect(0, 'keyword', 'pragma'); expect(0, 'meta', 'solidity'); expect(0, 'number', '0.8.24', '0.9.0');
  expect(1, 'keyword', 'interface', 'library'); expect(1, 'type', 'lowerInterface', 'lowerLib');
  expect(2, 'type', 'coins', 'lowerVault', 'uint128', 'lowerInterface');
  expect(3, 'keyword', 'event', 'error', 'indexed'); expect(3, 'type', 'address', 'bytes32'); expect(3, 'function', 'Transfer', 'Denied');
  expect(4, 'keyword', 'modifier', 'struct'); expect(4, 'function', 'guarded'); expect(4, 'type', 'details', 'bytes');
  expect(5, 'keyword', 'mapping', 'internal', 'transient'); expect(5, 'type', 'address', 'uint256', 'bool');
  expect(6, 'keyword', 'public', 'immutable', 'private', 'constant'); expect(6, 'string', 'unicode"Hi"');
  expect(7, 'keyword', 'function'); expect(7, 'comment', '/* name spans a comment */');
  expect(8, 'function', 'spend', 'guarded'); expect(8, 'keyword', 'calldata', 'storage', 'external'); expect(8, 'type', 'details', 'coins');
  expect(9, 'keyword', 'memory'); expect(9, 'string', 'hex"dead"'); expect(9, 'literal', 'msg', 'ether');
  expect(9, 'property', 'sender'); expect(9, 'number', '1_000');
  expect(10, 'function', 'Denied', 'Transfer'); expect(10, 'type', 'bytes32'); expect(10, 'number', '0xBEEF');
  expect(11, 'type', 'coins'); expect(11, 'function', 'wrap');
  assert.deepEqual(checked('guarded', 'sol')[0], [{ kind: '', text: 'guarded' }], 'symbol roles are not shared between files');
});

test('NatSpec tags are distinct from ordinary comments/quoted text; multiline offsets and CRLF stay intact', () => {
  const input = [
    '/// @title Drawer',
    '/** @notice Contact team@example.org.',
    ' * @param amount Local sample.',
    ' * @custom:review-id metadata */ contract Box {',
    '  // Examples: @dev, @title; untrusted literal text.',
    '  /* @return Ordinary block. */ string s = "@notice <tag>";',
    '  /// @inheritdoc Base',
    '  /// @dev Names are descriptive.',
    '}',
  ].join('\r\n');
  const rows = checked(input, 'text/x-solidity');
  assert.deepEqual(rows.map(row => row.filter(t => t.kind === 'tag').map(t => t.text)),
    [['@title'], ['@notice'], ['@param'], ['@custom:review-id'], [], [], ['@inheritdoc'], ['@dev'], []]);
  assert.ok(rows[1].some(t => t.kind === 'comment' && t.text.includes('team@example.org')));
  assert.ok(rows[3].some(t => t.kind === 'keyword' && t.text === 'contract'));
  assert.ok(rows[5].some(t => t.kind === 'string' && t.text === '"@notice <tag>"'));
  const continuation = checked('string text = "part' + '\\' + '\r\n/// @dev still string";\nuint afterText;', 'Vault.sol');
  assert.equal(continuation[1][0].kind, 'string');
  assert.equal(continuation[2][0].kind, 'type');
});

test('Solidity primitive widths and numeric literals are bounded; oversized files still fall back', () => {
  const src = 'uint8 uint248 int256 bytes1 bytes32 fixed128x18 ufixed256x80 uint7 int512 bytes33 fixed9x40 ufixed128x99\n.5 2e-3 0xF_F 10_000';
  const [a, b] = checked(src, 'sol');
  assert.deepEqual(a.filter(t => t.kind === 'type').map(t => t.text), ['uint8','uint248','int256','bytes1','bytes32','fixed128x18','ufixed256x80']);
  assert.deepEqual(b.filter(t => t.kind === 'number').map(t => t.text), ['.5', '2e-3', '0xF_F', '10_000']);
  assert.equal(tokenize('/// @notice A\n'.repeat(5000), 'Vault.sol'), null);
  assert.equal(tokenize('/// ' + 'x'.repeat(limits.lineChars), 'Vault.sol'), null);
  assert.equal(tokenize(('/// ' + '@dev '.repeat(700) + '\n').repeat(10), 'Vault.sol'), null);
});

test('actual Files preview passes only read-only UTF-8 Solidity to the highlighter', async t => {
  const { inspectProjectFiles } = require('./project-files.cjs');
  const { tmpdir } = require('node:os');
  const path = require('node:path');
  const cwd = await fs.promises.mkdtemp(path.join(tmpdir(), 'omp-sol-preview-'));
  t.after(() => fs.promises.rm(cwd, { recursive: true, force: true }));
  const relative = 'Token.SoL';
  const original = '/// @notice Local fixture\ncontract Token {}\n';
  const file = path.join(cwd, relative);
  await fs.promises.writeFile(file, original);
  const result = await inspectProjectFiles({ cwd, relative, action: 'preview' });
  assert.equal(result.status, 'ready');
  assert.equal(result.kind, 'text');
  const window = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('./syntax-preview.js'), 'utf8'), { window });
  const rows = window.ompFileSyntax.tokenize(result.text, relative);
  assert.ok(rows[0].some(token => token.kind === 'tag' && token.text === '@notice'));
  assert.ok(rows[1].some(token => token.kind === 'type' && token.text === 'Token'));
  assert.equal(await fs.promises.readFile(file, 'utf8'), original);
  await fs.promises.writeFile(path.join(cwd, 'Binary.sol'), Buffer.from([0, 255, 0, 255]));
  assert.equal((await inspectProjectFiles({ cwd, relative: 'Binary.sol', action: 'preview' })).status, 'unsupported');
});
