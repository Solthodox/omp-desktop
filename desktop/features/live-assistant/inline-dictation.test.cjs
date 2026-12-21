'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {create} = require('./inline-dictation.js');
const {createInlineHost} = require('./inline-host.cjs');
const {randomUUID} = require('node:crypto');
const tick = () => new Promise(r => setImmediate(r));
function deferred() { let resolve,reject; const promise = new Promise((r,j) => {resolve=r; reject=j;}); return {promise,resolve,reject}; }
function system() {
  const editor = {value:'say [here] now',key:'draft1',revision:1,start:4,end:10};
  const events = [], inserts = [], commands = [];
  const id = randomUUID();
  const confirmed = deferred(), started = deferred(), stopped = deferred();
  let capture, live = false, current = true, ready = true, drained = true;
  const writer = {
    dictationIdle() {return drained;},
    startDictation(cid) {drained=false; capture=cid; commands.push('start'); return started.promise;},
    stopDictation() {commands.push('stop'); return stopped.promise;},
    stop() {commands.push('close'); this.closed=true; return Promise.resolve();},
  };
  const host = createInlineHost({liveBusy:() => live});
  const binding = {writer,owner:4,view:{},session:'s1',current:() => current,ready:() => ready,send:msg => ctl.frame(msg)};
  const ctl = create({
    id:() => id, snapshot:() => ({...editor}), view:obj => events.push(obj),
    commit(s,t) {
      if (s.key !== editor.key || s.revision !== editor.revision) return false;
      editor.value = editor.value.slice(0,s.start)+t+editor.value.slice(s.end); editor.revision++;
      inserts.push(t); return true;
    },
    host:{
      start:token => host.start(binding,token,() => confirmed.promise),
      finish:token => host.finish(binding,token),
      cancel:token => host.cancel(binding,token),
    },
  });
  async function record() {
    assert.equal(ctl.start(), true); confirmed.resolve(true); await tick();
    started.resolve({status:'ready',captureId:capture}); await tick();
    assert.equal(events.at(-1).phase,'recording');
  }
  return {editor,events,inserts,commands,id,confirmed,started,stopped,writer,binding,host,ctl,record,
    drain:()=>{drained=true;},capture:()=>capture,setLive:v=>{live=v;},setCurrent:v=>{current=v;},setReady:v=>{ready=v;}};
}
test('native decision is required; cancel or changed writer before accept never starts mic', async()=>{
  for (const change of ['deny','switch','not-ready','cancel']) {
    const s=system(); s.ctl.start();
    if (change==='switch') s.setCurrent(false);
    if (change==='not-ready') s.setReady(false);
    if (change==='cancel') s.ctl.cancel();
    s.confirmed.resolve(change!=='deny'); await tick();
    assert.deepEqual(s.commands,[]); assert.equal(s.editor.value,'say [here] now');
    assert.equal(s.events.at(-1).phase,'idle'); assert.equal(s.host.busy(),false);
  }
});
test('global reservation rejects Live conflict, second capture, forged writer/owner/session/view/ID',async()=>{
  const s=system(); s.setLive(true); s.ctl.start(); await tick();
  assert.match(s.events.at(-1).message,/Another voice/); assert.deepEqual(s.commands,[]);
  s.setLive(false); await s.record();
  assert.equal(s.host.busy(),true);
  assert.equal((await s.host.start(s.binding,randomUUID(),()=>true)).code,'busy');
  for(const changed of [{owner:5},{session:'s2'},{writer:{}},{view:{}}]){
    assert.equal((await s.host.finish({...s.binding,...changed},s.id)).kind,'error');
    assert.equal(s.host.cancel({...s.binding,...changed},s.id).kind,'error');
  }
  assert.equal((await s.host.finish(s.binding,'bogus')).kind,'error');
  assert.deepEqual(s.commands,['start']); s.ctl.cancel(); s.drain(); s.stopped.resolve({status:'ready',text:''}); await tick();
});
test('partials replace preview; terminal before or after stop response inserts once at captured selection',async()=>{
  for (const order of ['terminal-first','reply-first','empty-reply-first']) {
    const s=system(); await s.record();
    const emit=(type, text, cid=s.capture())=>s.host.frame(s.writer,{type,text,captureId:cid});
    emit('dictation_transcript','wrong',randomUUID());
    emit('dictation_transcript','one'); emit('dictation_transcript','one two');
    assert.equal(s.events.at(-1).preview,'one two'); assert.equal(s.editor.value,'say [here] now');
    assert.equal(s.ctl.finish(),true);
    assert.equal(s.ctl.finish(),false); assert.equal(s.events.at(-1).phase,'transcribing');
    if(order==='terminal-first') emit('dictation_end','two');
    s.stopped.resolve({status:'ready',text:order==='empty-reply-first'?'':'two'}); await tick();
    if (order!=='terminal-first') assert.equal(s.host.busy(),true,'response is not proof the mic drained');
    s.drain(); emit('dictation_end','two'); await tick();
    assert.deepEqual(s.inserts,['two']); assert.equal(s.editor.value,'say two now'); assert.equal(s.host.busy(),false);
    assert.deepEqual(s.commands,['start','stop']);
  }
});
test('editing, switching or cancel during pending stop discards terminal without reverting unrelated edits',async()=>{
  for(const reason of ['edit','switch','cancel']) {
    const s=system(); await s.record(); s.ctl.finish();
    if(reason==='edit'){s.editor.value='typed';s.editor.revision++;s.ctl.contextChanged();}
    else if(reason==='switch'){s.editor.key='another';s.ctl.contextChanged();}
    else s.ctl.cancel();
    s.host.frame(s.writer,{type:'dictation_end',captureId:s.capture(),text:'late'});
    s.drain(); s.stopped.resolve({status:'ready',text:'late'}); await tick();
    assert.deepEqual(s.inserts,[]);assert.equal(s.editor.value,reason==='edit'?'typed':'say [here] now');
    assert.equal(s.events.at(-1).phase,'idle'); assert.equal(s.host.busy(),false);
  }
});
test('terminal error is fixed text, not provider diagnostics or a private transcript',async()=>{
  const s=system(); await s.record();
  s.drain(); s.host.frame(s.writer,{type:'dictation_end',captureId:s.capture(),text:'PRIVATE',error:'https://PRIVATE'}); await tick();
  assert.deepEqual(s.inserts,[]);assert.equal(s.events.at(-1).phase,'idle');
  assert.doesNotMatch(JSON.stringify(s.events),/PRIVATE/); assert.equal(s.host.busy(),false);
});
test('startup timers cancel; a late response cannot revive microphone UI',async()=>{
  const open=deferred(), views=[], calls=[];let watchdog;
  const id=randomUUID(); const c=create({id:()=>id,snapshot:()=>({key:'k',revision:0,start:0,end:0}),
    view:x=>views.push(x),commit:()=>{throw Error('unexpected commit')},
    setTimer:fn=>{watchdog=fn;return 1;},clearTimer:()=>{},
    host:{start:()=>open.promise,cancel:i=>calls.push(i)}});
  c.start();watchdog();open.resolve({id,kind:'recording'});await tick();
  assert.equal(views.at(-1).phase,'idle');assert.match(views.at(-1).message,/timed out/);assert.deepEqual(calls,[id]);
});

