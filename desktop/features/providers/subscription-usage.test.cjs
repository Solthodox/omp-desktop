'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createSubscriptionUsageHost, projectUsage, readUsage } = require('./subscription-usage.cjs');

const NOW = 1_800_000_000_000;
const week = { id: '7d', label: '7 Day', durationMs: 604800000, resetsAt: NOW + 300000 };
const five = { id: '5h', label: '5 Hour', durationMs: 18000000, resetsAt: NOW + 1000 };
const row = (window, amount, extras = {}) => ({ id: 'openai-codex:primary', scope: { provider: 'openai-codex' }, label: window.label, window, amount, ...extras });
const report = (provider, limits) => ({ provider, limits, fetchedAt: NOW, metadata: { email: 'PRIVATE', accessToken: 'PRIVATE' }, raw: 'PRIVATE' });
const data = (...reports) => ({ generatedAt: NOW + 1000, reports, accountsWithoutUsage: [], disabledCredentials: [], capacity: {} });

test('projects the OMP reports envelope, not identity, raw metadata, policy, credits or pooled capacity', () => {
  const source = data(
    report('openai-codex', [row(five, { unit: 'percent', usedFraction: 0.42 }), row(week, { unit: 'percent', used: 100 }),
      row(week, { unit: 'percent', remainingFraction: 0 }, { scope: { modelId: 'Spark', accountId: 'PRIVATE' }, label: '7 Day (Spark)' })]),
    report('openai-codex', [row(week, { unit: 'requests', remaining: 50, limit: 200 })]),
    report('antigravity', [row({ label: 'Per model' }, { unit: 'percent', remaining: 100 }, { scope: { modelId: 'Gemini' } })])
  );
  source.accountsWithoutUsage = [{ provider: 'another', email: 'PRIVATE' }];
  source.capacity = { 'openai-codex': [{ usedFraction: 0.99 }] };
  let v = projectUsage(source);
  assert.deepEqual(v.accounts.map(a => [a.provider, a.accountLabel]), [
    ['openai-codex','Account 1'], ['openai-codex','Account 2'], ['antigravity','Account 1'], ['another','Account 1']
  ]);
  assert.deepEqual(v.accounts[0].windows.map(w => [w.kind,w.remainingPercent,w.model]), [
    ['5h',58,undefined], ['weekly',0,undefined], ['weekly',0,'Spark']
  ]);
  assert.equal(v.accounts[1].windows[0].remainingPercent,25);
  assert.deepEqual(v.accounts[2].windows[0], { label:'Per model', kind:'other', remainingPercent:100, resetsAt:null, model:'Gemini' });
  assert.deepEqual(v.accounts[3].windows,[]);
  assert.equal(v.fetchedAt,NOW);
  assert.doesNotMatch(JSON.stringify(v), /PRIVATE|capacity|raw|accessToken|credits/i);
});

