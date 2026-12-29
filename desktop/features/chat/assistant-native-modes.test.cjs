'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {test}=require('node:test');
const {modeChoice,projectVibeWorkers,projectModeState,checkedModeResult,allowedTransition,matchesTransition,modeFingerprint,allowsAssistantPrompt}=require('./assistant-native-modes.cjs');
const raw=(plan='inactive',vibe='inactive',goal='inactive',loop='inactive',objective='Fixture goal',tokenBudget=500)=>({
  plan:{status:plan,planFilePath:'/PRIVATE_PLAN'},vibe:{status:vibe},
  goal:{status:goal,objective,tokenBudget},loop:{status:loop},
});
test('native mode validation refuses arbitrary commands, plan-review answers and unbounded goals',()=>{
  assert.deepEqual(modeChoice('plan',{operation:'enter'}),{operation:'enter'});
  assert.deepEqual(modeChoice('vibe',{operation:'exit'}),{operation:'exit'});
  assert.deepEqual(modeChoice('goal',{operation:'enter',objective:'  Fixture  ',tokenBudget:500}),
    {operation:'enter',objective:'Fixture',tokenBudget:500});
  for(const name of ['plan-review','computer','loop','guided-goal','/plan']) assert.equal(modeChoice(name,{operation:'enter'}),null);
  for(const params of [{operation:'execute'},{operation:'exit',approve:true},{operation:'exit',objective:'x'}])
    assert.equal(modeChoice('plan',params),null);
  for(const params of [{operation:'enter',objective:'a'},{operation:'enter',objective:'\x1ba',tokenBudget:1},
    {operation:'enter',objective:'a',tokenBudget:0},{operation:'enter',objective:'a',tokenBudget:1e10},
    {operation:'edit',objective:'a',tokenBudget:500},{operation:'drop',force:true}])
    assert.equal(modeChoice('goal',params),null);
});
test('mode state never exports plan paths or native IDs; active/queued Vibe workers and unbounded goals fail closed',()=>{
  const plan=projectModeState(raw('active'));
  assert.equal(plan.mode,'plan');assert.doesNotMatch(JSON.stringify(plan),/PRIVATE_PLAN/);
  const workers=projectVibeWorkers([{state:'running',queued:1,id:'PRIVATE_ID',currentToolArgs:'PRIVATE_ARGS'},{state:'idle',queued:0}]);
  assert.deepEqual(workers,{live:2,active:1,pending:1});
  assert.equal(projectVibeWorkers([{state:'maybe',queued:0}]),null);
  const vibe=projectModeState(raw('inactive','active'),undefined,workers);
  assert.equal(allowedTransition(vibe,'vibe',{operation:'exit'}).status,'busy');
  assert.equal(allowedTransition(projectModeState(raw('inactive','active')),'vibe',{operation:'exit'}).status,'unavailable');
  assert.equal(allowedTransition(projectModeState(raw('inactive','active'),undefined,{live:2,active:0,pending:0}),'vibe',{operation:'exit'}).status,'local_only');
  const goal=projectModeState(raw('inactive','inactive','paused'),{id:'PRIVATE_GOAL',objective:'Fixture goal',tokenBudget:500,tokensUsed:20});
  assert.equal(goal.goal.tokensUsed,20);assert.doesNotMatch(JSON.stringify(goal),/PRIVATE/);
  assert.equal(allowedTransition(goal,'goal',{operation:'enter',objective:'Different',tokenBudget:500}).status,'conflict');
  assert.equal(allowedTransition(projectModeState({ ...raw(),goal:{status:'paused',objective:'Unbounded'} }),'goal',{operation:'resume'}).status,'refused');
  assert.equal(allowedTransition(projectModeState(raw('inactive','inactive','inactive','active')),'plan',{operation:'enter'}).status,'busy');
  assert.equal(matchesTransition(goal,'goal',{operation:'pause'}),true);
  assert.equal(matchesTransition(goal,'goal',{operation:'resume'}),false);
  assert.equal(modeFingerprint(checkedModeResult({...goal,private:'PRIVATE'})),modeFingerprint(goal));
});
test('assistant prompt admission compares actual native mode and refuses persistent work',()=>{
  assert.equal(allowsAssistantPrompt(raw(),'tools'),true);
  assert.equal(allowsAssistantPrompt(raw('active'),'plan'),true);
  assert.equal(allowsAssistantPrompt(raw('active'),'tools'),false);
  assert.equal(allowsAssistantPrompt(raw(),'plan'),false);
  for(const state of [raw('inactive','active'),raw('inactive','inactive','active'),
    raw('inactive','inactive','paused'),raw('inactive','inactive','inactive','active'),{},
    null,Promise.resolve(raw())]) {
    assert.equal(allowsAssistantPrompt(state,'tools'),false);
    assert.equal(allowsAssistantPrompt(state,'plan'),false);
  }
  for(const mode of ['goal','vibe','loop',undefined]) assert.equal(allowsAssistantPrompt(raw(),mode),false);
});
const omp=process.env.OMP_DESKTOP_TEST_CLI;
test('installed OMP interactive: bounded native mode controls refuse raced persistent prompts',
  {skip:!omp,timeout:120000},async t=>{
  const {createResumeFixture}=require('../../test/helpers/resume-fixture.cjs');
  const {createInteractiveOwner}=require('./interactive/interactive-owner.cjs');
  const {readChosenJournal}=require('../sessions/catalog/omp-metadata.cjs');
  const f=await createResumeFixture(omp);
  let writer;
  t.after(async()=>{try{await writer?.close();}finally{await f.close();}});
  const cwd=f.project('assistant-mode'),selection={cwd,profile:f.profile,mode:'tools'};
  fs.appendFileSync(path.join(f.agent,'config.yml'),'\nsetupVersion: 3\n');
  const seed=await f.seedChat(cwd,{text:'seed north workspace',title:'Native mode fixture'});
  const row=await readChosenJournal(seed.file,f.version);
  const resume={id:seed.id,path:seed.file,identity:row.identity,cwd,profile:f.profile,version:f.version};
  const events=[];
  writer=createInteractiveOwner({executable:omp,selection,resume,version:f.version,env:f.env,
    validateIdentity:async x=>x.id===resume.id&&x.path===resume.path&&(await readChosenJournal(seed.file,f.version)).identity===resume.identity,
    onTerminal:()=>true,onEvent:msg=>events.push(msg)});
  writer.surface='interactive';
  await writer.start();
  for(const name of ['plan','goal','vibe']) {
    const offer=await writer.listAssistantCommands({query:name,exact:true});
    assert.ok(offer.items.some(r=>r.name===name&&r.source==='tui'),JSON.stringify(offer));
  }
  const calls=f.server.completionCalls;
  let previous=fs.readFileSync(seed.file);
  const inspect=name=>writer.inspectAssistantMode(name);
  const change=(name,operation,extra={},prior=null)=>writer.changeAssistantMode(name,{operation,...extra},()=>true,prior);
  const initial=await inspect('plan');
  assert.equal(initial.mode,'tools',JSON.stringify(initial));
  assert.deepEqual((await writer.changeAssistantMode('plan',{operation:'enter'},()=>false)).status,'stale');
  assert.ok(previous.equals(fs.readFileSync(seed.file)));
  let r=await change('plan','enter');
  assert.equal(r.status,'changed',JSON.stringify(r));assert.equal(r.mode,'plan');
  assert.equal((await writer.sendAssistantPrompt('Stale expected Tools mode','tools',()=>true)).status,'refused');
  assert.equal(f.server.completionCalls,calls);
  assert.equal((await change('goal','enter',{objective:'Fixture goal',tokenBudget:500})).status,'conflict');
  assert.equal((await change('vibe','enter')).status,'conflict');
  assert.equal((await change('plan','exit')).mode,'tools');
  r=await change('goal','enter',{objective:'Fixture goal',tokenBudget:500});
  assert.equal(r.status,'changed',JSON.stringify(r));assert.equal(r.goal.objective,'Fixture goal');assert.equal(r.goal.tokenBudget,500);
  await new Promise(resolve=>setTimeout(resolve,750));
  assert.equal(f.server.completionCalls,calls,'Goal entry must not itself invoke the provider.');
  assert.equal((await writer.sendAssistantPrompt('Stale expected Tools mode','tools',()=>true)).status,'refused');
  assert.equal(f.server.completionCalls,calls);
  assert.equal((await change('goal','enter',{objective:'Replace',tokenBudget:501})).status,'conflict');
  const active=await inspect('goal');
  r=await change('goal','pause',{},active);
  assert.equal(r.status,'changed',JSON.stringify(r));assert.equal(r.goal.status,'paused');
  assert.equal((await change('goal','drop',{},active)).status,'stale','A stale inspected goal state cannot authorize a different transition.');
  r=await change('goal','resume');
  assert.equal(r.status,'changed',JSON.stringify(r));assert.equal(r.goal.status,'active');
  await new Promise(resolve=>setTimeout(resolve,750));
  assert.equal(f.server.completionCalls,calls,'Goal resume must not itself invoke the provider.');
  r=await change('goal','drop');
  assert.equal(r.status,'changed',JSON.stringify(r));assert.equal(r.mode,'tools');
  r=await change('vibe','enter');
  assert.equal(r.status,'changed',JSON.stringify(r));assert.equal(r.mode,'vibe');
  assert.equal((await writer.sendAssistantPrompt('Stale expected Plan mode','plan',()=>true)).status,'refused');
  assert.equal(f.server.completionCalls,calls);
  assert.deepEqual((await inspect('vibe')).workers,{live:0,active:0,pending:0});
  const vibeBefore=fs.readFileSync(seed.file);
  r=await change('vibe','exit');
  assert.equal(r.status,'local_only',JSON.stringify(r));
  assert.equal((await inspect('vibe')).mode,'vibe');
  assert.ok(vibeBefore.equals(fs.readFileSync(seed.file)),'Unverified native journal rewrite must not be initiated remotely.');
  assert.equal(f.server.completionCalls,calls);
  const after=await readChosenJournal(seed.file,f.version);
  assert.equal(after.id,resume.id);assert.equal(after.identity,resume.identity);
  assert.equal(writer.currentSession.sessionId,resume.id);
});

