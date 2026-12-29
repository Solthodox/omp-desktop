'use strict';

const assert=require('node:assert/strict');
const test=require('node:test');
const fs=require('node:fs'), path=require('node:path');
const {runAssistantCommands}=require('./native-commands.cjs');
const {validateToolCall}=require('./tools.cjs');
const {assistantCommandPage}=require('../chat/composer-commands.cjs');

function fixture(writer, record={}) {
  let binding=writer, gen=1, live=false, granted=true;
  const viewApi={getTarget:()=>({id:'j1',identity:'inode1',cwd:'/test',path:'/test/j1'}),getWriter:()=>binding,getGeneration:()=>gen,getScope:()=>({scopeKey:'a'}),assistantModelChangeAllowed:()=>!live};
  const call=async params=>{
    const p=validateToolCall('omp_commands',{chatId:'cht_here',...params});
    if (!p.ok) return p;
    return runAssistantCommands({params:p.params,current:()=>granted,
      resolve:async()=>({ok:true,writer,record,viewApi,bindingCurrent:()=>true}),touch:(r,patch)=>Object.assign(r,patch)});
  };
  return {call,viewApi,setLive:v=>live=v,revoke:()=>granted=false,replace:()=>{binding={};gen++;}};
}
const synthetic = () => [{name:'model',source:'builtin',aliases:['models'],path:'/private'},
  {name:'effort',source:'builtin'},{name:'advisor',source:'builtin'},
  {name:'login',source:'tui'}, {name:'write-private',source:'extension'},
  {name:'btw',source:'builtin'}];
test('closed schema and live catalog classify independent of extension claims; no raw path, code or approvals',async()=>{
  let changes=0;
  const w={listAssistantCommands:async p=>assistantCommandPage(synthetic(),p),
    setChatOption(){changes++;throw Error();}};
  const f=fixture(w);
  const page=await f.call({action:'list'});
  assert.deepEqual(page.items.map(x=>x.route),['native','native','native','local_only','local_only','omp_side_chat']);
  assert.ok(!JSON.stringify(page).includes('/private'));
  for (const p of [
    {action:'run',name:'model',provider:'x',id:'y',requestKey:'k',approve:true},
    {action:'run',name:'model',provider:'x',id:'y'},
    {action:'run',name:'bash',text:'list',requestKey:'k'},
    {action:'run',name:'advisor',enabled:'yes',requestKey:'k'},
    {action:'inspect',name:'effort',requestKey:'k'},
    {action:'list',query:'bad\nquery'},
  ]) assert.equal((await f.call(p)).ok,false);
  for (const name of ['login','write-private']) assert.equal((await f.call({action:'run',name,requestKey:'k'})).status,'local_only');
  assert.equal((await f.call({action:'run',name:'btw',requestKey:'k'})).status,'omp_side_chat');
  // Extension named 'model' is not the built-in model selector.
  w.listAssistantCommands=async p=>assistantCommandPage([{name:'model',source:'extension'}],p);
  assert.equal((await f.call({action:'run',name:'model',provider:'foo',id:'bar',requestKey:'k'})).status,'local_only');
  const nested='skill:flujo/edición';
  w.listAssistantCommands=async p=>assistantCommandPage([{name:nested,source:'skill'}],p);
  assert.equal((await f.call({action:'list',query:'edición'})).items[0].name,nested);
  assert.equal((await f.call({action:'inspect',name:nested})).status,'local_only');
  assert.equal((await f.call({action:'run',name:nested,requestKey:'r'})).status,'local_only');
  assert.equal((await f.call({action:'inspect',name:'../foo'})).ok,false);
  assert.equal(changes,0);
});

