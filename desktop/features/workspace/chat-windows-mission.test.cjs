'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createChatWindows } = require('./chat-windows.cjs');
const { revealWithinDeadline } = require('../mission-control/writer-events.cjs');

function fixture() {
  const manager = createChatWindows(), children = [], visits = [];
  const window = {isDestroyed:()=>false,show(){},focus(){},contentView:{
    children,getBounds:()=>({width:960,height:700}),addChildView(v){children.push(v);},
    removeChildView(v){const i=children.indexOf(v);if(i>=0)children.splice(i,1);},
  }};
  function add(name,scope='A',ready=true) {
    const contents = Object.assign(new EventEmitter(),{dead:false,isDestroyed(){return this.dead;},
      send(){}, focus(){}, close(){this.dead=true;this.emit('destroyed');}});
    const view = {name,scope,webContents:contents,setVisible(){},setBounds(){}};
    manager.register(view,()=>false,()=>{},window,()=>visits.push(name),null,null,
      {missionKey:()=>view.scope,key:()=>scope,release:async()=>{}});
    if(ready)contents.emit('did-finish-load');
    return view;
  }
  return {manager,add,visits};
}
const flush = () => new Promise(setImmediate);

test('reveal only an existing scoped owner, from foreground; never routes or creates a writer', async () => {
  const {manager:m,add,visits} = fixture(), a=add('A');
  await flush(); const b=add('B'), other=add('foreign','B');
  assert.equal((await m.activateExisting(b,a,'A',()=>true)).status,'unavailable');
  assert.equal((await m.activateExisting(a,other,'A',()=>true)).status,'unavailable');
  assert.equal((await m.activateExisting(a,b,'foreign',()=>true)).status,'unavailable');
  assert.equal((await m.activateExisting(a,b,'A',()=>true)).status,'activated');
  assert.equal(m.active,b); assert.deepEqual(visits,['A','B']);
  assert.equal((await m.activateExisting(b,b,'A',()=>true)).status,'activated');
  assert.deepEqual(visits,['A','B']);
  other.webContents.close();
  assert.equal((await m.activateExisting(b,other,'A',()=>true)).status,'unavailable');
});

test('revoked row, changed profile, failed ready or destroyed target cannot steal foreground after async ready', async () => {
  for (const reason of ['revoke','profile','failed','destroyed']) {
    const {manager:m,add}=fixture(), a=add('A'); await flush(); const b=add('B','A',false);
    let current=true;
    const pending=m.activateExisting(a,b,'A',()=>current);
    if (reason==='revoke') current=false;
    if (reason==='profile') b.scope='other';
    if (reason==='destroyed') b.webContents.close();
    else if(reason==='failed') b.webContents.emit('did-fail-load',{},-2,'test','',true);
    else b.webContents.emit('did-finish-load');
    assert.equal((await pending).status,'unavailable',reason); assert.equal(m.active,a,reason);
    if(reason==='failed')assert.equal(b.webContents.isDestroyed(),false);
  }
});

test('abort a waiting background dialog without activating or cancelling unrelated waiting requests', async () => {
  const {manager:m,add}=fixture(), a=add('A');
  await flush(); const b=add('B'), ctrl=new AbortController();
  const cancelled=assert.rejects(m.waitForActive(b,ctrl.signal),/no longer available/);
  const other=m.waitForActive(b);
  ctrl.abort(); await cancelled; assert.equal(m.active,a);
  assert.equal((await m.activateExisting(a,b,'A',()=>true)).status,'activated'); await other;
  await assert.rejects(m.waitForActive(b,ctrl.signal),/no longer available/);
});

test('reveal deadline covers verification and readiness; late completion cannot activate an existing view', async () => {
  for (const phase of ['verification','ready']) {
    const {manager:m,add,visits}=fixture(), a=add('A');
    await flush(); const b=add('B','A',phase!=='ready');
    let release, late, enteredActivation=false;
    const verifying = new Promise(resolve=>{release=resolve;});
    const finished = revealWithinDeadline((current, signal) => {
      late=(async()=>{
        if(phase==='verification')await verifying;
        if (!current()) return {status:'unavailable'};
        enteredActivation=true;
        return m.activateExisting(a,b,'A',current,signal);
      })();
      return late;
    },20);
    assert.equal((await finished).status,'unavailable',phase);
    assert.equal(enteredActivation,phase==='ready');
    if(phase==='ready') b.webContents.emit('did-finish-load');
    release();
    assert.equal((await late).status,'unavailable',phase);
    await flush();
    assert.equal(m.active,a,phase);
    assert.deepEqual(visits,['A'],phase);
  }
});
