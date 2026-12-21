'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {RpcConnection}=require('../chat/rpc-connection.cjs');
const gone={provider:'fixture',id:'gone'}, alternate={provider:'fixture',id:'available'};
function setup(){
 const c=new RpcConnection('/unused/omp',{}, {version:'19.6.1'}), calls=[];
 const state={sessionId:'our-chat',sessionFile:'/test/synthetic.jsonl',model:gone,
   thinkingLevel:'future-effort',configuredThinkingLevel:'unsupported-effort',isSettled:true};
 Object.assign(c,{validated:true,mode:'text',sessionId:state.sessionId,sessionFile:state.sessionFile,model:gone});
 c.child={stdin:{write(line){
  const r=JSON.parse(line);calls.push(r);
  let data,success=true;
  switch(r.type){
  case 'get_available_thinking_levels': success=false; break;
  case 'get_model_picker': data={total:1,rows:[alternate]};break;
  case 'get_state':data={...state};break;
  case 'set_model':state.model=alternate;data=alternate;break;
  default: throw Error('unexpected: '+r.type);
  }
  queueMicrotask(()=>c.frame({type:'response',id:r.id,command:r.type,success,data}));
 }}};
 return {c,calls,state};
}
test('live missing model remains labeled; alternatives do not wait for effort and only explicit selection changes it',async()=>{
 const {c,calls}=setup();
 const result=await c.getChatOptions({query:'',view:'model'});
 assert.deepEqual(result.current,gone);assert.equal(result.effort,null);
 assert.deepEqual(result.models.map(({provider,id})=>({provider,id})),[alternate]);
 assert.deepEqual(calls.map(x=>x.type),['get_model_picker','get_state']);
 const effort=await c.getChatOptions({query:'',view:'effort'});
 assert.deepEqual(effort.current,gone);assert.equal(effort.effortUnavailable,true);assert.deepEqual(effort.levels,[]);
 await assert.rejects(c.setChatOption({effort:'high'}));
 assert.equal(c.checking,false);assert.equal(calls.filter(x=>x.type==='set_thinking_level').length,0);
 const applied=await c.setChatOption(alternate);
 assert.deepEqual(applied.current,alternate);assert.equal(applied.effortUnavailable,true);
 assert.equal(c.checking,false);assert.equal(c.failure,undefined);
 assert.equal(calls.filter(x=>x.type==='set_model').length,1);
 assert.equal(calls.filter(x=>x.type==='prompt').length,0);
});
test('model remains unchanged when requested model is absent from fresh offers',async()=>{
 const {c,calls}=setup();
 await assert.rejects(c.setChatOption({provider:'fixture',id:'not-offered'}),/not offered/);
 assert.deepEqual(c.model,gone);assert.equal(c.checking,false);
 assert.equal(calls.filter(x=>x.type==='set_model'||x.type==='prompt').length,0);
});


const {modelRetries}=require('./model-retry.cjs');
test('one-shot startup recovery is exact-choice and bound to the original journal, project, profile and mode',()=>{
 const s={cwd:'/fixture',profile:{mode:'named',name:'qa'},mode:'text'}, r={id:'test',path:'/fixture/x',identity:'device/inode'};
 const ledger=modelRetries(), from='fixture/gone', model='fixture/available';
 function choose(s2,r2,value=model) { return ()=>ledger.consume(s2,r2,{...ledger.issue(s,r,from),model:value}); }
 for(const f of [choose({...s,mode:'tools'},r),choose(s,{...r,identity:'new'}),choose({...s,cwd:'/other'},r),
  choose(s,r,'--test'),choose(s,r,'fixture/../x'),choose(s,r,from)]) assert.throws(f);
 const claim={...ledger.issue(s,r,from),model};
 assert.deepEqual(ledger.consume(s,r,claim),{model:alternate,from});
 assert.throws(()=>ledger.consume(s,r,claim));
});