test('saved or unfiled preview opens only its normal writer path, never a fallback new chat', async()=>{
  const {openWriter}=require('./inline-dictation.js'); const calls=[];
  const f={connected:false, owner:7,openPreview:()=>{calls.push('preview');return Promise.resolve(undefined);},
    openNew:()=>{calls.push('new');return Promise.resolve(6);}};
  assert.equal(await openWriter({...f,connected:true}),7);
  assert.equal(await openWriter({...f,selected:{handle:'saved'},highlighted:'saved'}),undefined);
  assert.equal(await openWriter({...f,selected:{handle:'saved'},highlighted:'different',unfiled:true}),undefined);
  assert.equal(await openWriter({...f,selected:{handle:'saved'}}),undefined);
  assert.equal(await openWriter({...f,unfiled:true}),undefined);
  assert.equal(await openWriter(f),6);assert.deepEqual(calls,['preview','preview','new']);
});
test('IPC enforces arity and authority before binding and rechecks ownership after awaits',async()=>{
  const {registerInlineHandlers}=require('./inline-host.cjs');
  const handlers=new Map(), wc={}, frame={url:'file:///workspace'}, event={sender:wc,senderFrame:frame};
  const id=randomUUID(), pending=deferred();let current=true, binds=0, starts=0;
  registerInlineHandlers({ipc:{handle:(k,v)=>handlers.set(k,v)},
    trusted:e=>{if(e.sender!==wc || e.senderFrame!==frame || e.senderFrame.url!=='file:///workspace')throw Error('untrusted');},
    bind:()=>{binds++;return {current:()=>current}},confirm:()=>true,
    host:{start:()=>{starts++; return pending.promise}}});
  const invoke=handlers.get('omp:inline-dictation-start');
  assert.equal(handlers.size,3);
  await assert.rejects(invoke({...event,sender:{}},7,id));await assert.rejects(invoke({...event,senderFrame:{url:frame.url}},7,id));
  frame.url='about:blank';await assert.rejects(invoke(event,7,id));frame.url='file:///workspace';
  assert.equal((await invoke(event,7,id,'extra')).kind,'error');assert.equal((await invoke(event,'7',id)).kind,'error');
  assert.equal((await invoke(event,7,'x'.repeat(1024))).kind,'error');assert.equal(binds,0);
  const result=invoke(event,7,id);current=false;pending.resolve({id,kind:'final',text:'old session'});
  assert.deepEqual(await result,{id,kind:'error',code:'changed'});assert.equal(starts,1);
});

test('a retired renderer cannot interrupt terminal drain or cancellation', async () => {
  const terminal = system();
  terminal.binding.send = () => { throw new Error('renderer gone'); };
  await terminal.record();
  terminal.drain();
  assert.doesNotThrow(() => terminal.host.frame(terminal.writer, {
    type: 'dictation_end', captureId: terminal.capture(), text: 'discarded',
  }));
  await tick();
  assert.equal(terminal.host.busy(), false);
  terminal.ctl.dispose();

  const stale = system();
  stale.binding.reset = () => { throw new Error('renderer gone'); };
  await stale.record();
  stale.setCurrent(false);
  assert.doesNotThrow(() => stale.host.invalidate(stale.writer));
  assert.deepEqual(stale.commands, ['start', 'stop']);
  stale.drain();
  stale.stopped.resolve({ status: 'ready', text: '' });
  await tick();
  assert.equal(stale.host.busy(), false);
  stale.ctl.dispose();
});
