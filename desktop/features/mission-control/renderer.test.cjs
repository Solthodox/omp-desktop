'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('./renderer.js');

// Unit DOM, no window/display/profile/OMP. Real layout and source navigation use the separate Electron gate.
class Node {
  constructor(doc, tag) {
    this.ownerDocument = doc; this.tagName = tag; this.children = []; this.parentNode = null;
    this.dataset = {}; this.attrs = {}; this.handlers = new Map(); this.value = ''; this._text = '';
    this.className = ''; this.hidden = false; this.scrollTop = 0;
  }
  set textContent(v) { this._text = String(v); for (const c of this.children) c.parentNode = null; this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  get firstElementChild() { return this.children[0] || null; }
  get nextElementSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] || null; }
  insertBefore(child, before) {
    if (child === before) return;
    if (before && !this.children.includes(before)) throw new Error('unrelated reference');
    child.remove(); child.parentNode = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
  }
  append(...children) { for (const child of children) this.insertBefore(child, null); }
  replaceChildren(...children) { for (const child of [...this.children]) child.remove(); this._text = ''; this.append(...children); }
  remove() {
    if (!this.parentNode) return;
    if (this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = null;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null;
  }
  contains(other) { return this === other || this.children.some(c => c.contains(other)); }
  matches(cls) { return this.className.split(' ').includes(cls); }
  find(fn) { return fn(this) ? this : this.children.map(c => c.find(fn)).find(Boolean); }
  get(cls) { return this.find(el => el.matches(cls)); }
  setAttribute(n,v) { this.attrs[n] = String(v); }
  getAttribute(n) { return this.attrs[n]; }
  addEventListener(n,fn) { this.handlers.set(n,fn); }
  removeEventListener(n,fn) { if (this.handlers.get(n) === fn) this.handlers.delete(n); }
  dispatch(n, e = {}) { this.handlers.get(n)?.({ preventDefault() {}, stopPropagation() {}, ...e }); }
  click() { if (!this.disabled) this.dispatch('click'); }
  focus() { this.ownerDocument.activeElement = this; }
}
const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const result = new Promise(r => { resolve = r; }); return { resolve, result }; };
const q = { id:'q', revision:1, kind:'decision', state:'waiting', source:'question', title:'Choose test scope', project:'North', chat:'Polish UI', canReveal:true };
const run = { id:'r', revision:2, kind:'run', state:'running', source:'agent', title:'Package checks', project:'South', chat:'Build', canReveal:true };
const done = { id:'d', revision:3, kind:'outcome', state:'succeeded', source:'chat', title:'Check complete', project:'North', chat:'Chat 2', canReveal:false };
const snap = (rows = [q,run,done], revision = 3, limited = false) => ({ rows, revision, limited });
function fixture() {
  const doc = { activeElement: null, createElement(t) { return new Node(this,t); }, createElementNS(ns,t) { return this.createElement(t); } };
  const root = doc.createElement('section'), badge = doc.createElement('span');
  const state = { snapshot:snap(), reveals:[], requests:0, unsubscribed:0, returns:0, reply:{status:'revealed'} };
  const api = {
    missionSnapshot: async () => { state.requests++; return state.snapshot; },
    missionReveal: async args => { state.reveals.push(args); return state.reply; },
    onMissionChanged: cb => { state.change = cb; return () => { state.unsubscribed++; }; },
  };
  const view = create({ root, badge, api, onReturn: () => state.returns++, getProfileLabel: () => 'QA profile' });
  const row = id => root.find(node => node.dataset.mcRow === id);
  const filter = name => root.find(node => node.dataset.mcFilter === name);
  return {root,badge,state,view,row,filter,doc};
}

test('empty and limited states, overview, inbox and runs are views of the same snapshot', async () => {
  const f = fixture(); await flush(); assert.equal(f.badge.textContent,'1');
  f.view.open(); await flush();
  assert.equal(f.root.get('mc-heading').textContent,'Mission Control'); assert.match(f.root.get('mc-context').textContent,/QA profile/);
  assert.ok(f.row('q')); assert.ok(f.row('r')); assert.equal(f.row('d'),undefined);
  f.root.get('mc-section-toggle').click(); assert.ok(f.row('d').get('mc-reveal').disabled);
  f.filter('inbox').click(); assert.ok(f.row('q')); assert.equal(f.row('r'),undefined);
  f.filter('runs').click(); assert.equal(f.row('q'),undefined); assert.ok(f.row('r')); assert.equal(f.badge.textContent,'1');
  f.root.get('mc-search').value = 'zzzz'; f.root.get('mc-search').dispatch('input'); assert.match(f.root.get('mc-empty-title').textContent,/No matching/);
  f.root.dispatch('keydown',{key:'Escape'}); assert.equal(f.state.returns,0); assert.ok(f.row('r'));
  f.state.snapshot = snap([],4,true); f.state.change(); await flush();
  assert.ok(f.badge.hidden); assert.match(f.root.get('mc-empty-title').textContent,/No tracked/); assert.equal(f.root.get('mc-limit').hidden,false);
  f.root.dispatch('keydown',{key:'Escape'}); assert.equal(f.state.returns,1);
  assert.equal(f.state.reveals.length,0); f.view.dispose(); assert.equal(f.state.unsubscribed,1);
});

