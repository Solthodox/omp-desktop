'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const {controlChoice,runNativeControl}=require('./assistant-native-control.cjs');
function fixture() {
  const scope={cwd:'/fixture',sessionId:'id',sessionFile:'/fixture/id'};
  const manager={getCwd:()=>scope.cwd,getSessionId:()=>scope.sessionId,getSessionFile:()=>scope.sessionFile};
  let fast=false,ultra=false,slow=false,kind='session',calls=0;
  const session={sessionManager:manager,sessionId:scope.sessionId,sessionFile:scope.sessionFile,model:{provider:'p',id:'m'},
    queuedMessageCount:0,isFastModeEnabled:()=>fast,isUltrafastModeEnabled:()=>ultra,isFastModeActive:()=>fast,
    setFastMode(flag){calls++;fast=flag;ultra=false;return true;},setUltrafastMode(flag){calls++;fast=flag;ultra=flag;return true;},
    isSlowModeSupported:()=>true,isSlowModeEnabled:()=>slow,getSlowModeScope:()=>kind,setSlowMode(flag){calls++;slow=flag;return true;}};
  const ctx={agent:{kind:'main'},cwd:scope.cwd,sessionManager:manager,isIdle:()=>true};
  const run=(name,action,choice,expect={provider:'p',id:'m',scope:kind})=>runNativeControl({ctx,session,scope,request:{name,action,choice,expect,deadline:Date.now()+1000}});
  return {run,session,ctx,get calls(){return calls;},setGlobal(){kind='global';}};
}
test('native tier methods keep exact model and scope, and do not infer availability from an offered name',async()=>{
  const f=fixture();
  assert.equal((await f.run('fast','inspect')).enabled,false);
  assert.equal((await f.run('fast','run',{enabled:true})).enabled,true);
  assert.equal((await f.run('ultrafast','run',{enabled:true})).enabled,true);
  assert.equal((await f.run('fast','inspect')).enabled,false);
  assert.equal((await f.run('fast','run',{enabled:false})).enabled,false);
  assert.equal((await f.run('ultrafast','inspect')).enabled,false);
  f.setGlobal();
  assert.equal((await f.run('slow','run',{enabled:true},{provider:'p',id:'m',scope:'session'})).status,'stale');
  assert.equal((await f.run('slow','run',{enabled:true})).scope,'global');
  f.session.model.id='replaced';
  assert.equal((await f.run('fast','run',{enabled:true},{provider:'p',id:'m',scope:'session'})).status,'stale');
  f.ctx.getPendingPlanReview=()=>({});
  assert.equal((await f.run('slow','run',{enabled:false},{provider:'p',id:'replaced',scope:'global'})).status,'stale');
  assert.equal(f.calls,4);
});
test('sampling choice is typed and finite; unavailable parameter or extra mutator args never apply',async()=>{
  assert.equal(controlChoice('sampling',{parameter:'top_k',value:1.5}),null);
  assert.equal(controlChoice('sampling',{parameter:'top_p',value:1.2}),null);
  assert.equal(controlChoice('sampling',{parameter:'temperature',value:Infinity}),null);
  assert.equal(controlChoice('sampling',{parameter:'top_p',reset:true,value:.5}),null);
  assert.deepEqual(controlChoice('sampling',{parameter:'top_p',reset:true}),{parameter:'top_p',reset:true});
  const f=fixture();
  assert.equal((await f.run('fast','run',{enabled:true,profile:'evil'})).status,'refused');
  assert.equal(f.calls,0);
});
