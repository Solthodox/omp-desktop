'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');
const {
  syntheticCodexToken,
  startLoopbackDotServer,
  makeFakeCodex,
  mcpPost,
} = require('../../test/helpers/dot-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;

test('background MCP /compact: human consent without revealing target, verified by installed OMP journal', {
  skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 105000,
}, async t=>{
  const fixture=await createResumeFixture(omp), dotServer=await startLoopbackDotServer({dotName:'DotE2E'});
  let display,window,phase='seed two disposable chats';
  t.after(async()=>{
    t.diagnostic(`OMP ${fixture.version}; last phase: ${phase}`);
    try{await window?.close();}finally{try{await display?.close();}finally{await dotServer.close();await fixture.close();}}
  });
  const north=fixture.project('compact-visible'), south=fixture.project('compact-background');
  const agent=path.join(fixture.env.HOME,'.omp','agent');
  fs.mkdirSync(agent,{recursive:true});
  fs.copyFileSync(path.join(fixture.agent,'models.yml'),path.join(agent,'models.yml'));
  fs.appendFileSync(path.join(fixture.agent,'config.yml'),'\nsetupVersion: 3\ncompaction:\n  enabled: false\n  methodOrder: [soft]\n  keepRecentTokens: 128\n');
  fs.copyFileSync(path.join(fixture.agent,'config.yml'),path.join(agent,'config.yml'));
  fs.mkdirSync(path.join(fixture.env.HOME,'.codex'),{recursive:true});
  fs.writeFileSync(path.join(fixture.env.HOME,'.codex','auth.json'), JSON.stringify({auth_mode:'chatgpt',tokens:{
    access_token:syntheticCodexToken(),account_id:'acct-dot-ui-fixture'}}));
  const mcpInfoFile=path.join(fixture.root,'mcp-info.json'),fakeCodex=makeFakeCodex(fixture.root,{mcpInfoFile});
  const visible=await fixture.seedChat(north,{text:'Visible unrelated chat',title:'Visible only'});
  const seed=await fixture.cliWriter(south);
  let file;
  try {
    for(let i=0;i<4;i++) await seed.prompt(`Synthetic context ${i}: `+'Remember the fixture decision. '.repeat(80));
    await seed.command('set_session_name',{name:'Headless target'});
    file=(await seed.command('get_state')).sessionFile;
  } finally{await seed.close();}
  const visibleBytes=fs.readFileSync(visible.file);
  display = await privateDisplay(fixture.root, fixture.env);
  window = await fixtureWindow({
    ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
    OMP_PROFILE: 'qa',
    OMP_DESKTOP_CODEX_DOT_URL: dotServer.url,
    OMP_DESKTOP_CODEX_DOT_API_BASE_URL: dotServer.apiBase,
    OMP_DESKTOP_CODEX_DOT_REGISTRY_URL: dotServer.registryBase,
    OMP_DESKTOP_CODEX_CLI: fakeCodex,
    OMP_DESKTOP_CODEX_SKIP_HOSTNAMECTL: '1',
  }, {
    ...display,
    cwd: north,
    binary: process.env.OMP_DESKTOP_TEST_BINARY,
  });
  const read = source => window.evaluate(source);

  phase = 'waiting for initial writer';
  await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000);

  await read('openSettings("ai-assistant")');
  await until(() => read('!!document.getElementById("settings-codex-dot-enable")'), 10000);
  await until(() => read('document.querySelector("[data-testid=ai-assistant-settings-card]").textContent.includes("Signed in (plus)")'), 15000);
  await read('document.getElementById("settings-codex-dot-enable").click()');
  await until(() => read('document.getElementById("settings-codex-dot-enable").checked === true'), 10000);
  assert.equal(await read('document.getElementById("assistant-remember-checkbox").checked'), false);
  assert.equal(await read('document.getElementById("assistant-grant-btn").disabled'), true);
  assert.equal(dotServer.dotHits(), 0);

  phase = 'connecting disposable executor from Settings';
  await until(() => read('!document.getElementById("codex-dot-pc-start").disabled'), 15000);
  await read('document.getElementById("codex-dot-pc-start").click()');
  await display.button(window.pid, 'Connect this PC to Dot\\?', 'Connect this PC');
  await until(() => fs.existsSync(mcpInfoFile), 15000);
  await until(() => read('!document.getElementById("assistant-grant-btn").disabled'), 15000);

  const mcpInfo = JSON.parse(fs.readFileSync(mcpInfoFile, 'utf8'));
  assert.match(mcpInfo.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.ok(mcpInfo.token.length >= 32);

  // Cancel Allow OMP access once -> stays Off
  await read('document.getElementById("assistant-grant-btn").click()');
  await display.button(window.pid, 'Allow OMP access\\?', 'Cancel');
  await until(() => read('document.getElementById("assistant-access-status").textContent === "Off"'), 10000);

  phase = 'approving separate session grant';
  // Approve Allow OMP access (session mode)
  await read('document.getElementById("assistant-grant-btn").click()');
  await display.button(window.pid, 'Allow OMP access\\?', 'Allow OMP access');
  await until(() => read('document.getElementById("assistant-access-status").textContent.includes("Allowed")'), 10000);

  await read('closeFullSettings()');
  assert.equal(await read('document.getElementById("assistant-nav").hidden'), false);
  assert.equal(await read('document.getElementById("assistant-nav-label").textContent'), 'AI Assistant');
  assert.equal(await read('!document.body.classList.contains("assistant-active")'), true);
  await read('(() => { const p = document.getElementById("prompt-text"); p.focus(); p.value = "HUMAN UNSENT DRAFT 99"; p.dispatchEvent(new Event("input", { bubbles: true })); })()');

  // Use the same authenticated loopback MCP path as a normal client.
  const init = await mcpPost(mcpInfo.url, mcpInfo.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.status, 200);
  const sid = init.headers.get('mcp-session-id');
  assert.ok(sid);

  const callTool = async (id, name, args) => {
    phase = `${name}${args.action ? ` ${args.action}` : ''}`;
    const res = await mcpPost(mcpInfo.url, mcpInfo.token, {
      jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
    }, sid);
    assert.equal(res.status, 200);
    return {
      isError: Boolean(res.json.result.isError),
      data: JSON.parse(res.json.result.content[0].text),
      content: res.json.result.content,
    };
  };

  const projects=await callTool(3,'omp_projects',{});
  const rows=await Promise.all(projects.data.projects.map(p=>callTool(4,'omp_chats',{projectId:p.projectId})));
  const target=rows.flatMap(p=>p.data.chats).find(c=>c.title==='Headless target');
  assert.ok(target);
  const opened=await callTool(5,'omp_open',{chatId:target.chatId,requestKey:'open-background'});
  assert.equal(opened.isError,false,opened.content[0].text);
  const cmd=(seq,args)=>callTool(seq,'omp_commands',{chatId:opened.data.chatId,...args});
  assert.match((await cmd(6,{action:'inspect',name:'compact'})).data.requiresLocal,/stay in the background/);
  const isVisibleDraft=()=>read('document.getElementById("prompt-text").value === "HUMAN UNSENT DRAFT 99" && document.visibilityState === "visible"');
  const titles=()=>fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse).filter(e=>e.type==='title_change');
  const titleCount=titles().length, initialCalls=fixture.server.completionCalls;
  const rename=()=>cmd(25,{action:'run',name:'rename',title:'dot jobs',requestKey:'rename-once'});
  assert.deepEqual((await rename()).data,{status:'changed',title:'dot jobs'});
  assert.deepEqual((await rename()).data,{status:'changed',title:'dot jobs'});
  assert.equal(titles().length,titleCount+1);
  assert.equal(fixture.server.completionCalls,initialCalls);
  const list=await callTool(26,'omp_chats',{projectId:target.projectId});
  assert.ok(list.data.chats.some(c=>c.chatId===opened.data.chatId && c.title==='dot jobs'));
  assert.equal((await cmd(27,{action:'inspect',name:'rename'})).data.title,'dot jobs');
  const renamedId=(await require('../sessions/catalog/omp-metadata.cjs').readChosenJournal(file,fixture.version)).id;
  await until(()=>read(`Array.from(document.querySelectorAll('[data-session-id]')).some(e=>e.dataset.sessionId===${JSON.stringify(renamedId)} && e.querySelector('.session-title')?.textContent==='dot jobs')`));
  assert.ok((await read('window.ompDesktop.assistantSnapshot()')).rows.some(row=>row.chat==='dot jobs'));
  const pinFile=path.join(fixture.agent,'session-pins.json');
  assert.equal((await cmd(28,{action:'inspect',name:'pin'})).data.pinned,false);
  const pin=await cmd(29,{action:'run',name:'pin',requestKey:'pin-once'});
  assert.deepEqual(pin.data,{status:'changed',pinned:true},pin.content[0].text);
  assert.equal(JSON.parse(fs.readFileSync(pinFile,'utf8')).length,1);
  assert.deepEqual((await cmd(30,{action:'run',name:'pin',requestKey:'pin-again'})).data,{status:'changed',pinned:true});
  assert.deepEqual((await cmd(31,{action:'run',name:'unpin',requestKey:'unpin-once'})).data,{status:'changed',pinned:false});
  assert.deepEqual(JSON.parse(fs.readFileSync(pinFile,'utf8')),[]);
  const usage=await cmd(32,{action:'inspect',name:'usage'});
  // In the disposable disconnected profile native OMP may report no usage.
  // A read must never reset a provider or return credential records.
  assert.ok(['ready','unavailable'].includes(usage.data.status),usage.content[0].text);
  t.diagnostic('Native usage fixture status: '+usage.data.status);
  assert.equal(fixture.server.completionCalls,initialCalls);
  assert.ok(await isVisibleDraft());assert.ok(visibleBytes.equals(fs.readFileSync(visible.file)));
  const before=fs.readFileSync(file),calls=fixture.server.completionCalls;
  const req=key=>cmd(7,{action:'run',name:'compact',requestKey:key});
  const cancel=req('cancel-compact');
  await display.button(window.pid,'Dot requests context compaction','Cancel');
  const cancelled=await cancel;
  assert.equal(cancelled.data.status,'declined',cancelled.content[0].text);
  assert.ok(before.equals(fs.readFileSync(file)));assert.equal(fixture.server.completionCalls,calls);
  assert.ok(await isVisibleDraft());
  // Lose the original MCP transport before the local decision. Replaying its
  // receipt must not submit the saved command or resurrect the consent box.
  const ac=new AbortController();
  const lost=fetch(mcpInfo.url,{method:'POST',signal:ac.signal,headers:{
    'Content-Type':'application/json',Authorization:`Bearer ${mcpInfo.token}`,'Mcp-Session-Id':sid,
  },body:JSON.stringify({jsonrpc:'2.0',id:19,method:'tools/call',params:{name:'omp_commands',
    arguments:{chatId:opened.data.chatId,action:'run',name:'compact',requestKey:'compact-lost'}}})});
  await display.button(window.pid,'Dot requests context compaction','Cancel',false);
  ac.abort();await assert.rejects(lost,{name:'AbortError'});
  assert.equal((await req('compact-lost')).data.status,'stale');assert.ok(before.equals(fs.readFileSync(file)));
  assert.equal(fixture.server.completionCalls,calls);
  const accept=req('compact-once');
  await display.button(window.pid,'Dot requests context compaction','Compact this chat');
  const accepted=await accept;
  assert.equal(accepted.data.status,'completed',accepted.content[0].text);
  const entries=()=>fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse).filter(e=>e.type==='compaction');
  assert.equal(entries().length,1);assert.ok(entries()[0].firstKeptEntryId);
  assert.ok(fixture.server.completionCalls>calls);
  const doneCalls=fixture.server.completionCalls;
  assert.equal((await req('compact-once')).data.status,'completed');assert.equal(entries().length,1);
  assert.equal(fixture.server.completionCalls,doneCalls);assert.ok(visibleBytes.equals(fs.readFileSync(visible.file)));
  assert.ok(await isVisibleDraft());
  phase='native controls and exact background interactive handoff';
  assert.equal((await cmd(40,{action:'inspect',name:'tools'})).data.status,'ready');
  assert.equal((await cmd(41,{action:'inspect',name:'todo'})).data.status,'ready');
  assert.equal((await cmd(42,{action:'inspect',name:'jobs'})).data.status,'ready');
  const skillful=await cmd(43,{action:'inspect',name:'skillful'});
  assert.equal(skillful.data.status,'ready',skillful.content[0].text);
  const changeSkill=await cmd(44,{action:'run',name:'skillful',enabled:!skillful.data.enabled,requestKey:'skillful'});
  assert.equal(changeSkill.data.status,'changed',changeSkill.content[0].text);
  const base=(await require('../sessions/catalog/omp-metadata.cjs').readChosenJournal(file,fixture.version));
  const plan=await cmd(45,{action:'inspect',name:'plan'});
  assert.equal(plan.data.status,'requires_interactive',plan.content[0].text);
  const mode=(seq,name,operation,extra={})=>cmd(seq,{action:'run',name,operation,requestKey:'mode-'+seq,...extra});
  const entered=await mode(46,'plan','enter');
  assert.equal(entered.data.status,'changed',entered.content[0].text);
  assert.equal(entered.data.mode,'plan');
  const left=await mode(47,'plan','exit');
  assert.equal(left.data.status,'changed',left.content[0].text);
  const goal=await mode(48,'goal','enter',{objective:'Synthetic bounded fixture',tokenBudget:100});
  assert.equal(goal.data.status,'changed',goal.content[0].text);
  assert.equal(goal.data.goal.tokenBudget,100);
  const blocked=await callTool(49,'omp_send',{chatId:opened.data.chatId,text:'Do a fixture task',requestKey:'untracked-goal'});
  assert.equal(blocked.data.status,'local_only',blocked.content[0].text);
  assert.equal((await mode(50,'goal','pause')).data.modes.goal,'paused');
  assert.equal((await mode(51,'goal','resume')).data.modes.goal,'active');
  assert.equal((await mode(52,'goal','drop')).data.modes.goal,'inactive');
  const vibe=await mode(53,'vibe','enter');
  assert.equal(vibe.data.status,'changed',vibe.content[0].text);
  assert.equal(vibe.data.mode,'vibe');
  assert.equal((await mode(54,'vibe','exit')).data.status,'local_only');
  const after=(await require('../sessions/catalog/omp-metadata.cjs').readChosenJournal(file,fixture.version));
  assert.deepEqual([after.id,after.identity],[base.id,base.identity]);
  assert.equal(fixture.server.completionCalls,doneCalls);
  assert.ok(await isVisibleDraft());assert.ok(visibleBytes.equals(fs.readFileSync(visible.file)));
  phase='confirmed same-journal native modes and unchanged foreground';
});