test('exact reveal + stale/disabled refusal, literal untrusted text, repeated changes keep focused row stable', async () => {
  const f = fixture(); f.view.open(); await flush();
  const card = f.row('q'), reveal = card.get('mc-reveal'), info = card.get('mc-detail-toggle');
  reveal.focus(); f.root.scrollTop = 77;
  const n = f.state.requests;
  f.state.snapshot = snap([{...q, revision:4, title:'<script>alert(1)</script>'},run,done],4);
  for(let i=0;i<50;i++) f.state.change(); await flush();
  assert.equal(f.state.requests, n+1); assert.equal(f.row('q'),card); assert.equal(f.doc.activeElement,reveal); assert.equal(f.root.scrollTop,77);
  assert.equal(card.get('mc-row-title').textContent,'<script>alert(1)</script>'); assert.equal(card.find(el => el.tagName==='script'),undefined);
  assert.equal(info.getAttribute('aria-expanded'),'false'); info.click(); assert.equal(info.getAttribute('aria-expanded'),'true');
  assert.equal(card.get('mc-details').hidden,false); assert.equal(f.state.reveals.length,0);
  f.root.dispatch('keydown',{key:'Escape'}); assert.equal(f.doc.activeElement,info);
  const d = deferred(); f.state.reply = d.result; reveal.click(); reveal.click(); assert.deepEqual(f.state.reveals,[{id:'q',revision:4}]);
  f.state.snapshot = snap([run,done],5); d.resolve({status:'stale'}); await flush();
  assert.equal(f.row('q'),undefined); assert.match(f.root.get('mc-notice').textContent,/no longer pending/);
  assert.ok(f.badge.hidden); assert.equal(f.state.returns,0); f.view.dispose();
});

test('scope changes and close cancel stale UI replies; bad snapshots fail closed and allow manual retry', async () => {
  const f = fixture(), slow = deferred(); f.state.snapshot = slow.result; f.view.open(); await flush();
  f.view.resetScope(); f.state.snapshot = snap([],0); f.view.invalidate();
  slow.resolve(snap([q],99)); await flush();
  assert.ok(f.badge.hidden); assert.equal(f.row('q'),undefined);
  f.state.snapshot = null; f.state.change(); await flush();
  assert.match(f.root.get('mc-empty-title').textContent,/unavailable/); assert.equal(f.root.get('mc-retry').hidden,false);
  f.state.snapshot = snap([q],1); f.root.get('mc-retry').click(); await flush(); assert.ok(f.row('q'));
  const reveal = deferred(); f.state.reply = reveal.result; f.row('q').get('mc-reveal').click(); f.view.close(); f.view.open();
  reveal.resolve({status:'stale'}); await flush(); assert.equal(f.root.get('mc-notice').textContent,'');
  f.root.get('mc-return').click(); assert.equal(f.state.returns,1); f.view.close(); assert.equal(f.state.returns,1);
  const end = deferred(); f.state.snapshot = end.result; f.state.change(); await flush(); f.view.dispose(); end.resolve(snap([q])); await flush();
  assert.ok(f.badge.hidden); assert.equal(f.root.children.length,0);
});

test('duplicate IDs, unknown enum values and forged rows do not add actions; use only known sprite refs', async () => {
  const f = fixture();
  f.state.snapshot = snap([q,{...q,title:'duplicate'}, {...run,id:'/bad', source:'constructor'}, {...run,kind:'<path>'}, {...run,id:null}]);
  f.view.open(); await flush(); assert.equal(f.badge.textContent,'1'); assert.equal(f.row('/bad'),undefined);
  assert.equal(f.row('q').get('mc-row-title').textContent,q.title); assert.equal(f.root.find(n=>n.tagName==='img'),undefined);
  assert.equal(f.root.find(n=>n.tagName==='use' && !/^#i-[a-z-]+$/.test(n.getAttribute('href'))),undefined); f.view.dispose();
});

test('queued work is not labeled as a human decision in the row, details or search', async () => {
  const f = fixture(); f.state.snapshot = snap([{ ...run, state:'waiting' }]);
  f.view.open(); await flush(); assert.ok(f.badge.hidden);
  assert.equal(f.row('r').get('mc-row-state').textContent,'Queued');
  f.row('r').get('mc-detail-toggle').click();
  assert.match(f.row('r').get('mc-details').textContent,/Queued/);
  const search = f.root.get('mc-search'); search.value='Queued'; search.dispatch('input'); assert.ok(f.row('r'));
  search.value='Waiting for you'; search.dispatch('input'); assert.equal(f.row('r'),undefined);
  f.view.dispose();
});
