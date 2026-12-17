const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'presentation.js'), 'utf8');
const window = {};
vm.runInNewContext(source, { window });

test('classifies common source, config, document, image, hidden and lock files', () => {
  const { classify } = window.filePresentation;
  assert.deepEqual({ ...classify('src/app.tsx') }, { icon: 'typescript', language: 'typescript' });
  assert.deepEqual({ ...classify('package.json') }, { icon: 'json', language: 'json' });
  assert.deepEqual({ ...classify('.gitignore') }, { icon: 'git', language: 'git' });
  assert.deepEqual({ ...classify('Cargo.lock') }, { icon: 'lock', language: 'lock' });
  assert.deepEqual({ ...classify('README.md') }, { icon: 'markdown', language: 'markdown' });
  assert.deepEqual({ ...classify('tile.png') }, { icon: 'image', language: 'image' });
  assert.deepEqual({ ...classify('nested', true) }, { icon: 'folder', language: '' });
});

test('tokenizes JavaScript, CSS, HTML and diff with source text preserved', () => {
  const { tokenize } = window.filePresentation;
  const check = (line, language, expected) => {
    const tokens = tokenize(line, language);
    assert.equal(tokens.map(token => token.text).join(''), line);
    for (const kind of expected) assert.ok(tokens.some(token => token.kind === kind), `${language} should identify ${kind}`);
  };
  check('const answer = 42; // useful', 'javascript', ['keyword', 'number', 'comment']);
  check('body { color: "red"; }', 'css', ['function', 'string']);
  check('<main>hello</main>', 'html', ['tag']);
  check('+added\n', 'diff', ['add']);
  assert.deepEqual(Array.from(tokenize('<script>literal</script>', ''), token => ({ ...token })), [{ text: '<script>literal</script>' }]);
});

test('keeps block-comment state across lines and emits no markup', () => {
  const tokens = window.filePresentation.tokenize('/* secret\nstill comment */ const n = 1;', 'javascript');
  assert.equal(tokens.map(token => token.text).join(''), '/* secret\nstill comment */ const n = 1;');
  assert.ok(tokens.filter(token => token.kind === 'comment').length >= 2);
  assert.ok(!tokens.some(token => /<span|<script/.test(token.text)));
});

test('falls back to plain text before tokenizing huge files or minified lines', () => {
  const { tokenize } = window.filePresentation;
  const large = 'const answer = 42;'.repeat(5000);
  assert.deepEqual({ ...tokenize(large, 'javascript')[0] }, { text: large });
  const longLine = 'const '.padEnd(5000, 'x');
  assert.deepEqual({ ...tokenize(longLine, 'javascript')[0] }, { text: longLine });
});
