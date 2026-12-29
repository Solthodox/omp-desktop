'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const {
  offeredInspection, projectTools, projectTodo, projectJobs, projectSkills,
  projectDirs, projectRpcInspection, checkedInspection,
} = require('./assistant-native-inspection.cjs');

test('only literal native inspection names and unique non-shadowed native offers are accepted',()=>{
  assert.equal(offeredInspection([{name:'tools',source:'builtin'}],'tools'),true);
  assert.equal(offeredInspection([{name:'skills',source:'tui'}],'skills'),true);
  for(const name of ['rename','tools --dump','skills/../other','computer','login','skill:imagegen'])
    assert.equal(offeredInspection([{name,source:'builtin'}],name),false);
  assert.equal(offeredInspection([{name:'tools',source:'extension'}],'tools'),false);
  assert.equal(offeredInspection([{name:'tools',source:'builtin'},{name:'tools',source:'extension'}],'tools'),false);
});

test('native read projections are bounded, omit raw schemas/details/commands and do not invent facts',()=>{
  const tools=projectRpcInspection('tools',{dumpTools:[
    {name:'read',parameters:{secret:'PRIVATE_SCHEMA'},description:'PRIVATE_DESC'},
    {name:'https://private',description:'PRIVATE_URL'},{name:'read'}]},[],[]);
  assert.deepEqual(tools,{status:'ready',coverage:'active',tools:[{name:'read',active:true}]});
  assert.deepEqual(projectTools(['read'],['read','edit']),{status:'ready',coverage:'active_and_available',tools:[
    {name:'read',active:true},{name:'edit',active:false}]});
  assert.equal(projectTools(Array.from({length:200},(_,i)=>'tool'+i)).tools.length,128);
  assert.equal(projectTools(Array.from({length:200},(_,i)=>'tool'+i)).limited,true);
  const todo=projectTodo([{name:'Plan',tasks:[{content:'Check controls',status:'completed',details:'PRIVATE_DETAILS',notes:['PRIVATE_NOTES']},
    {content:'Investigate',status:'nonsense'}]}]);
  assert.deepEqual(todo,{status:'ready',phases:[{name:'Plan',tasks:[{content:'Check controls',status:'completed'},
    {content:'Investigate',status:'unknown'}]}]});
  assert.equal(projectTodo([{name:'A',tasks:Array.from({length:100},()=>({content:'T',status:'pending'}))}]).limited,true);
  assert.equal(projectTodo(undefined).status,'unavailable');
  const jobs=projectJobs([
    {id:'one',ownerId:'Main',status:'running',command:'PRIVATE_TOKEN',label:'PRIVATE_LABEL'},
    {id:'one',ownerId:'Main',status:'running'},
    {id:'foreign',ownerId:'Other',status:'failed',command:'PRIVATE_OTHER'},
  ],'reported_root_jobs',{ownerId:'Main'});
  assert.equal(jobs.counts.running,1);assert.equal(jobs.counts.failed,0);
  assert.doesNotMatch(JSON.stringify(jobs),/PRIVATE|foreign|one/);
  const skills=projectSkills([{source:'skill',name:'skill:fixture/check',description:'PRIVATE_SKILL',path:'/private'},
    {source:'extension',name:'skill:wrong'},{source:'skill',name:'skill:../escape'}]);
  assert.deepEqual(skills,{status:'ready',skills:[{name:'fixture/check'}]});
  assert.deepEqual(projectDirs('app',2),{status:'ready',workspace:'app',additionalCount:2});
  assert.equal(projectRpcInspection('dirs',{},[],[]).status,'unavailable');
  assert.equal(projectRpcInspection('skills',{},null,[]).status,'unavailable');
  assert.deepEqual(checkedInspection('tools',{...tools,raw:'PRIVATE'}),tools);
  assert.equal(checkedInspection('jobs',{...jobs,counts:{...jobs.counts,running:12345}}).status,'unavailable');
});