test('native selection refuses stale grants, generation replacement, Live ownership and pending human decisions',async()=>{
  const p={action:'run',name:'model',provider:'p',id:'m',requestKey:'k'};
  for(const state of ['revoked','replaced','pending','live']) {
    let applies=0;
    const rec={};
    const w={listAssistantCommands:async page=>{
      if(state==='revoked') f.revoke(); else if (state==='replaced') f.replace();
      return assistantCommandPage(synthetic(),page);
    },setChatOption:async()=>{applies++;throw Error();}};
    const f=fixture(w,rec);
    if(state==='pending') rec.pendingHumanKind='approval'; if(state==='live') f.setLive(true);
    assert.ok(['stale','busy','local_only'].includes((await f.call(p)).status)); assert.equal(applies,0);
  }
  const w={listAssistantCommands:async page=>assistantCommandPage(synthetic(),page),async setChatOption(choice,admit){
    f.revoke(); assert.equal(admit(),false); return {status:'stale'};
  }};
  const f=fixture(w);
  assert.equal((await f.call(p)).status,'stale');
});

test('catalog pages cover every row with bounded metadata and canonical selection',()=>{
  const items=Array.from({length:123},(_,i)=>({name:'p:'+i,source:'extension',description:'secret'.repeat(10000)}));
  const names=[];
  let offset=0;do{
    const r=assistantCommandPage(items,{offset});assert.equal(r.total,123);assert.ok(r.items.length<=30);
    names.push(...r.items.map(x=>x.name));assert.doesNotMatch(JSON.stringify(r),/secret/);offset=r.nextOffset;
  }while(offset!==null);
  assert.deepEqual(names,items.map(x=>x.name));
});

