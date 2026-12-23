'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {EventEmitter,once}=require('node:events'),{spawn}=require('node:child_process');
const {createChatWindows}=require('./chat-windows.cjs');
const {stopRpcProcess}=require('../chat/rpc-process-stop.cjs');
const {createPtyTransport}=require('../chat/interactive/pty-transport.cjs');
const {until,fixtureWindow}=require('../../test/helpers/electron-window.cjs');
const {privateDisplay}=require('../../test/helpers/private-display.cjs');
const {createResumeFixture}=require('../../test/helpers/resume-fixture.cjs');
test('leaving a profile drains every matching view concurrently, cancels background waiters, and preserves other profiles',async()=>{
  const mgr=createChatWindows();
  const children=[];
  const window={isDestroyed:()=>false,show(){},focus(){},contentView:{
    children,
    getBounds:()=>({width:10,height:10}),
    addChildView(view){ if(!children.includes(view)) children.push(view); },
    removeChildView(view){ const i=children.indexOf(view); if(i>=0) children.splice(i,1); },
  }};
  const releases=[],barriers=[];
  function add(name,key){
    const contents=Object.assign(new EventEmitter(),{isDestroyed(){return !!this.dead;},send(){},close(){this.dead=true;this.emit('destroyed');},focus(){}});
    const view={webContents:contents,setBounds(){},setVisible(){}};
    mgr.register(view,t=>t.id===name,()=>{},window,null,null,null,{key:()=>key,release:()=>new Promise(resolve=>{releases.push(name);barriers.push(resolve);})});
    contents.emit('did-finish-load');return view;
  }
  const a=add('a','security');await new Promise(setImmediate);
  const b=add('b','security'),c=add('c','default');
  const hidden=mgr.waitForActive(b);const rejects=assert.rejects(hidden,/closing/);
  const result=mgr.leaveProfile(a);
  assert.deepEqual(releases,['a','b']);assert.equal(mgr.route(a,{id:'c'},true,()=>assert.fail()).status,'unavailable');
  for(const resolve of barriers)resolve();await rejects;
  assert.deepEqual(await result,{status:'released'});assert.equal(b.webContents.isDestroyed(),true);
  assert.equal(a.webContents.isDestroyed(),false);assert.equal(c.webContents.isDestroyed(),false);
  assert.equal((await mgr.route(a,{id:'c'},true,()=>assert.fail())).status,'activated');assert.equal(mgr.active,c);
  assert.deepEqual(children,[c]);
  await mgr.closeAll();
});
const linux=process.platform==='linux';
function live(pid){
  try {const s=fs.readFileSync('/proc/'+pid+'/stat','utf8');return s.slice(s.lastIndexOf(') ')+2)[0]!=='Z';}catch{return false;}
}
for(const kind of ['rpc','pty'])test(kind+' teardown stops a stubborn same-session MCP-style child without touching an unrelated process',{skip:!linux,timeout:10000},async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'omp-profile-release-'));
 const file=path.join(root,'job'), env={HOME:root,PATH:'/usr/bin:/bin'};
 const control=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{env,stdio:'ignore'});let job;
 t.after(()=>{control.kill('SIGKILL');if(job && live(job))try{process.kill(job,'SIGKILL');}catch{}fs.rmSync(root,{recursive:true,force:true});});
 const childCode='process.on("SIGTERM",()=>{});require("node:fs").writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)';
 const script='require("node:child_process").spawn(process.execPath,["-e",'+JSON.stringify(childCode)+',process.argv[1]],{stdio:"inherit"});setInterval(()=>{},1000)';
 let close;
 if(kind==='rpc'){
   const child=spawn(process.execPath,['-e',script,file],{cwd:root,env,detached:true,stdio:['pipe','pipe','pipe']});
   close=()=>stopRpcProcess(child,{group:true,graceMs:70,forceMs:350,endMs:1500});
 }else{
   const owner=await createPtyTransport({executable:process.execPath,cwd:root,env,args:['-e',script,file]});close=()=>owner.close();
 }
 await until(()=>fs.existsSync(file));job=+fs.readFileSync(file,'utf8');assert.ok(live(job));await close();
 await until(()=>!live(job));assert.ok(live(control.pid));
});
const cli=process.env.OMP_DESKTOP_TEST_CLI;
test('Electron switches from a running Security chat to default without waiting for the turn',{skip:!linux||!cli||process.env.OMP_DESKTOP_UI_TEST!=='1',timeout:85000},async t=>{
 const f=await createResumeFixture(cli),cwd=f.project('profile switch');
 let display,win;
 t.after(async()=>{try{await win?.close();}finally{try{await display?.close();}finally{await f.close();}}});
 const bin=path.join(f.env.HOME,'.local/bin');fs.mkdirSync(bin,{recursive:true});fs.symlinkSync(cli,path.join(bin,'omp'));
 for(const sub of ['.omp/agent','.omp/profiles/security/agent']){
   const dst=path.join(f.env.HOME,sub);fs.mkdirSync(dst,{recursive:true});
   for(const file of ['config.yml','models.yml'])fs.copyFileSync(path.join(f.agent,file),path.join(dst,file));
   fs.appendFileSync(path.join(dst,'config.yml'),'setupVersion: 3\n');
 }
 fs.appendFileSync(path.join(f.agent,'config.yml'),'setupVersion: 3\n');
 display=await privateDisplay(f.root,f.env);
 win=await fixtureWindow({...f.env,PATH:bin+':'+f.env.PATH,OMP_PROFILE:'qa',DBUS_SESSION_BUS_ADDRESS:display.DBUS_SESSION_BUS_ADDRESS},{...display,cwd});
 const {evaluate}=win;
 const wait=(predicate)=>until(()=>evaluate(predicate),18000).catch(async e=>{throw new Error(e.message+': '+predicate+'; '+await evaluate("JSON.stringify({profile:currentProfile(),connected,busy,turnBusy,admitting,cliReady,info:connectionStatus.textContent,setup:firstRunStatus.textContent,selection:selectionProblem})"));});
 await wait("connected && !busy && !document.querySelector('#prompt-text').disabled");
 await evaluate("switchToProfile('named','security')");
 await wait("currentProfile().name==='security' && connected && !busy && !document.querySelector('#prompt-text').disabled");
 await evaluate("promptText.value='slow reply';promptText.dispatchEvent(new Event('input',{bubbles:true}));sendPrompt.click()");
 await wait("connected && turnBusy && !admitting && !promptText.value");
 // Exercise actual switch controls rather than a standalone IPC fake.
 await evaluate("switchToProfile('default')");
 await wait("profileMode.value==='default' && !busy");
 assert.equal(await evaluate("currentProfile().mode"),'default');
});