test('unknown %, actual durations, other or absent reporters, retries and overage remain truthful', () => {
  const amounts = [
    [{id:'primary'}, {}, 'other', null],
    [{id:'secondary'}, {unit:'requests', remaining: 7}, 'other', null],
    [{id:'5h',durationMs:17910000}, {unit:'tokens', used:5,limit:10}, 'other', 50],
    [{id:'weekly'}, {unit:'percent', usedFraction:1.2}, 'weekly', 0],
    [{id:'weekly'}, {unit:'percent', usedFraction:0.35,remainingFraction:0.80}, 'weekly', 65],
    [{id:'weekly'}, {unit:'percent', used:25,limit:200,remainingFraction:0.80}, 'weekly', 87.5],
    [{id:'7d'}, {unit:'percent', used:12,unlimited:true}, 'weekly', null],
    [{id:'weekly'}, {unit:'percent', remaining:110}, 'weekly', null],
    [{id:'weekly'}, {unit:'percent', remainingFraction:0.000000001}, 'weekly', 100 * 0.000000001],
    [{id:'5h'}, {unit:'percent', remainingFraction:-1}, '5h', null],
    [{id:'currently'}, {unit:'percent', remainingFraction:'1'}, 'other', null],
    [{id:'7d'}, {unit:'unknown', used:0,limit:0}, 'weekly', null]
  ];
  const v = projectUsage(data(report('antigravity', [
    ...amounts.map(([w,a]) => row(w,a)),row({id:'retry-after'},{usedFraction:1})
  ])));
  assert.deepEqual(v.accounts[0].windows.map(w => [w.kind,w.remainingPercent]),amounts.map(a=>a.slice(2)));
  assert.equal(v.accounts.length,1);
  const markers = ['tick','regen','expires','unfamiliar display label','reset',''].map(resetLabel =>
    row({...week, resetLabel},{unit:'percent',used:10}));
  assert.deepEqual(projectUsage(data(report('test', markers))).accounts[0].windows.map(w=>w.resetLabel),
    ['tick','regen','expires','updates',undefined,undefined]);
  const nativeAntigravity=projectUsage(data(report('antigravity-cli',[row(week,{unit:'percent',remaining:21})])));
  assert.equal(nativeAntigravity.accounts[0].provider,'antigravity-cli');
  assert.equal(nativeAntigravity.accounts[0].providerLabel,'Antigravity');
  assert.deepEqual(projectUsage(data()).accounts,[]);
  assert.throws(() => projectUsage({ reports:{} }));
});

const scope = profile => ({ executable:'/trusted/omp',cwd:'/repo',args:['--profile',profile],env:{},scopeKey:profile });
const deferred = () => { let resolve; const promise = new Promise(r=>{resolve=r;}); return {promise,resolve}; };
const waitStarted = () => new Promise(r=>setImmediate(r));

test('singleflight and per-scope cache; manual refresh fails stale, crossed reset never revives old percentage', async () => {
  const started = deferred();
  const first = deferred();
  let t = NOW, calls = 0;
  const meter = createSubscriptionUsageHost({ resolveScope:scope,now:()=>t,read: async () => {
    if (++calls === 1) { started.resolve(); return first.promise; }
    throw new Error('PRIVATE');
  } });
  const a=meter.get('work'), b=meter.get('work',true);
  await started.promise;
  assert.equal(calls,1);
  first.resolve(projectUsage(data(report('openai-codex',[row(five,{unit:'percent',used:20})]))));
  assert.deepEqual(await a,await b);
  assert.equal((await meter.get('work')).accounts[0].windows[0].remainingPercent,80);
  assert.equal(calls,1);
  t+=1500;
  assert.equal((await meter.get('work')).accounts[0].windows[0].remainingPercent,null);
  const stale=await meter.get('work',true);
  assert.equal(stale.status,'stale');
  assert.equal(stale.fetchedAt,NOW);
  assert.doesNotMatch(JSON.stringify(stale),/PRIVATE/);
  const failed=await meter.get('other');
  assert.equal(failed.status,'unavailable');
  assert.equal(failed.selectionChanged, undefined);
  assert.equal(calls,3);
});

test('TTL expiry reloads; reset invalidates ongoing scope resolution and child, which cannot repopulate cache',async () => {
  const wait=deferred(), remote=deferred();
  let t=NOW, runs=0, signal;
  const host=createSubscriptionUsageHost({ttl:100,now:()=>t,resolveScope:async profile=>profile==='slow'?wait.promise:scope(profile),
    read:async (s,abort)=>{ signal=abort; runs++; return s.scopeKey==='old'?remote.promise:projectUsage(data()); } });
  const slow=host.get('slow');
  host.reset(); wait.resolve(scope('slow')); const slowResult=await slow;
  assert.equal(slowResult.status,'unavailable');
  assert.equal(slowResult.selectionChanged,true);
  assert.equal(runs,0);
  const old=host.get('old'); await waitStarted();
  host.reset(); assert.equal(signal.aborted,true);
  assert.equal((await host.get('new')).status,'ready');
  remote.resolve(projectUsage(data(report('old',[]))));
  const oldResult=await old;
  assert.equal(oldResult.status,'unavailable');
  assert.equal(oldResult.selectionChanged,true);
  assert.deepEqual((await host.get('new')).accounts,[]);
  assert.equal(runs,2);
  t+=101; await host.get('new');
  assert.equal(runs,3);
});