test('profile policy and compaction require local approval on the original model; concurrent requests, stale and declined writes never land',async()=>{
  const offers=[{name:'extended-context',source:'builtin'},{name:'compact',source:'builtin'}];
  for(const decision of ['open_chat','declined','changed','revoked','approved']){
    let flag=false,compacts=0,model='m',reviews=0,enter,release;
    const entered=new Promise(r=>enter=r),held=new Promise(r=>release=r);
    const writer={listAssistantCommands:async page=>assistantCommandPage(offers,page),
      getChatOptions:async()=>({status:'ready',current:{provider:'f',id:model},effort:'low'}),
      async composerExtendedContext(action,check){assert.ok(check());flag=action==='on';return {status:'ready',enabled:flag};},
      async compactComposerContext(check){assert.ok(check());compacts++;return {status:'completed'};}};
    const f=fixture(writer); f.viewApi.confirmAssistantCommand=async()=>{
      reviews++;enter();await held;if(decision==='revoked') f.revoke();if(decision==='changed') model='new';
      return ['changed','revoked'].includes(decision)?'approved':decision;
    };
    const first=f.call({action:'run',name:'extended-context',enabled:true,requestKey:'p'});
    await entered;
    assert.equal((await f.call({action:'run',name:'compact',requestKey:'q'})).status,'busy');
    release(); const r=await first;
    assert.equal(flag,decision==='approved');assert.equal(compacts,0);assert.equal(reviews,1);
    assert.equal(r.status,({approved:'changed',open_chat:'open_chat',declined:'declined',changed:'stale',revoked:'stale'})[decision]);
    if(decision==='approved') assert.equal((await f.call({action:'run',name:'compact',requestKey:'r'})).status,'completed');
  }
});
test('typed mode operations cannot approve reviews, bypass an existing mode or accept an unbounded goal',async()=>{
  let entries=0,mode='tools';
  const w={surface:'interactive',listAssistantCommands:async page=>assistantCommandPage([{name:'plan',source:'tui'},{name:'goal',source:'tui'}],page),
    async changeAssistantMode(name,choice,admit){
      assert.equal(name,'plan');assert.ok(admit());entries++;mode=choice.operation==='enter'?'plan':'tools';
      return {status:'changed',mode,modes:{plan:mode==='plan'?'active':'inactive',vibe:'inactive',goal:'inactive',loop:'inactive'}};
    }};
  const f=fixture(w), command={action:'run',name:'plan',requestKey:'p'};
  assert.equal((await f.call({...command,enabled:false})).ok,false);
  assert.equal((await f.call({...command,operation:'execute'})).ok,false);
  assert.equal((await f.call({...command,enabled:true})).status,'changed');
  assert.equal((await f.call({...command,operation:'exit'})).status,'changed');
  w.pendingReview={};assert.equal((await f.call({...command,enabled:true})).status,'busy');
  assert.equal((await f.call({...command,name:'goal',operation:'enter',objective:'Unbounded'})).ok,false);
  assert.equal((await f.call({...command,name:'goal',operation:'enter',objective:'Unbounded',tokenBudget:0})).ok,false);
  assert.equal(entries,2);
});
test('Vibe discovery advertises native entry only, including before RPC handoff',async()=>{
  for(const surface of ['rpc','interactive']) {
    const w={surface,listAssistantCommands:async page=>assistantCommandPage([{name:'vibe',source:'tui'}],page),
      inspectAssistantMode:async()=>({status:'ready',mode:'tools',modes:{plan:'inactive',goal:'inactive',vibe:'inactive',loop:'inactive'}})};
    const f=fixture(w);
    const report=await f.call({action:'inspect',name:'vibe'});
    assert.deepEqual(report.operations,['enter']);
    assert.match(report.requiresLocal,/exit Vibe locally/);
  }
});
test('service tiers review only higher-cost or global changes; refusal and stale recheck do not mutate',async()=>{
  for(const [name,scope,desired,review,permit] of [
    ['fast','session',false,false,true],['ultrafast','session',true,true,true],
    ['slow','session',true,false,true],['slow','session',false,true,false],
    ['slow','global',true,true,true],['fast','session',true,true,false],
  ]) {
    let count=0,reviews=0;
    const w={listAssistantCommands:async p=>assistantCommandPage([{name,source:'builtin'}],p),
      getChatOptions:async()=>({status:'ready',current:{provider:'p',id:'m'},effort:'low'}),
      async controlAssistantCommand(n,r,admit){
        assert.equal(n,name);assert.ok(admit());if(r.action==='inspect')return {status:'ready',scope,enabled:!desired,supported:true};
        count++;assert.deepEqual(r.expect,{provider:'p',id:'m',scope});return {status:'changed',scope,enabled:r.choice.enabled};
      }};
    const f=fixture(w);
    f.viewApi.confirmAssistantCommand=async(n,flag,admit,target)=>{
      reviews++;assert.ok(admit());assert.equal(n,name);assert.equal(flag,desired);assert.equal(target.scope,scope);
      return permit?'approved':'declined';
    };
    const r=await f.call({action:'run',name,enabled:desired,requestKey:'tier'});
    assert.equal(r.status,permit?'changed':'declined',JSON.stringify(r));
    assert.equal(reviews,Number(review));assert.equal(count,Number(permit));
  }
  let applied=0;
  const w={listAssistantCommands:async p=>assistantCommandPage([{name:'fast',source:'builtin'}],p),
    getChatOptions:async()=>({status:'ready',current:{provider:'p',id:'m'},effort:'low'}),
    async controlAssistantCommand(_n,r){if(r.action==='inspect')return {status:'ready',scope:'session',enabled:false};applied++;}};
  const f=fixture(w);f.viewApi.confirmAssistantCommand=async()=>{f.revoke();return 'approved';};
  assert.equal((await f.call({action:'run',name:'fast',enabled:true,requestKey:'tier-revoke'})).status,'stale');assert.equal(applied,0);
});
test('pin is an explicit scoped desired state and usage is a redacted inspect-only report', async()=>{
  const offers=[{name:'pin',source:'builtin'},{name:'unpin',source:'builtin'},{name:'usage',source:'builtin'}];
  const w={listAssistantCommands:async p=>assistantCommandPage(offers,p)};
  const f=fixture(w);
  f.viewApi.inspectAssistantUsage=async()=>({status:'ready',accounts:[
    {provider:'openai-codex',accountLabel:'PRIVATE',windows:[{kind:'5h',remainingPercent:42,resetsAt:123,secret:'PRIVATE'},
      {kind:'weekly',remainingPercent:Infinity,model:'https://PRIVATE'}]},
    {provider:'PRIVATE://password',windows:[]}],fetchedAt:123});
  assert.deepEqual((await f.call({action:'list'})).items.map(x=>x.route),['native','native','inspect_only']);
  assert.deepEqual(await f.call({action:'inspect',name:'usage'}),{status:'ready',accounts:[{provider:'openai-codex',fetchedAt:null,windows:[
      {kind:'5h',remainingPercent:42,resetsAt:123},{kind:'weekly',remainingPercent:null,resetsAt:null}]}],fetchedAt:123,stale:false});
  assert.equal((await f.call({action:'run',name:'usage',requestKey:'x'})).status,'inspect_only');
  assert.equal((await f.call({action:'run',name:'pin',id:'other',requestKey:'x'})).ok,false);
  let pinned=false;
  async function change(name,action='run') {
    return runAssistantCommands({params:{chatId:'cht_here',action,name},current:()=>true,
      resolve:async()=>({ok:true,writer:w,record:{},viewApi:f.viewApi,bindingCurrent:()=>true,
        async pinChat(desired,admit){assert.ok(admit());if(desired===undefined)return {status:'ready',pinned};
          pinned=desired;return {status:'done',pinned};}}),touch:()=>{}});
  }
  assert.deepEqual(await change('pin','inspect'),{status:'ready',pinned:false});
  assert.deepEqual(await change('pin'),{status:'changed',pinned:true});
  assert.deepEqual(await change('pin'),{status:'changed',pinned:true});
  assert.deepEqual(await change('unpin'),{status:'changed',pinned:false});
});

