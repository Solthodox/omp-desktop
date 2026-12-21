const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const crypto = require('node:crypto');

const root = __dirname;
const read = file => fs.readFileSync(path.join(root, file),'utf8');
const bundle = 'vendor/mermaid-13.0.0/mermaid.min.js';
const runtime = new vm.Script(read(bundle));
const workerSrc = new vm.Script(read('mermaid-worker.js'));
const previewSrc = new vm.Script(read('mermaid-preview.js'));
class RecordingNode {
  constructor(tag, data) { this.tag = tag; this.data = data; this.attrs={}; this.children=[]; }
  appendChild(node) { this.children.push(node); return node; }
  setAttribute(name,value) { this.attrs[name]=value; }
  get textContent() { return this.data ?? this.children.map(n=>n.textContent).join(''); }
}
function projection() {
  const window={};
  const document={createTextNode:s=>new RecordingNode('#text',s),createElementNS(ns,tag){
    assert.equal(ns,'http://www.w3.org/2000/svg'); return new RecordingNode(tag);
  }};
  previewSrc.runInNewContext({window,document});
  return window.ompFileMermaid.geometry;
}
function dedicated() {
  const ctx=vm.createContext({structuredClone,TextEncoder,TextDecoder,console,performance});
  ctx.self=ctx;
  ctx.importScripts=name=>{ assert.equal(name,'./'+bundle); runtime.runInContext(ctx); };
  let result; ctx.postMessage=x=>{result=x;};
  workerSrc.runInContext(ctx);
  return {ctx,async render(source){result=null;await ctx.onmessage({data:{source}});assert.ok(result);return result;}};
}
const all = n=>[n,...n.children.flatMap(all)];

test('uses the unmodified integrity-pinned local Mermaid bundle without a document, URL loader or global renderer',async()=>{
  assert.equal(crypto.createHash('sha256').update(read(bundle)).digest('hex'),'bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5');
  const {ctx,render}=dedicated();
  for (const name of ['document','fetch','XMLHttpRequest','WebSocket','Worker','importScripts']) assert.equal(ctx[name],undefined);
  const {svg,error}=await render('flowchart LR\n A["User &amp; API"] -->|Approves| B{Ready?}\n B -. "retry" .-> A');
  assert.equal(error,undefined);
  const root=projection()(svg);
  assert.equal(root.tag,'svg');assert.equal(root.attrs.role,'img');
  assert.match(root.textContent,/Approves/);assert.match(root.textContent,/Ready/);
  assert.ok(all(root).some(n=>n.tag==='path'));
  assert.ok(Number(root.attrs.width)>0 && Number(root.attrs.height)>0);
});

test('supports common sequence/state/class/entity/pie blocks, not only a flowchart demo',async()=>{
  const {render}=dedicated(), project=projection();
  for(const source of ['sequenceDiagram\nCustomer->>Shop: Order\nShop-->>Customer: Sent',
    'stateDiagram-v2\n[*] --> Ready','classDiagram\nAnimal <|-- Dog',
    'erDiagram\nPERSON ||--o{ PET : owns','pie title Demo\n "Open" : 4\n "Done" : 2']) {
    const {error,svg}=await render(source);assert.equal(error,undefined,source);
    assert.ok(project(svg).children.length,source);
  }
});

const flowDoc=path.resolve(root,'../../../docs/audit-harness-flow.md');
test('actual audit harness flow: every one of eight diagrams renders with nodes, edges and readable labels',
  {skip:!fs.existsSync(flowDoc)},async()=>{
    const {render}=dedicated(), project=projection(), src=fs.readFileSync(flowDoc,'utf8');
    const blocks=Array.from(src.matchAll(/^```mermaid[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gmu));
    assert.equal(blocks.length,8);
    for(const [,body] of blocks) {
      const {svg,error}=await render(body);assert.equal(error,undefined);
      const shape=project(svg);assert.ok(all(shape).filter(n=>n.tag==='text').length>=5);
      assert.ok(all(shape).filter(n=>n.tag==='path').length>=4);
    }
});

test('malformed, active and over-budget diagrams return short errors without rendering active markup',async()=>{
  const {render}=dedicated();
  for (const src of ['flowchart TD\nA[unterminated','flowchart LR\nA-->B\nclick A "https://example.invalid"',
    '%%{init:{"theme":"dark"}}%%\nflowchart TB\nA','---\nconfig: {}\n---\nflowchart TB\nA',
    'flowchart TD\n A["<img src=x>"]','a'.repeat(16385),'']) {
    const x=await render(src);assert.ok(x.error && !x.svg);assert.ok(x.error.length<=220);
  }
  const {svg}=await render('flowchart TB\nA["First<br/>Second"]');assert.match(projection()(svg).textContent,/First.*Second/);
});

test('geometry uses fresh shape/text nodes, never live markup, styles, references, ids, event handlers or URL paint',()=>{
  const g=projection();
  const root=g('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40" onload="x" id="app" style="background:url(https://example.invalid/a)"><text x="2" class="app" fill="url(https://example.invalid/a)" href="https://example.invalid/">A &amp; &lt;b&gt; &quot;&apos;</text></svg>');
  assert.deepEqual(Object.keys(root.attrs).sort(),['aria-label','font-family','height','role','viewBox','width']);
  assert.deepEqual(root.children[0].attrs,{x:'2'});assert.equal(root.textContent,'A & <b> "\'');
  for(const xml of ['<svg viewBox="0 0 -1 1"/>','<!DOCTYPE svg><svg viewBox="0 0 1 1"/>',
    '<svg viewBox="0 0 1 1"><foreignObject/></svg>','<svg viewBox="0 0 1 1"><image/></svg>',
    '<svg viewBox="0 0 1 1"><style/></svg>','<svg viewBox="0 0 1 1"><g></svg>']) {
    assert.throws(()=>g(xml));
  }
});
