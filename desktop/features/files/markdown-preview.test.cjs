const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const marked = require('../chat/vendor/marked.umd.js');
const source = fs.readFileSync(path.join(__dirname, 'markdown-preview.js'), 'utf8');

// Small recording DOM for unit coverage of every emitted element and action.
// The workspace Electron tests separately use the actual browser DOM.
function setup(lexer = marked.lexer, mermaid) {
  class Node {
    constructor(tag, value) { this.tag = tag; this.value = value; this.children = []; this.className = ''; this.dataset = {}; this.events = {}; }
    appendChild(child) { this.children.push(child); return child; }
    replaceChildren(...items) { this.children = [...items]; }
    set textContent(value) { this.children = [new Node('#text', value)]; }
    get textContent() { return this.tag === '#text' ? this.value : this.children.map(child => child.textContent).join(''); }
    addEventListener(name, fn) { this.events[name] = fn; }
    setAttribute(name, value) { (this.attributes ??= {})[name] = value; }
    scrollIntoView() { this.scrolled = true; }
    set innerHTML(ref) {
      assert.equal(this.tag, 'textarea');
      assert.match(ref, /^&(?:[a-z][\da-z]{0,31}|#(?:\d{1,7}|x[\da-f]{1,6}));$/iu);
      this.value = ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&nbsp;': '\u00a0' })[ref] || ref;
    }
  }
  const document = {
    createDocumentFragment: () => new Node('#fragment'),
    createTextNode: text => new Node('#text', text),
    createElement: tag => new Node(tag),
  };
  const window = { marked: { lexer }, ompFileMermaid: mermaid };
  vm.runInNewContext(source, { window, document });
  return { ...window.ompFileMarkdown, document };
}
const nodes = parent => [parent, ...parent.children.flatMap(nodes)];
const byTag = (parent, tag) => nodes(parent).filter(child => child.tag === tag);

test('real offline lexer builds semantic GFM with disabled task boxes and table headers', () => {
  const { render } = setup();
  const doc = render([
    '# Project &amp; Guide', '', 'This is *one*, **two** and `three`.', '',
    '> Quoted', '', '4. Four', '5. Five', '', '- [x] Done', '- [ ] Later', '',
    '| Name | Value |', '| :--- | ---: |', '| a | b |', '', '---', '',
    '```js', 'const tag = "<div>";', '```',
  ].join('\n'));
  assert.ok(doc);
  assert.equal(byTag(doc, 'h1')[0].textContent, 'Project & Guide');
  for (const tag of ['p', 'em', 'strong', 'blockquote', 'ul', 'li', 'thead', 'tbody', 'tr', 'hr', 'pre']) assert.ok(byTag(doc, tag).length, tag);
  assert.equal(byTag(doc, 'ol')[0].start, 4);
  assert.deepEqual(byTag(doc, 'input').map(n => [n.type, n.checked, n.disabled]), [['checkbox', true, true], ['checkbox', false, true]]);
  assert.deepEqual(byTag(doc, 'th').map(n => [n.textContent, n.scope, n.dataset.align]), [['Name', 'col', 'left'], ['Value', 'col', 'right']]);
  assert.deepEqual(byTag(doc, 'code').map(n => n.textContent), ['three', 'const tag = "<div>";']);
});

test('HTML is literal; remote URLs, images, and unsupported schemes produce no active elements or resource attributes', () => {
  const { render } = setup();
  let callbacks = 0;
  const doc = render([
    '<div data-example="raw">HTML only</div>', '',
    '<img src="https://example.invalid/dummy.png" alt="raw">', '',
    '[**Reference**](https://example.invalid/docs) · ![**Diagram**](https://example.invalid/a.svg)', '',
    '[Other](javascript:void%280%29) [Data](data:text/plain,hello) [Network](//example.invalid/a) [Local](file:///private.txt)',
  ].join('\n'), { sourcePath: 'notes/read.md', openProjectPath() { callbacks++; }, openProjectHtml() { callbacks++; } });
  assert.ok(doc);
  assert.ok(doc.textContent.includes('<div data-example="raw">HTML only</div>'));
  assert.ok(doc.textContent.includes('<img src='));
  assert.ok(doc.textContent.includes('Image: Diagram'));
  for (const tag of ['button', 'img', 'script', 'iframe', 'svg', 'style', 'link', 'object', 'a']) assert.equal(byTag(doc, tag).length, 0, tag);
  for (const n of nodes(doc)) {
    assert.ok(!('href' in n) && !('src' in n) && !('srcset' in n));
    assert.deepEqual(Object.keys(n.events), []);
  }
  assert.equal(callbacks, 0);
});

test('explicit local clicks only: paths are resolved relative to the file with no root escape, heading jumps stay local', () => {
  const { render } = setup();
  const calls = [];
  const doc = render([
    '# Feature map', '', '# Feature map', '',
    '[Folder](../src/) [File](./some%20doc.md#title) [HTML](file:///project/foo.html#title)',
    '[Jump](#feature-map-1) [Missing](#missing)',
    '[Above](../../outside) [Encoded](%2e%2e/secret) [Slash](a%2fb) [Other file](file:///tmp/note.txt)',
  ].join('\n'), {
    sourcePath: 'docs/readme.md',
    openProjectPath(relative, { directory }) { calls.push([relative, directory]); },
    openProjectHtml(target) { calls.push([target]); },
  });
  assert.ok(doc);
  assert.deepEqual(calls, []);
  const buttons = byTag(doc, 'button');
  assert.deepEqual(buttons.map(b => b.textContent), ['Folder', 'File', 'HTML', 'Jump', 'Missing']);
  assert.ok(buttons.every(b => b.type === 'button' && !b.href));
  for (const b of buttons.slice(0, 4)) b.events.click();
  assert.deepEqual(calls, [['src', true], ['docs/some doc.md', false], ['file:///project/foo.html#title']]);
  assert.equal(byTag(doc, 'h1')[1].scrolled, true);
  assert.equal(buttons.at(-1).disabled, true);
});

test('fenced code supplies only a safe language hint and falls back losslessly if the highlighter fails', () => {
  const { render } = setup();
  const args = [];
  const doc = render('```SOL extra\ncontract T {}\n```', {
    highlightCode(el, text, lang) {
      args.push([el.tag, text, lang]);
      el.textContent = 'unfinished';
      throw Error('unavailable');
    },
  });
  assert.deepEqual(args, [['code', 'contract T {}', 'sol']]);
  assert.equal(byTag(doc, 'code')[0].textContent, 'contract T {}');
  assert.ok(nodes(doc).some(n => n.className === 'file-markdown-fence-language' && n.textContent === 'sol'));
  const unsupported = render('```a<b>\nkeep\n```', { highlightCode() { args.push(['unexpected']); } });
  assert.equal(byTag(unsupported, 'code')[0].textContent, 'keep');
  assert.deepEqual(args, [['code', 'contract T {}', 'sol']]);
});

test('large/minified/expansive content never enters the lexer; too many nodes or parser failure requests Raw', () => {
  let ran = false;
  const { render, canRender } = setup(() => { ran = true; throw Error('bad parse'); });
  for (const body of ['X'.repeat(8193), 'x'.repeat(140000), 'x\n'.repeat(4001), '| a '.repeat(70) + '|\n' + 'x\n'.repeat(501)]) {
    assert.equal(canRender(body), false);
    assert.equal(render(body), null);
  }
  assert.equal(canRender('a\r\n'.repeat(2100)), true);
  assert.equal(ran, false);
  assert.equal(render('small'), null);
  assert.equal(ran, true);
  const tooMany = setup(() => Array.from({ length: 14001 }, () => ({ type: 'hr' })));
  assert.equal(tooMany.render('x'), null);
});


test('Mermaid fence routes to local renderer; failure preserves literal code and a visible error', () => {
  const body = 'flowchart LR\nA[Start] --> B[Done]';
  let handed;
  const {render} = setup(marked.lexer, {enqueue(box, text, fail) { handed = {box, text, fail}; }});
  const doc = render(['```MeRmAiD',body,'```'].join('\n'));
  assert.equal(handed.box.className,'file-mermaid'); assert.equal(handed.text,body);
  assert.equal(handed.box.tabIndex,0);
  assert.equal(handed.box.attributes['aria-label'],'Mermaid diagram preview');
  assert.match(doc.textContent,/Rendering Mermaid/);
  handed.fail('Invalid statement.');
  assert.equal(byTag(doc,'pre').length,1); assert.equal(byTag(doc,'code')[0].textContent,body);
  assert.equal(byTag(doc,'figcaption')[0].className,'file-mermaid-error');
  assert.match(doc.textContent,/Invalid statement/);
  const absent = setup().render(['```mermaid',body,'```'].join('\n'));
  assert.match(absent.textContent,/unavailable/); assert.equal(byTag(absent,'code')[0].textContent,body);
});