for (const expectedMode of ['tools','plan']) test('installed OMP interactive: exact '+expectedMode+' assistant prompt is admitted once',
  {skip:!omp,timeout:60000},async t=>{
  const {createResumeFixture}=require('../../test/helpers/resume-fixture.cjs');
  const {createInteractiveOwner}=require('./interactive/interactive-owner.cjs');
  const {readChosenJournal}=require('../sessions/catalog/omp-metadata.cjs');
  const f=await createResumeFixture(omp);
  let writer;
  t.after(async()=>{try{await writer?.close();}finally{await f.close();}});
  const cwd=f.project('assistant-prompt-'+expectedMode),selection={cwd,profile:f.profile,mode:'tools'};
  fs.appendFileSync(path.join(f.agent,'config.yml'),'\nsetupVersion: 3\n');
  const seed=await f.seedChat(cwd,{text:'seed north workspace',title:'Native prompt fixture'});
  const row=await readChosenJournal(seed.file,f.version);
  const resume={id:seed.id,path:seed.file,identity:row.identity,cwd,profile:f.profile,version:f.version};
  const turnEvents=[];
  writer=createInteractiveOwner({executable:omp,selection,resume,version:f.version,env:f.env,
    validateIdentity:async x=>x.id===resume.id&&x.path===resume.path&&(await readChosenJournal(seed.file,f.version)).identity===resume.identity,
    onTerminal:()=>true,onTurn:msg=>turnEvents.push(msg)});
  writer.surface='interactive';
  await writer.start();
  if(expectedMode==='plan') assert.equal((await writer.changeAssistantMode('plan',{operation:'enter'},()=>true)).mode,'plan');
  const beforeCalls=f.server.completionCalls, beforeEvents=turnEvents.length;
  const prompt='usage fixture admission '+expectedMode;
  const sent=await writer.sendAssistantPrompt(prompt,expectedMode,()=>true);
  assert.equal(sent.status,'admitted',JSON.stringify(sent));
  const deadline=Date.now()+15000;
  while(!turnEvents.slice(beforeEvents).some(e=>e.kind==='queue-ready')&&Date.now()<deadline)
    await new Promise(resolve=>setTimeout(resolve,30));
  assert.ok(turnEvents.slice(beforeEvents).some(e=>e.kind==='queue-ready'),'Native prompt must settle.');
  assert.ok(f.server.completionCalls>beforeCalls,'The native provider must receive the prompt.');
  // The local provider may also receive native auxiliary/model calls. Count
  // the actual user entry in the persisted OMP journal, not those requests.
  const prompts=fs.readFileSync(seed.file,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line))
    .filter(entry=>entry.message?.role==='user' &&
      (typeof entry.message.content==='string'?entry.message.content:
        entry.message.content?.filter(part=>part.type==='text').map(part=>part.text).join(''))===prompt);
  assert.equal(prompts.length,1,'Exactly one persisted user prompt.');
});

