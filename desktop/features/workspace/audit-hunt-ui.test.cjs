'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {privateDisplay} = require('../../test/helpers/private-display.cjs');
const {fixtureWindow,until} = require('../../test/helpers/electron-window.cjs');

test('desktop audit panel starts, renders, cancels a Stage 2 hunt and routes Vibe submission through the renderer boundary', {
  skip:process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1' || !process.env.OMP_DESKTOP_TEST_CLI, timeout:70000,
}, async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(),'omp-hunt-window-'));
  const cwd = path.join(home,'project');
  await fs.mkdir(path.join(cwd,'src'),{recursive:true});
  await fs.writeFile(path.join(cwd,'src','Example.sol'),[
    'pragma solidity ^0.8.20;',
    'contract Example {',
    '  function read() external view returns (uint256) { return 1; }',
    '  function sweep(address to) external { payable(to).transfer(address(this).balance); }',
    '}',
    '',
  ].join('\n'));
  const env = {HOME:home, PATH:'/usr/bin:/bin', OMP_DESKTOP_UI_TEST:'1',
    OMP_AUDIT_STORE_DIR:path.join(home,'store'), XDG_DATA_HOME:path.join(home,'data'),
    XDG_CONFIG_HOME:path.join(home,'config'), XDG_CACHE_HOME:path.join(home,'cache')};
  const cli = process.env.OMP_DESKTOP_TEST_CLI;
  if (cli) {
    assert.ok(path.isAbsolute(cli));
    const bin = path.join(home,'.local','bin');
    await fs.mkdir(bin,{recursive:true});
    await fs.symlink(cli,path.join(bin,'omp'));
    env.PATH = bin + ':' + env.PATH;
  }
  let display, win;
  t.after(async () => {
    try { await win?.evaluate("window.ompDesktop?.auditStopServer?.()").catch(() => {}); }
    finally { try { await win?.close(); } finally { try { await display?.close(); } finally { await fs.rm(home,{recursive:true,force:true}); } } }
  });
  display = await privateDisplay(home,env);
  win = await fixtureWindow({...env, DBUS_SESSION_BUS_ADDRESS:display.DBUS_SESSION_BUS_ADDRESS},{...display,cwd});
  const {evaluate} = win;
  await until(() => evaluate("typeof window.ompDesktop?.auditHuntStart === 'function' && typeof window.ompAuditStaticPanel?.render === 'function'"));
  const showAudit = async () => {
    await evaluate("if(document.getElementById('toggle-workspace')?.getAttribute('aria-expanded')==='false') document.getElementById('toggle-workspace').click()");
    await until(() => evaluate(`(()=>{let tab=document.getElementById('tab-audit'); const add=document.getElementById('workspace-new-tab');
      if(!tab && !add.disabled) {add.click(); document.querySelector('[data-workspace-tool=audit]').click();}
      tab=document.getElementById('tab-audit'); if(tab?.getAttribute('aria-selected')==='false')tab.click();
      return document.querySelector('#audit-panel')?.checkVisibility();})()`));
  };
  await showAudit();
  await evaluate("profileMode.value='named'; profileName.value='security';");
  // Approve scope and publish Recon through the actual Desktop IPC adapters.
  const scopeSave = await evaluate(`window.ompDesktop.auditSaveScope(${JSON.stringify({
    cwd, scope:{include:['src/'],exclude:[]},
  })})`);
  assert.equal(scopeSave.status,'ready');
  const inspected = await evaluate("window.ompDesktop.auditInspect()");
  const published = await evaluate(`window.ompDesktop.auditReconSave(${JSON.stringify({
    publish:true, expectedScopeRevision:inspected.scopeRevision, expectedSourceRevision:inspected.reconStatus.sourceRevision,
    components:[{id:'CMP-1',name:'Example',file:'src/Example.sol',assetFlows:['ETH']}],
    entryPoints:[
      {id:'EP-1',contract:'Example',fn:'read',file:'src/Example.sol',line:3},
      {id:'EP-2',contract:'Example',fn:'sweep',file:'src/Example.sol',line:4},
    ],
    invariants:[{id:'INV-1',category:'enforced-guard',description:'Only owner sweeps'}],
    unknowns:[{id:'UNK-1',question:'Is sweep permissionless?',area:'access-control'}],
  })})`);
  assert.equal(published.status,'ready',published.message);
  await showAudit();
  const txt = "document.querySelector('#audit-panel').textContent";
  const huntBtn = "[...document.querySelectorAll('#audit-panel button')].find(b=>b.textContent==='Vibe Hunt')";
  await until(() => evaluate(`!${huntBtn}?.disabled && ${txt}.includes('Recon: ready')`)).catch(async error => {
    const diagnostic = await evaluate("(async()=>{const s=await window.ompDesktop.auditInspect();return JSON.stringify({shown:document.querySelector('#audit-panel')?.checkVisibility(),tab:document.getElementById('tab-audit')?.getAttribute('aria-selected'),text:document.querySelector('#audit-panel')?.textContent.slice(0,400),profile:currentProfile(),scopeStatus:s.scopeStatus,recon:s.reconStatus?.state,btn:[...document.querySelectorAll('#audit-panel button')].find(b=>b.textContent==='Vibe Hunt')?.disabled});})()");
    throw new Error(error.message + ': ' + diagnostic);
  });

  // Clicking Vibe Hunt creates the coordinator hunt, then the renderer refuses to submit because no chat is connected.
  await evaluate(`${huntBtn}.click()`);
  const pending = await until(() => evaluate("(async()=>{const s=await window.ompDesktop.auditHuntStatus();return s.result?.state==='pending' && s.result;})()"));
  assert.match(pending.runId,/^H-[a-f0-9]{8}$/);
  assert.ok(pending.lanes.length === 9);
  await until(() => evaluate(`${txt}.includes(${JSON.stringify(pending.runId)}) && ${txt}.includes('pending') && document.querySelectorAll('#audit-panel .audit-hunt-lane').length===9`));
  await until(() => evaluate("turnStatus.textContent.includes('Wait for the active security chat to settle')"));
  const reused = await evaluate("window.ompDesktop.auditHuntStart()");
  assert.equal(reused.status,'ready');
  assert.equal(reused.result.reused,true);
  assert.equal(reused.result.huntStatus,'pending');
  const stillPending = await evaluate("window.ompDesktop.auditHuntStatus()");
  assert.equal(stillPending.result.state,'pending');

  // Busy/non-connected start left the pending hunt retryable; now mock only the renderer chat boundary.
  await evaluate(`(()=>{
    window.__huntCalls = [];
    connected = true; owner = 'test-owner'; turnBusy = false; compaction = null; dialogWaiting = false;
    busy = false; admitting = false; aborting = false; changingOptions = false; identityBlocked = false;
    selectionProblem = null; activeMode = 'tools';
    followUps.hasRows = () => false;
    document.getElementById('plan-review-card').hidden = true;
    promptText.value = 'keep this draft';
    promptText.dispatchEvent(new Event('input',{bubbles:true}));
    changeInteractiveMode = async mode => { window.__huntCalls.push(['mode', mode]); activeMode = mode; };
    submitSnapshot = async (current, snapshot, opts) => { window.__huntCalls.push(['submit', current, snapshot, opts]); };
  })()`);
  const submitted = await evaluate("startAuditVibeHunt({kind:'vibe-hunt', prompt:'Exact director prompt', huntStatus:'pending'})");
  assert.equal(submitted.status,'submitted');
  const calls = await evaluate("window.__huntCalls");
  assert.deepEqual(calls, [
    ['mode','vibe'],
    ['submit','test-owner',{text:'Exact director prompt',images:[],files:[]},{}],
  ]);
  assert.equal(await evaluate("promptText.value"),'keep this draft');

  // Reused awaiting gap-closure hunts may submit one continuation prompt with the same security chat.
  await evaluate("activeMode='tools'; window.__huntCalls=[]");
  const continued = await evaluate("startAuditVibeHunt({kind:'vibe-hunt', prompt:'Continue gap-closure prompt', huntStatus:'awaiting_gap_closure', reused:true, runId:'H-continuation'})");
  assert.equal(continued.status,'submitted');
  assert.deepEqual(await evaluate("window.__huntCalls"), [
    ['mode','vibe'],
    ['submit','test-owner',{text:'Continue gap-closure prompt',images:[],files:[]},{}],
  ]);
  assert.equal(await evaluate("promptText.value"),'keep this draft');

  // Busy chat returns an explicit error and performs no mode change or submission.
  await evaluate("activeMode='tools'; turnBusy=true; window.__huntCalls=[]");
  const busyResult = await evaluate("startAuditVibeHunt({kind:'vibe-hunt', prompt:'Must not send', huntStatus:'pending'})");
  assert.equal(busyResult.status,'error');
  assert.match(await evaluate("turnStatus.textContent"), /Wait for the active security chat to settle/);
  assert.deepEqual(await evaluate("window.__huntCalls"), []);
  await evaluate("turnBusy=false");

  // Advance the real coordinator hunt to in_progress; a reused active hunt must not submit another director prompt.
  process.env.OMP_AUDIT_STORE_DIR = env.OMP_AUDIT_STORE_DIR;
  const { beginHuntLane } = require('../audit/audit-hunt.cjs');
  await beginHuntLane(cwd,{runId:pending.runId,laneId:'access-control',workerId:'ui-worker'});
  const activeNow = await until(() => evaluate("(async()=>{const s=await window.ompDesktop.auditHuntStatus();return s.result?.state==='in_progress' && s.result;})()"));
  assert.equal(activeNow.runId,pending.runId);
  await evaluate("activeMode='tools'; window.__huntCalls=[]");
  const blockedReuse = await evaluate(`startAuditVibeHunt({kind:'vibe-hunt', prompt:'Second director prompt', huntStatus:'in_progress', reused:true, runId:${JSON.stringify(pending.runId)}})`);
  assert.equal(blockedReuse.status,'error');
  assert.match(await evaluate("turnStatus.textContent"), /already in_progress/);
  assert.deepEqual(await evaluate("window.__huntCalls"), []);
  await evaluate("window.__huntCalls=[]");
  await evaluate(`${huntBtn}.click()`);
  await until(() => evaluate(`document.querySelector('#audit-status-bar')?.textContent.includes('is already in_progress')`)).catch(async error => {
    const diagnostic = await evaluate("(async()=>{const h=await window.ompDesktop.auditHuntStatus();const p=await window.ompDesktop.auditReconStatus();return JSON.stringify({bar:document.querySelector('#audit-status-bar')?.textContent,profile:currentProfile(),hunt:h.result?.state,recon:p.reconStatus?.state,shown:document.querySelector('#audit-panel')?.checkVisibility(),btn:[...document.querySelectorAll('#audit-panel button')].find(b=>b.textContent==='Vibe Hunt')?.disabled});})()");
    throw new Error(error.message + ': ' + diagnostic);
  });
  assert.deepEqual(await evaluate("window.__huntCalls"), []);

  // Cancel from the audit panel refreshes status.
  await evaluate("[...document.querySelectorAll('#audit-panel button')].find(b=>b.textContent==='Cancel hunt').click()");
  await until(() => evaluate(`${txt}.includes('cancelled')`));
  const cancelled = await evaluate("window.ompDesktop.auditHuntStatus()");
  assert.equal(cancelled.result.state,'cancelled');

  // War Room prompt dispatch for vibe-hunt follows the same renderer start path.
  const server = await evaluate("window.ompDesktop.auditStartServer({mode:'named',name:'security'})");
  assert.equal(server.status,'ready',server.message);
  try {
    await evaluate("activeMode='vibe'; window.__huntCalls=[]");
    const token = new URL(server.url).searchParams.get('token');
    const res = await fetch(new URL('/api/prompt',server.url), {
      method:'POST', headers:{'x-audit-token':token,'content-type':'application/json'},
      body:JSON.stringify({kind:'vibe-hunt', prompt:'ignored caller prose'}),
    });
    assert.equal(res.status,200);
    const payload = await res.json();
    assert.equal(payload.ok,true);
    await until(() => evaluate("window.__huntCalls.some(c=>c[0]==='submit')"));
    const warCalls = await evaluate("window.__huntCalls");
    const submitCall = warCalls.find(call => call[0] === 'submit');
    assert.match(submitCall[2].text, new RegExp(`Hunt run: ${payload.huntRunId}`));
    assert.doesNotMatch(submitCall[2].text, /ignored caller prose/);
    assert.ok(submitCall[2].text.includes('gap-closure'));
  } finally {
    await evaluate("window.ompDesktop.auditStopServer()");
  }
});