test('only genuine selection-invalidated replies are eligible for the renderer retry', async () => {
  const host=createSubscriptionUsageHost({resolveScope: async profile => {
    if (profile==='not-ready') throw new Error('Profile resolver unavailable');
    if (profile==='changed') throw Object.assign(new Error('Scope changed'), {selectionChanged:true});
    return null;
  }, read:()=>assert.fail('no verified scope')});
  assert.equal((await host.get('changed')).selectionChanged,true);
  for (const profile of ['not-ready','missing']) {
    const result=await host.get(profile);
    assert.equal(result.status,'unavailable');
    assert.equal(result.selectionChanged,undefined);
  }
});

test('reader fixes argv, excludes repo-local discovery and Desktop-only environment; errors expose no output',async () => {
  let captured;
  const fake = (response,code) => (file,args,opts) => {
    captured={file,args,opts};
    const p=new EventEmitter(); p.stdout=new PassThrough(); p.kill=()=>{};
    queueMicrotask(()=>{p.stdout.end(response);p.emit('close',code);}); return p;
  };
  const s={...scope('personal'),env:{OMP_PROFILE:'personal',OMP_DESKTOP_GEMINI_API_KEY:'PRIVATE'}};
  const signal=new AbortController().signal;
  assert.equal((await readUsage(s,signal,{spawnImpl:fake(JSON.stringify(data()),0)})).status,'ready');
  assert.deepEqual(captured.args,['--profile','personal','usage','--json','--redact']);
  assert.equal(captured.file,'/trusted/omp');assert.equal(captured.opts.shell,false);
  assert.equal(captured.opts.cwd,'/');assert.deepEqual(captured.opts.env,{OMP_PROFILE:'personal'});
  assert.deepEqual(captured.opts.stdio,['ignore','pipe','ignore']);
  for (const [body,code] of [['PRIVATE',0],['PRIVATE',1]]) {
    await assert.rejects(readUsage(s,signal,{spawnImpl:fake(body,code)}),e=>!e.message.includes('PRIVATE'));
  }
});