test('rename is a bounded literal native metadata action, not an arbitrary command or stale write', async()=>{
  let writes=0, title='Old title';
  const target={id:'j1',identity:'inode1',cwd:'/test',path:'/test/j1'};
  const offers=[{name:'rename',source:'builtin'},{name:'mcp',source:'builtin'},
    {name:'new',source:'tui'},{name:'resume',source:'tui'},{name:'hub',source:'tui'}];
  const w={listAssistantCommands:async p=>assistantCommandPage(offers,p), getSessionInfo:async()=>({status:'ready',info:{name:title}}),
    renameChat:async (next,admit)=>{assert.ok(admit());writes++;title=next;return {status:'changed',title};},
    listComposerMcp:async()=>({status:'ready',servers:[{name:'fixture',status:'connected',url:'PRIVATE'},
      {name:'https://private',status:'connected'},{name:'unsafe',status:'PRIVATE'}]})};
  const record={};const f=fixture(w,record);f.viewApi.getTarget=()=>target;
  assert.deepEqual((await f.call({action:'list'})).items.map(x=>x.route),['native','inspect_only','omp_create','omp_open','omp_subagents']);
  assert.equal((await f.call({action:'inspect',name:'rename'})).title,title);
  assert.deepEqual(await f.call({action:'inspect',name:'mcp'}),{status:'ready',servers:[{name:'fixture',status:'connected'}]});
  assert.equal((await f.call({action:'run',name:'mcp',requestKey:'x'})).status,'inspect_only');
  const command={action:'run',name:'rename',requestKey:'rename',title:'dot jobs'};
  for(const bad of ['', '   ', '\nName', 'Name\r', 'a\u2028b', 'a\u202eb', 'a'.repeat(121), 5])
    assert.equal((await f.call({...command,title:bad})).ok,false);
  assert.equal((await f.call({...command,args:';;'})).ok,false);
  assert.deepEqual(await f.call({...command,title:'  dot   jobs  '}),{status:'changed',title:'dot jobs'});
  assert.equal(record.title,'dot jobs');assert.equal(writes,1);
  // Re-check the immutable target after discovery before any side effect.
  w.listAssistantCommands=async p=>{target.identity='replacement';return assistantCommandPage(offers,p);};
  assert.equal((await f.call(command)).status,'stale');assert.equal(writes,1);
  target.identity='inode1';w.listAssistantCommands=async p=>assistantCommandPage(offers,p);
  w.pendingReview={};assert.equal((await f.call(command)).status,'busy');assert.equal(writes,1);delete w.pendingReview;
  w.listAssistantCommands=async p=>assistantCommandPage([{name:'rename',source:'extension'}],p);
  assert.equal((await f.call(command)).status,'local_only');assert.equal(writes,1);
});