const omp=process.env.OMP_DESKTOP_TEST_CLI;
test('Electron explicitly replaces an unresumable saved model, pins its journal, and never sends the draft or changes the default',{
 skip:process.platform!=='linux'||!omp||process.env.OMP_DESKTOP_UI_TEST!=='1',timeout:120000,
},async t=>{
 const fs=require('node:fs'),path=require('node:path');
 const {createResumeFixture}=require('../../test/helpers/resume-fixture.cjs');
 const {privateDisplay}=require('../../test/helpers/private-display.cjs');
 const {fixtureWindow,until}=require('../../test/helpers/electron-window.cjs');
 const f=await createResumeFixture(omp,{reasoningModel:'test-reasoning'});
 let w,d; t.after(async()=>{try{await w?.close();}finally{try{await d?.close();}finally{await f.close();}}});
 const launch=f.project('launch'),cwd=f.project('missing'), saved=await f.seedChat(cwd,{text:'seed north workspace',expectedReply:'NORTH-SAVED-REPLY'});
 const bad='removed-testing';
 const content=fs.readFileSync(saved.file,'utf8').trimEnd().split('\n').map(line=>{
   const row=JSON.parse(line);
   if(row.type==='model_change') row.model='localfixture/'+bad;
   if(row.message?.role==='assistant') row.message.model=bad;
   return JSON.stringify(row);
 }).join('\n')+'\n';
 fs.writeFileSync(saved.file,content);
 fs.appendFileSync(path.join(f.agent,'config.yml'),'setupVersion: 3\n');
 d=await privateDisplay(f.root,f.env);
 w=await fixtureWindow({...f.env,PATH:path.dirname(omp)+':'+f.env.PATH,OMP_PROFILE:'qa',
   DBUS_SESSION_BUS_ADDRESS:d.DBUS_SESSION_BUS_ADDRESS},{...d,cwd:launch});
 const read=w.evaluate,q=JSON.stringify;
 const wait=async e=>{try{await until(()=>read(e),20000);}catch(error){throw Error(e+'; '+await read('[connectionStatus.textContent,turnStatus.textContent,connected,busy,writerModel].join(" | ")'),{cause:error});}};
 await wait('typeof sessionLoadStatus==="object" && cliReady && connected && !busy && !catalogBusy');
 await read("if (!document.querySelector('#toggle-sessions').matches('[aria-expanded=true]')) document.querySelector('#toggle-sessions').click()");
 const group='document.querySelector('+q('#sessions button[data-session-group='+q(cwd)+']')+')', row='document.querySelector('+q('#sessions button[data-session-id='+q(saved.id)+']')+')';
 await wait('!!'+group+' && !catalogBusy'); await read('if('+group+'.ariaExpanded==="false") '+group+'.click()');
 await read(row+'.click()'); await wait("!busy && !connected && document.querySelector('#turns').textContent.includes('NORTH-SAVED-REPLY')");
 await read("promptText.value='my unsent draft'; promptText.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#model-options-trigger').click()");
 await wait('!busy && !!document.querySelector("#choose-replacement-model")');
 const trigger='document.querySelector("#choose-replacement-model")', dlg='document.querySelector("dialog[aria-label=\'Choose a replacement model\']")';
 assert.match(await read(trigger+'.textContent'),/localfixture\/removed-testing/);
 await read(trigger+'.click()'); await wait(dlg+'?.open');
 await read(dlg+'.querySelector("button").click()'); await wait('!'+dlg);
 assert.equal(await read('promptText.value'),'my unsent draft');
 assert.equal(fs.readFileSync(saved.file,'utf8'),content,'cancel must not change the journal');
 await read(trigger+'.click()'); await wait(dlg+'?.open');
 await read('const e='+dlg+'.querySelector("input");e.value="localfixture/test-reasoning";e.dispatchEvent(new Event("input"));'+dlg+'.querySelector("button:last-child").click()');
 await wait('connected && writerModel==="localfixture/test-reasoning" && !busy');
 assert.equal(await read('promptText.value'),'my unsent draft');assert.equal(f.server.completionCalls,1);
 await w.close(); w=undefined;
 const check=await f.cliWriter(cwd,saved.file); const state=await check.command('get_state');
 assert.equal(state.sessionId,saved.id); assert.equal(state.model.id,'test-reasoning');
 await check.close(); const other=await f.cliWriter(launch);assert.equal((await other.command('get_state')).model.id,'test-local');
});