test('real child stdout cap/timeout/abort terminate without leaking diagnostics',async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'omp-usage-fixture-'));
  try {
    const exe=path.join(dir,'omp');
    for (const mode of ['large','timeout','abort']) {
      await writeFile(exe, '#!'+process.execPath+'\n' + (mode==='large' ?
        "process.stdout.write('PRIVATE'.repeat(16000));" : 'setInterval(()=>{},200);') + '\n',{mode:0o700});
      const ctl=new AbortController();
      const result=readUsage({...scope('default'),executable:exe},ctl.signal,{timeoutMs:mode==='timeout'?80:2000,maxOutput:1000});
      if (mode==='abort') setTimeout(()=>ctl.abort(),75);
      await assert.rejects(result,e=>!e.message.includes('PRIVATE'));
    }
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('installed OMP: selected profile extension meter, no unrelated profile or project extension',
  {skip: !process.env.OMP_DESKTOP_TEST_CLI, timeout: 45000}, async () => {
    const { mkdir, access } = require('node:fs/promises');
    const nativeRun = require('node:util').promisify(require('node:child_process').execFile);
    const temp=await mkdtemp(path.join(tmpdir(),'omp-usage-profile-'));
    try {
      const home=path.join(temp,'home'), repo=path.join(temp,'project'), projectMarker=path.join(temp,'unexpected-project-load');
      const extension=path.join(temp,'fixture.mjs'), projectExtensions=path.join(repo,'.omp','extensions');
      await mkdir(projectExtensions,{recursive:true});
      await writeFile(path.join(projectExtensions,'usage-test.js'),
        "import fs from 'node:fs'; export default ()=>fs.writeFileSync("+JSON.stringify(projectMarker)+",'loaded');");
      await writeFile(extension,`export default pi=>pi.registerProvider('antigravity',{usage:{id:'antigravity',
        async fetchUsage(){return {provider:'antigravity',fetchedAt:Date.now(),limits:[{id:'fixture',label:'Weekly',
          scope:{provider:'antigravity'},window:{id:'test-week',durationMs:604800000},
          amount:{remainingFraction:0.22,unit:'percent'}}]};}}});`);
      const env={HOME:home,PATH:'/usr/bin:/bin',OMP_SKIP_SETUP:'1',OMP_OFFLINE:'1',OMP_AUTH_ENCRYPT:'0',
        http_proxy:'http://127.0.0.1:1',https_proxy:'http://127.0.0.1:1',ALL_PROXY:'http://127.0.0.1:1'};
      for (const name of ['XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','TMPDIR']) {
        env[name]=path.join(temp,name); await mkdir(env[name],{recursive:true,mode:0o700});
      }
      const get=async (profile, overlayOnly=false)=>{
        const agentDir=path.join(home,'.omp','profiles',profile,'agent');
        await mkdir(agentDir,{recursive:true});
        const overlay=path.join(repo,'explicit-selected-usage.yml');
        if (profile==='with-meter' || overlayOnly) {
          await writeFile(path.join(agentDir,'models.yml'),JSON.stringify({providers:{antigravity:{
            baseUrl:'http://127.0.0.1:1/v1',apiKey:'inert-fixture-only',api:'openai-completions',models:[
              {id:'test',name:'Fixture',reasoning:false,input:['text'],contextWindow:8192,maxTokens:1024}]}}}));
          await writeFile(overlayOnly ? overlay : path.join(agentDir,'config.yml'),JSON.stringify({extensions:[extension]}));
        }
        return readUsage({executable:process.env.OMP_DESKTOP_TEST_CLI,args:['--profile',profile],cwd:repo,
          env:{...env,PI_CODING_AGENT_DIR:agentDir,PI_CONFIG_FILES:overlayOnly?overlay:''}},new AbortController().signal);
      };
      const withMeter=await get('with-meter'), empty=await get('without-meter');
      assert.equal(withMeter.status,'ready');
      assert.equal(withMeter.accounts.find(a=>a.provider==='antigravity')?.windows[0].remainingPercent,22);
      assert.deepEqual(empty.accounts,[]);
      const overlay=await get('explicit-overlay',true);
      assert.equal(overlay.accounts.find(a=>a.provider==='antigravity')?.windows[0].remainingPercent,22);
      await assert.rejects(access(projectMarker),{code:'ENOENT'});
      // Positive control: this benign fixture actually is discoverable when OMP itself is run inside the project.
      await nativeRun(process.env.OMP_DESKTOP_TEST_CLI,['--profile','without-meter','usage','--json','--redact'],
        {cwd:repo, env, timeout:15000, maxBuffer:262144});
      await access(projectMarker);
    } finally { await rm(temp,{recursive:true,force:true,maxRetries:3,retryDelay:100}); }
  });

test('preload auth invalidation is payloadless and unsubscribes exactly its own listener', () => {
  const { readFileSync } = require('node:fs');
  const vm = require('node:vm');
  const ipcRenderer = new EventEmitter();
  let desktop;
  vm.runInNewContext(readFileSync(path.join(__dirname, '../../preload.cjs'), 'utf8'), {
    require: name => {
      assert.equal(name, 'electron');
      return { contextBridge: { exposeInMainWorld: (key, api) => {
        assert.equal(key, 'ompDesktop'); desktop = api;
      } }, ipcRenderer, webUtils: {} };
    },
  });
  const first = [], second = [];
  const offFirst = desktop.onSubscriptionUsageInvalidated((...args) => first.push(args));
  const offSecond = desktop.onSubscriptionUsageInvalidated((...args) => second.push(args));
  const channel = 'omp:subscription-usage-invalidated';
  ipcRenderer.emit(channel, { sender: 'opaque' }, { providerId: 'private' });
  assert.deepEqual(first, [[]]);
  assert.deepEqual(second, [[]]);
  offFirst();
  offFirst();
  ipcRenderer.emit(channel);
  assert.deepEqual(first, [[]]);
  assert.deepEqual(second, [[], []]);
  offSecond();
  assert.equal(ipcRenderer.listenerCount(channel), 0);
});