const omp=process.env.OMP_DESKTOP_TEST_CLI;
test('installed OMP RPC: choose model in an unmaterialized chat before the first prompt', {skip:!omp,timeout:60000},async t=>{
  const {createResumeFixture}=require('../../test/helpers/resume-fixture.cjs');
  const {RpcConnection}=require('../chat/rpc-connection.cjs');
  const f=await createResumeFixture(omp,{reasoningModel:'test-reasoning'});
  const cwd=f.project('assistant-fresh-model'), writer=new RpcConnection(omp,{cwd,profile:f.profile,mode:'tools'},
    {env:f.env,newSession:true,version:f.version});
  t.after(async()=>{try{await writer.stop();}finally{await f.close();}});
  const started=await writer.start(), h=fixture(writer), calls=f.server.completionCalls;
  assert.equal(writer.target.identity,undefined);
  const choice={provider:'localfixture',id:'test-reasoning'};
  assert.ok((await h.call({action:'inspect',name:'model',query:'localfixture'})).items.some(m=>m.id===choice.id));
  const selected=await h.call({action:'run',name:'model',...choice,requestKey:'fresh-model'});
  assert.deepEqual(selected.current,choice);assert.equal(writer.target.id,started.sessionId);assert.equal(writer.target.identity,undefined);
  assert.equal(f.server.completionCalls,calls);
});
for(const backend of ['RPC','interactive']) test('installed OMP '+backend+': fresh native command catalog; selects model and effort in the exact writer without a provider prompt',{skip:!omp,timeout:120000},async t=>{
  const {createResumeFixture}=require('../../test/helpers/resume-fixture.cjs');
  const {RpcConnection}=require('../chat/rpc-connection.cjs');
  const {createInteractiveOwner}=require('../chat/interactive/interactive-owner.cjs');
  const {readChosenJournal}=require('../sessions/catalog/omp-metadata.cjs');
  const f=await createResumeFixture(omp,{reasoningModel:'test-reasoning'});
  const cwd=f.project('assistant-command-'+backend), selection={cwd,profile:f.profile,mode:'tools'};
  let writer;
  t.after(async()=>{try{if(backend==='RPC')await writer?.stop();else await writer?.close();}finally{await f.close();}});
  fs.appendFileSync(path.join(f.agent,'config.yml'),'setupVersion: 3\n');
  const seed=await f.seedChat(cwd,{text:'seed north workspace',title:'Original name',expectedReply:'NORTH-SAVED-REPLY'});
  const row=await readChosenJournal(seed.file,f.version);
  const resume={id:seed.id,path:seed.file,identity:row.identity,cwd,profile:f.profile,version:f.version};
  if(backend==='RPC') writer=new RpcConnection(omp,selection,{env:f.env,resume,version:f.version,settingsExtension:path.resolve(__dirname,'../settings/live-settings-bridge.mjs')});
  else {
    writer=createInteractiveOwner({executable:omp,selection,resume,version:f.version,env:f.env,
      validateIdentity:async x=>x.id===resume.id&&x.path===resume.path&&(await readChosenJournal(seed.file,f.version)).identity===resume.identity,
      onTerminal:()=>true,onEvent:()=>{}});
    writer.surface='interactive'; // Desktop marks the adopted interactive candidate in main.cjs.
  }
  const start=await writer.start(), h=fixture(writer), calls=f.server.completionCalls;
  h.viewApi.getTarget=()=>backend==='RPC'?writer.target:resume;
  const titleRows=()=>fs.readFileSync(seed.file,'utf8').trim().split('\n').map(JSON.parse).filter(e=>e.type==='title_change');
  const titleCount=titleRows().length;
  const rename=await h.call({action:'run',name:'rename',title:'  dot   jobs  ',requestKey:'rename-1'});
  assert.deepEqual(rename,{status:'changed',title:'dot jobs'});
  const persisted=await readChosenJournal(seed.file,f.version);
  assert.equal(persisted.identity,row.identity);assert.equal(persisted.id,seed.id);assert.equal(persisted.savedTitle,'dot jobs');
  assert.equal(titleRows().length,titleCount+1);assert.equal(titleRows().at(-1).title,'dot jobs');assert.equal(titleRows().at(-1).source,'user');
  assert.equal((await h.call({action:'inspect',name:'rename'})).title,'dot jobs');
  assert.equal(calls,f.server.completionCalls);
  const skillful=await h.call({action:'inspect',name:'skillful'});
  assert.equal(skillful.status,'ready',JSON.stringify(skillful));
  const skillChange=await h.call({action:'run',name:'skillful',enabled:!skillful.enabled,requestKey:'skillful'});
  assert.equal(skillChange.status,'changed',JSON.stringify(skillChange));assert.equal(skillChange.enabled,!skillful.enabled);
  assert.equal((await h.call({action:'inspect',name:'skillful'})).enabled,!skillful.enabled);
  const sampling=await h.call({action:'inspect',name:'sampling'});
  assert.equal(sampling.status,'ready',JSON.stringify(sampling));
  const setSampling=await h.call({action:'run',name:'sampling',parameter:'temperature',value:0.37,requestKey:'sampling-on'});
  assert.equal(setSampling.status,'changed',JSON.stringify(setSampling));assert.equal(setSampling.overrides.temperature,0.37);
  const resetSampling=await h.call({action:'run',name:'sampling',parameter:'temperature',reset:true,requestKey:'sampling-off'});
  assert.equal(resetSampling.status,'changed',JSON.stringify(resetSampling));assert.equal(resetSampling.overrides.temperature,null);
  const slow=await h.call({action:'inspect',name:'slow'});assert.equal(slow.status,'ready',JSON.stringify(slow));assert.equal(slow.supported,false);
  h.viewApi.confirmAssistantCommand=async()=> 'approved';
  assert.equal((await h.call({action:'run',name:'slow',enabled:true,requestKey:'slow-offer'})).status,'unsupported');
  const tools=await h.call({action:'inspect',name:'tools'});assert.equal(tools.status,'ready',JSON.stringify(tools));assert.ok(tools.tools.some(t=>t.name==='read'));
  assert.equal((await h.call({action:'inspect',name:'todo'})).status,'ready');
  assert.equal((await h.call({action:'inspect',name:'jobs'})).status,'ready');
  assert.equal(calls,f.server.completionCalls);
  const l=await h.call({action:'list',query:'model'});assert.equal(l.status,'ready',JSON.stringify(l));
  assert.ok(l.items.some(r=>r.name==='model'&&r.route==='native'));
  const options=await h.call({action:'inspect',name:'model',query:'localfixture'});
  const m={provider:'localfixture',id:'test-reasoning'};assert.ok(options.items.some(x=>x.id===m.id&&x.provider===m.provider));
  const selected=await h.call({action:'run',name:'model',...m,requestKey:'m'});assert.equal(selected.status,'changed',JSON.stringify(selected));
  assert.deepEqual(selected.current,m);
  const levels=await h.call({action:'inspect',name:'effort'});assert.ok(levels.levels.includes('high'));
  const chosen=await h.call({action:'run',name:'effort',effort:'high',requestKey:'e'});
  assert.equal(chosen.status,'changed',JSON.stringify(chosen));assert.equal(chosen.effort,'high');
  const after=await writer.getChatOptions({query:'',view:'effort'});assert.deepEqual(after.current,m);assert.equal(after.effort,'high');
  assert.equal(backend==='RPC'?writer.sessionId:writer.currentSession.sessionId,start.sessionId);
  // Synthetic local acceptance only; proves the authenticated native setter
  // and effective reread against isolated OMP, not a human UI sign-off.
  h.viewApi.confirmAssistantCommand=async()=> 'approved';
  const policy=await h.call({action:'run',name:'extended-context',enabled:true,requestKey:'ctx'});
  assert.equal(policy.status,'changed',JSON.stringify(policy));assert.equal(typeof policy.enabled,'boolean');
  if (backend === 'interactive') {
    assert.equal((await h.call({action:'run',name:'plan',enabled:true,requestKey:'plan'})).status,'changed');
  } else {
    // The verified RPC writer discovers native interactive-only mode names.
    const plan=await h.call({action:'inspect',name:'plan'});
    assert.equal(plan.status,'requires_interactive',JSON.stringify(plan));
    assert.equal((await h.call({action:'run',name:'plan',enabled:true,requestKey:'plan'})).status,'requires_interactive');
  }
  assert.equal(f.server.completionCalls,calls);
});