test('installed OMP interactive: a local Goal armed during assistant host verification cannot start from stale Tools admission',
  {skip:!omp,timeout:60000},async t=>{
  const {createResumeFixture}=require('../../test/helpers/resume-fixture.cjs');
  const {createInteractiveOwner}=require('./interactive/interactive-owner.cjs');
  const {readChosenJournal}=require('../sessions/catalog/omp-metadata.cjs');
  const f=await createResumeFixture(omp);
  let writer,holdNextIdentity;
  t.after(async()=>{try{await writer?.close();}finally{await f.close();}});
  const cwd=f.project('assistant-mode-race'),selection={cwd,profile:f.profile,mode:'tools'};
  fs.appendFileSync(path.join(f.agent,'config.yml'),'\nsetupVersion: 3\n');
  const seed=await f.seedChat(cwd,{text:'seed north workspace',title:'Native race fixture'});
  const row=await readChosenJournal(seed.file,f.version);
  const resume={id:seed.id,path:seed.file,identity:row.identity,cwd,profile:f.profile,version:f.version};
  writer=createInteractiveOwner({executable:omp,selection,resume,version:f.version,env:f.env,
    validateIdentity:async x=>{
      const hold=holdNextIdentity;holdNextIdentity=undefined;
      if(hold) {hold.entered();await hold.release;}
      return x.id===resume.id&&x.path===resume.path&&(await readChosenJournal(seed.file,f.version)).identity===resume.identity;
    },
    onTerminal:()=>true});
  writer.surface='interactive';
  await writer.start();
  const calls=f.server.completionCalls;
  // Reproduce the race: host selected Tools, then a local native Goal is
  // armed while the assistant's identity verification is awaiting I/O.
  // Its stale request reaches the native sideband but must not start Goal.
  let entered,release;
  const waiting=new Promise(resolve=>entered=resolve);
  const resumed=new Promise(resolve=>release=resolve);
  holdNextIdentity={entered,release:resumed};
  const competingPrompt=writer.sendAssistantPrompt('Do not start a persistent task','tools',()=>true);
  await waiting;
  try {
    let local;
    for(let i=0;i<10;i++) {
      local=await writer.setMode('goal','enter','Local race objective',500);
      if(local.mode==='goal'||!/Another mode transition is running/u.test(local.message||'')) break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(local.mode,'goal',JSON.stringify(local));
  } finally {release();}
  const refused=await competingPrompt;
  assert.equal(refused.status,'refused',JSON.stringify(refused));
  assert.equal(f.server.completionCalls,calls,'A stale Tools prompt may not start native Goal.');
  assert.equal((await writer.sendAssistantPrompt('Revoked during admission','tools',()=>false)).status,'stale');
  assert.equal(f.server.completionCalls,calls);
  assert.equal((await writer.inspectAssistantMode('goal')).goal.objective,'Local race objective');
  assert.equal((await readChosenJournal(seed.file,f.version)).identity,resume.identity);
});