const omp=process.env.OMP_DESKTOP_TEST_CLI;
for(const backend of ['RPC','interactive']) test('installed OMP '+backend+': live scoped read-only native inspection, no provider or transcript mutation',
  {skip:!omp,timeout:120000},async t=>{
  const {createResumeFixture}=require('../../test/helpers/resume-fixture.cjs');
  const {RpcConnection}=require('./rpc-connection.cjs');
  const {createInteractiveOwner}=require('./interactive/interactive-owner.cjs');
  const {readChosenJournal}=require('../sessions/catalog/omp-metadata.cjs');
  const f=await createResumeFixture(omp);
  const cwd=f.project('native-inspection-'+backend), selection={cwd,profile:f.profile,mode:'tools'};
  let writer;
  t.after(async()=>{try{if(backend==='RPC')await writer?.stop();else await writer?.close();}finally{await f.close();}});
  fs.appendFileSync(path.join(f.agent,'config.yml'),'\nsetupVersion: 3\n');
  const skill=path.join(f.agent,'skills','fixture-inspection');
  fs.mkdirSync(skill,{recursive:true});
  fs.writeFileSync(path.join(skill,'SKILL.md'),'---\nname: fixture-inspection\ndescription: PRIVATE_SKILL_DESCRIPTION\n---\nPRIVATE_SKILL_BODY\n');
  const seed=await f.cliWriter(cwd);
  let state;
  try {
    await seed.prompt('seed north workspace');
    await seed.command('set_todos',{phases:[{name:'Fixture phase',tasks:[{content:'Verify controls',status:'pending',details:'PRIVATE_TODO_DETAIL',notes:['PRIVATE_TODO_NOTE']}]}]});
    state=await seed.command('get_state');
  } finally { await seed.close(); }
  const row=await readChosenJournal(state.sessionFile,f.version);
  assert.equal(row.status,'ready');
  const resume={id:state.sessionId,path:state.sessionFile,identity:row.identity,cwd,profile:f.profile,version:f.version};
  if(backend==='RPC') writer=new RpcConnection(omp,selection,{env:f.env,resume,version:f.version});
  else {
    writer=createInteractiveOwner({executable:omp,selection,resume,version:f.version,env:f.env,
      validateIdentity:async x=>x.id===resume.id&&x.path===resume.path&&(await readChosenJournal(resume.path,f.version)).identity===resume.identity,
      onTerminal:()=>true,onEvent:()=>{}});
    writer.surface='interactive';
  }
  await writer.start();
  const before=fs.readFileSync(resume.path), calls=f.server.completionCalls;
  const inspect=name=>writer.inspectAssistantCommand(name);
  for(const name of ['tools','todo','jobs']) {
    const catalog=await writer.listAssistantCommands({query:name,exact:true});
    assert.ok(catalog.items.some(r=>r.name===name&&r.source==='builtin'),JSON.stringify(catalog));
  }
  const tools=await inspect('tools');
  assert.equal(tools.status,'ready',JSON.stringify(tools));
  assert.ok(tools.tools.some(x=>x.name==='read'&&x.active),JSON.stringify(tools));
  const todo=await inspect('todo');
  assert.equal(todo.status,'ready',JSON.stringify(todo));
  assert.ok(todo.phases.some(p=>p.name==='Fixture phase'&&p.tasks.some(x=>x.content==='Verify controls'&&x.status==='pending')),JSON.stringify(todo));
  const jobs=await inspect('jobs');
  assert.equal(jobs.status,'ready',JSON.stringify(jobs));
  assert.equal(jobs.scope,backend==='RPC'?'known_subagents':'reported_root_jobs');
  assert.equal(jobs.counts.running,0);
  const skills=await inspect('skills');
  const dirs=await inspect('dirs');
  if(backend==='interactive') {
    assert.equal(skills.status,'ready',JSON.stringify(skills));
    assert.ok(skills.skills.some(x=>x.name==='fixture-inspection'),JSON.stringify(skills));
    assert.deepEqual(dirs,{status:'ready',workspace:'app',additionalCount:0});
  } else {
    // OMP 19.6.1 RPC exposes skill:<name>, not a /skills management command;
    // it does not report additional workspace directories in get_state.
    assert.equal(skills.status,'unavailable');
    assert.equal(dirs.status,'unavailable');
  }
  assert.equal((await inspect('login')).status,'unavailable');
  assert.doesNotMatch(JSON.stringify({tools,todo,jobs,skills,dirs}),/PRIVATE_|\/home\/|\.omp\//);
  assert.ok(before.equals(fs.readFileSync(resume.path)));
  assert.equal(f.server.completionCalls,calls);
});