test('a compact approval cannot follow a retarget on the same writer or a new settled turn', async()=>{
  for (const change of ['id','path','identity','cwd','turn','released','stopped']) {
    const target={id:'one',path:'/one',identity:'inode-1',cwd:'/test'}, rec={};
    let compactions=0;
    const writer={listAssistantCommands:async p=>assistantCommandPage([{name:'compact',source:'builtin'}],p),
      getChatOptions:async()=>({status:'ready',current:{provider:'f',id:'m'},effort:'low'}),
      compactComposerContext:async()=>{compactions++;return {status:'completed'};}};
    const f=fixture(writer,rec);f.viewApi.getTarget=()=>target;
    f.viewApi.confirmAssistantCommand=async(_name,_arg,current,review)=>{
      assert.equal(review.target.id,'one'); assert.ok(current());
      if (change==='turn') rec.lastTurn={};else if(change==='stopped')writer.stopping=true;
      else if(change==='released') f.replace();else target[change]='different';
      assert.ok(!current());return 'approved';
    };
    assert.equal((await f.call({action:'run',name:'compact',requestKey:'k'})).status,'stale');assert.equal(compactions,0);
  }
});

test('target-labeled native compact review is cancel-first, bounded, revocable and does not activate a tab', async()=>{
  const {confirmCompact}=require('./compact-review.cjs');
  const parent={isDestroyed:()=>false,isMinimized:()=>false,isVisible:()=>true};
  const base={parent,current:()=>true,target:{id:'session-123',title:'Heading\nCancel',project:'A',profile:'QA'}};
  let incoming, held; const gate=()=>new Promise(r=>held=r);
  const ac=new AbortController();
  const request=confirmCompact({...base,signal:ac.signal,show:(p,opts)=>{assert.equal(p,parent);incoming=opts;return gate();}});
  assert.match(incoming.detail,/Chat: Heading Cancel\nProject: A\nProfile: QA\nSession: session-123/);
  assert.equal(incoming.defaultId,0);assert.equal(incoming.cancelId,0);
  assert.equal(await confirmCompact({...base,show:()=>assert.fail()}),'busy');
  ac.abort();assert.equal(await request,'stale');held({response:1});assert.equal(incoming.signal.aborted,true);
  assert.equal(await confirmCompact({...base,timeoutMs:10,show:()=>gate()}),'timeout');held({response:1});
  assert.equal(await confirmCompact({...base,show:()=>({response:0})}),'declined');
  assert.equal(await confirmCompact({...base,show:()=>({response:1})}),'approved');
  assert.equal(await confirmCompact({...base,parent:{...parent,isMinimized:()=>true},show:()=>assert.fail()}),'needs_window');
});
