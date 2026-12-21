'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const options = require('./chat-options.cjs');
const { RpcConnection } = require('../chat/rpc-connection.cjs');
const { createInteractiveOwner } = require('../chat/interactive/interactive-owner.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { astra, advertisedEfforts, installAstraEffortFixture } = require('../../test/helpers/astra-effort-fixture.cjs');
const omp = process.env.OMP_DESKTOP_TEST_CLI;

test('explicit live offers are bounded, opaque, and never inferred from a provider, name or reasoning boolean', async () => {
  const current = { ...astra, reasoning: true, thinking: { efforts: advertisedEfforts } };
  assert.deepEqual(options.pickerLevels({ levels: ['off', ...advertisedEfforts] }), ['off', ...advertisedEfforts]);
  assert.deepEqual(options.pickerLevels({ levels: ['high', 'high', null, 'contains space', 'auto', 'max'] }), ['high', 'max']);
  assert.throws(() => options.pickerLevels({ levels: Array(33).fill('low') }));
  assert.throws(() => options.optionChoice({effort:'--other'}));
  for (const reserved of ['auto', 'inherit']) assert.throws(() => options.optionChoice({effort:reserved}));
  const boom = () => { throw Error('No extension capability accessor'); };
  assert.deepEqual(await options.resolveEfforts(current, boom), {levels: advertisedEfforts});
  assert.deepEqual(await options.resolveEfforts(current, () => new Promise(() => {}), 5), {levels: advertisedEfforts});
  assert.deepEqual(await options.resolveEfforts(current, () => []), {levels: []}, 'authoritative empty must win');
  assert.deepEqual(await options.resolveEfforts({ ...astra, reasoning: true }, boom), {levels: [], effortUnavailable:true});
  assert.deepEqual(await options.resolveEfforts({ ...astra, reasoning: false }, boom), {levels: []});
  assert.deepEqual(await options.resolveEfforts(current, () => ['small', 'future']), {levels: ['small', 'future']});
});

test('RPC outage falls back only to explicit offers on the verified current model', async () => {
  const c = new RpcConnection('/unused/omp', {}, {version:'19.6.1'});
  let configured = 'low';
  const called = [];
  Object.assign(c, {validated:true, mode:'text', sessionId:'synthetic', sessionFile:'/fixture/synthetic.jsonl', model:astra});
  c.child = {stdin:{write(line) {
    const r = JSON.parse(line); called.push(r.type);
    let data, success = true;
    switch (r.type) {
      case 'get_available_thinking_levels': success = false; break;
      case 'get_state': data={sessionId:c.sessionId, sessionFile:c.sessionFile,
        model:{...astra, reasoning:true, thinking:{efforts:['low','persistent']}}, thinkingLevel:configured, isSettled:true}; break;
      case 'get_model_picker': data={rows:[astra], total:1}; break;
      case 'set_thinking_level': configured = r.level; break;
      default: throw Error(r.type);
    }
    queueMicrotask(() => c.frame({type:'response', id:r.id, command:r.type, success, data}));
  }}};
  const menu = await c.getChatOptions({query:'',view:'effort'});
  assert.deepEqual(menu.levels, ['low','persistent']);
  await assert.rejects(c.setChatOption({effort:'future'}), /not offered/);
  assert.equal(called.includes('set_thinking_level'), false);
  assert.equal((await c.setChatOption({effort:'persistent'})).effort,'persistent');
  assert.equal(called.filter(n=>n==='set_thinking_level').length,1);
});

test('installed OMP oracle, Desktop RPC, and native interactive picker agree on the Astra offer and session-local selection',
  {skip: !omp || process.platform !== 'linux', timeout:90000}, async t => {
    const f = await createResumeFixture(omp), plain = {provider:'localfixture', id:'test-local'};
    let rpc, owner;
    t.after(async () => { try { await rpc?.stop(); } finally { try { await owner?.close(); } finally { await f.close(); } } });
    installAstraEffortFixture(f);
    const oracle = await f.cliWriter(f.project('oracle'));
    await oracle.command('set_model',{provider:astra.provider,modelId:astra.id});
    const {levels} = await oracle.command('get_available_thinking_levels');
    assert.deepEqual(levels,['off',...advertisedEfforts]);
    await oracle.command('set_thinking_level',{level:'persistent'});
    assert.equal((await oracle.command('get_state')).configuredThinkingLevel,'persistent');
    await oracle.close();
    const cwd = f.project('rpc'), read = {query:'',view:'effort'};
    rpc = new RpcConnection(omp, {cwd, profile:f.profile, mode:'text'}, {env:f.env, newSession:true, version:f.version});
    await rpc.start();
    assert.deepEqual((await rpc.getChatOptions(read)).levels,['off']);
    assert.deepEqual((await rpc.setChatOption(astra)).current,astra);
    assert.deepEqual((await rpc.getChatOptions(read)).levels, levels);
    assert.equal((await rpc.setChatOption({effort:'persistent'})).effort, 'persistent');
    await assert.rejects(rpc.setChatOption({effort:'ultra'}), /not offered/);
    assert.equal((await rpc.getChatOptions(read)).effort, 'persistent');
    assert.deepEqual((await rpc.setChatOption(plain)).levels, ['off']);
    await rpc.stop(); rpc = undefined;

    const p = f.project('interactive');
    owner = createInteractiveOwner({executable:omp, selection:{cwd:p,profile:f.profile,mode:'tools'}, newSession:true,
      version:f.version,env:{...f.env, OMP_SKIP_SETUP:'1', OMP_OFFLINE:'1'},
      validateIdentity:async s=>s.cwd===p && s.path?.startsWith(f.root + path.sep)});
    const started = await owner.start();
    assert.equal(started.status,'ready',started.message);
    const changed = await owner.setChatOption(astra);
    assert.equal(changed.status,'ready',changed.message);
    assert.deepEqual((await owner.getChatOptions(read)).levels, levels.filter(level => level!=='off'));
    assert.equal((await owner.setChatOption({effort:'persistent'})).effort,'persistent');
    assert.equal((await owner.setChatOption({effort:'ultra'})).status, 'refused');
    assert.deepEqual((await owner.setChatOption(plain)).levels, []);
    assert.equal(f.server.completionCalls,0,'no provider prompts needed to compare catalogs or set effort');
  });

