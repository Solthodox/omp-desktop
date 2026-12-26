'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMissionControlRegistry } = require('./registry.cjs');
const { createWriterEvents, scopeKey } = require('./writer-events.cjs');

function harness() {
  const registry = createMissionControlRegistry(), owner = {};
  registry.attach(owner,{profileKey:'A',project:'Demo',chat:'Chat'});
  return {events:createWriterEvents(registry,owner), rows:() => registry.snapshot('A').rows};
}

test('owner key includes verified executable, agent config, native session store and effective profile, never cwd/title alone', () => {
  const base = {profile:{mode:'default'},agentConfig:{root:'/a/config'},root:'/a/journals'};
  const key = scopeKey('/cli',base);
  assert.ok(key && !key.includes('/a'));
  for (const change of [{profile:{mode:'named',name:'default'}},{root:'/elsewhere'},{agentConfig:{root:'/other'}}])
    assert.notEqual(scopeKey('/cli',{...base,...change}),key);
  assert.notEqual(scopeKey('/other/bin',base),key);
  assert.equal(scopeKey('cli',base),'');
  assert.equal(scopeKey('/cli',{...base,root:undefined}),'');
});

test('only real typed decisions count; closure, form delivery retry and stale Plan events cannot duplicate rows', () => {
  const {events:e,rows} = harness();
  e.turn({kind:'tool',state:'requested',argumentsText:'SECRET'});
  assert.equal(rows().length,0);
  const close = e.decision('approval','first');
  assert.equal(rows()[0].source,'approval');
  close(); close(); e.decision('approval','first');
  assert.equal(rows().length,0);
  e.resolveReview('already-closed'); e.review('already-closed'); assert.equal(rows().length,0);
  e.review('a'); e.review('already-closed'); assert.equal(rows().length,1);
  e.review('a'); e.review('b'); e.resolveReview('a');
  assert.deepEqual(rows().map(r=>r.source),['plan']);
  e.resolveReview('b'); e.review('b');
  assert.equal(rows().length,0);
  e.formDelivery({id:'request1',active:true,state:'failed'});
  e.formDelivery({id:'request1',active:true,state:'failed'});
  assert.deepEqual(rows().map(r=>r.source),['form']);
  const first = rows()[0].id;
  e.formDelivery({id:'request1',active:true,state:'sending'});
  assert.equal(rows().length,0);
  e.formDelivery({id:'request1',active:true,state:'failed'});
  assert.notEqual(rows()[0].id,first);
  e.formDelivery({id:'request1',active:false});
  assert.equal(rows().length,0);
});

test('admitted chat uses one epoch until terminal native result; non-invoked slash is not a finished job', () => {
  const {events:e,rows} = harness();
  e.turn({kind:'admitted'}); e.turn({kind:'phase',phase:'waiting'}); e.turn({kind:'result',status:'completed',settled:false});
  assert.deepEqual(rows().map(r=>r.kind),['run']);
  e.turn({kind:'settled',status:'aborted',settled:true}); e.turn({kind:'settled',status:'completed',settled:true});
  assert.equal(rows()[0].state,'cancelled');
  e.turn({kind:'admitted'}); e.turn({kind:'result',status:'completed',settled:true,invoked:false});
  assert.equal(rows().length,1);
  e.turn({kind:'phase',phase:'reasoning'}); e.turn({kind:'result',status:'error',settled:true});
  assert.deepEqual(rows().map(r=>r.state),['cancelled','failed']);
});

test('live child snapshots redact private fields and capability; missing/replayed tokens never reopen work', () => {
  const {events:e,rows} = harness();
  const child = {token:'private-capability',name:'Scout',status:'running',task:'DO NOT SHARE',result:'/secrets/path'};
  e.roster([child]); e.roster([child]);
  assert.equal(rows().length,1); assert.equal(rows()[0].title,'Scout');
  assert.doesNotMatch(JSON.stringify(rows()),/private-capability|DO NOT SHARE|secrets/);
  e.roster([{...child,status:'completed'}]); e.roster([child]);
  assert.equal(rows()[0].state,'succeeded');
  e.roster([]); e.roster([child]); assert.equal(rows().length,0);
  e.roster([{...child,token:'new',status:'constructor'}]); assert.equal(rows()[0].state,'unknown');
  e.close(); e.roster([child]); e.turn({kind:'admitted'}); assert.equal(rows().length,0);
});
