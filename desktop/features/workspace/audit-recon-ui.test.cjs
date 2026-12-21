'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {privateDisplay} = require('../../test/helpers/private-display.cjs');
const {fixtureWindow,until,connect} = require('../../test/helpers/electron-window.cjs');

// A private X server, temporary home and empty project; no user sessions or real scanners.
test('actual desktop approves scope, imports historical and attested Aderyn, and marks stale inputs', {
  skip:process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1' || !process.env.OMP_DESKTOP_TEST_CLI, timeout:60000,
}, async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(),'omp-recon-window-'));
  const cwd=path.join(home,'project');
  await fs.mkdir(path.join(cwd,'src'),{recursive:true});
  await fs.writeFile(path.join(cwd,'src','Example.sol'),'contract Example {}');
  const env={HOME:home,PATH:'/usr/bin:/bin',OMP_DESKTOP_UI_TEST:'1',OMP_AUDIT_STORE_DIR:path.join(home,'store'),
    XDG_DATA_HOME:path.join(home,'data'),XDG_CONFIG_HOME:path.join(home,'config'),XDG_CACHE_HOME:path.join(home,'cache')};
  const cli=process.env.OMP_DESKTOP_TEST_CLI;
  if (cli) {
    assert.ok(path.isAbsolute(cli));
    // Only the selected executable is exposed. No real agent/profile/home is inherited.
    const bin=path.join(home,'.local','bin'); await fs.mkdir(bin,{recursive:true});
    await fs.symlink(cli,path.join(bin,'omp')); env.PATH=bin+':'+env.PATH;
  }
  let display, win;
  t.after(async () => {try {await win?.close();} finally {try {await display?.close();} finally {await fs.rm(home,{recursive:true,force:true});}}});
  display=await privateDisplay(home,env);
  win=await fixtureWindow({...env,DBUS_SESSION_BUS_ADDRESS:display.DBUS_SESSION_BUS_ADDRESS},{...display,cwd});
  const {evaluate}=win;
  await until(() => evaluate("typeof window.ompDesktop?.auditInspect === 'function' && typeof window.ompAuditStaticPanel?.render === 'function'"));
  // The standard workspace tab chooser calls the app's real panel.show().
  await evaluate("if(document.getElementById('toggle-workspace')?.getAttribute('aria-expanded')==='false') document.getElementById('toggle-workspace').click()");
  const showAudit = async () => {
    await evaluate("if(document.getElementById('toggle-workspace')?.getAttribute('aria-expanded')==='false') document.getElementById('toggle-workspace').click()");
    await until(() => evaluate(`(()=>{let tab=document.getElementById('tab-audit'); const add=document.getElementById('workspace-new-tab');
      if(!tab && !add.disabled) {add.click(); document.querySelector('[data-workspace-tool=audit]').click();}
      tab=document.getElementById('tab-audit'); if(tab?.getAttribute('aria-selected')==='false')tab.click();
      return document.querySelector('#audit-panel')?.checkVisibility();})()`));
  };
  await showAudit();
  const txt="document.querySelector('#audit-panel').textContent";
  await until(() => evaluate(txt+".includes('Static analysis')"));
  assert.equal(await evaluate("document.querySelector('#audit-panel .audit-static-analysis button').disabled"),true);
  await evaluate("[...document.querySelectorAll('#audit-panel button')].find(x=>x.textContent==='Scope & Fork').click()");
  await evaluate("(()=>{const f=document.querySelector('#audit-panel form'); f.elements.include.value='src/'; f.requestSubmit();})()");
  await until(() => evaluate("document.querySelector('#audit-panel .audit-static-analysis')?.textContent.includes('desktop-human')"));
  const fixture=JSON.stringify({files_summary:{total_source_units:1,total_sloc:1},files_details:{files_details:[{file_path:'src/Example.sol',n_sloc:1}]},
    issue_count:{high:0,low:0},high_issues:{issues:[]},low_issues:{issues:[]},detectors_used:[]});
  await evaluate(`(()=>{const i=document.querySelector('#audit-panel input[type=file]'); const d=new DataTransfer();
      d.items.add(new File([${JSON.stringify(fixture)}],'history.json',{type:'application/json'})); i.files=d.files;
      i.dispatchEvent(new Event('change')); const box = document.querySelector('#audit-panel .audit-static-analysis input[type=checkbox]');
      if(box.checked) throw Error('Unexpected default attestation');
      [...document.querySelectorAll('#audit-panel button')].find(b=>b.textContent==='Import selected Aderyn JSON').click();})()`);
  const state=await until(() => evaluate("(async()=>{const s=await window.ompDesktop.auditInspect();return s.staticAnalysis?.batches?.some(b=>!['running','pending'].includes(b.status)) && s;})()"));
  const batch=state.staticAnalysis.batches.find(b=>b.engines.some(e=>e.engine==='aderyn'));
  assert.ok(batch?.runId); assert.ok(batch.engines[0].toolVersion);
  assert.equal(batch.engines[0].checkedFiles,null);
  assert.deepEqual(state.findings,[]);
  await until(() => evaluate(txt+".includes('coverage unknown')"));
  await evaluate(`(()=>{const i=document.querySelector('#audit-panel input[type=file]'); const d=new DataTransfer();
      d.items.add(new File([${JSON.stringify(fixture)}],'confirmed.json',{type:'application/json'})); i.files=d.files;
      i.dispatchEvent(new Event('change')); const box=document.querySelector('#audit-panel .audit-static-analysis input[type=checkbox]');
      if(box.disabled || box.checked) throw Error('Attestation must be available and unchecked for this file');
      box.click(); [...document.querySelectorAll('#audit-panel button')].find(b=>b.textContent==='Import selected Aderyn JSON').click();})()`);
  const matched = await until(() => evaluate("(async()=>{const s=await window.ompDesktop.auditInspect();return s.staticAnalysis.latest?.status==='success' && s.staticAnalysis.latest;})()"));
  assert.notEqual(matched.runId,batch.runId);
  assert.equal(matched.engines[0].checkedFiles,null);
  assert.deepEqual(matched.observationIds,[]);
  const publish = async () => {
    const {scopeRevision, reconStatus} = await evaluate("window.ompDesktop.auditInspect()");
    return evaluate(`window.ompDesktop.auditReconSave(${JSON.stringify({
      publish:true, expectedScopeRevision:scopeRevision, expectedSourceRevision:reconStatus.sourceRevision,
      components:[{name:'Example',file:'src/Example.sol'}],
      entryPoints:[{contract:'Example',fn:'constructor',file:'src/Example.sol',line:1}],
      invariants:[{category:'spec-claim',description:'Example has no mutable state.'}],
    })})`);
  };
  const hunt = "[...document.querySelectorAll('#audit-panel button')].find(b=>b.textContent==='Vibe Hunt')";
  await showAudit();
  const published=await publish();
  assert.equal(published.status,'ready',published.message);
  await until(() => evaluate(`!${hunt}?.disabled && ${txt}.includes('Recon: ready')`)).catch(async error=>{
    const diagnostic=await evaluate("(async()=>({shown:document.querySelector('#audit-panel').checkVisibility(),tab:document.getElementById('tab-audit')?.getAttribute('aria-selected'),view:document.querySelector('#audit-panel').textContent.slice(0,450),marker:await window.ompDesktop.auditGeneration(),ready:(await window.ompDesktop.auditReconStatus()).reconStatus.state}))()");
    throw new Error(error.message+': '+JSON.stringify(diagnostic));
  });
  // The click preflight can see a source edit before even the next UI poll.
  await fs.appendFile(path.join(cwd,'src','Example.sol'),'\n// revision changed');
  await evaluate(`${hunt}.click()`);
  await until(() => evaluate(`${hunt}.disabled && ${txt}.includes('Recon: stale')`));
  const stale=await evaluate("window.ompDesktop.auditInspect()");
  assert.equal(stale.staticAnalysis.latest,null);
  assert.equal(stale.staticAnalysis.attempt.runId,matched.runId);
  assert.notEqual(stale.reconStatus.sourceRevision,matched.sourceRevision);
  assert.equal((await publish()).status,'ready');
  await until(() => evaluate(`!${hunt}?.disabled && ${txt}.includes('Recon: ready')`));
  // No SQLite write, manual refresh, or click: the input poll invalidates readiness.
  await fs.writeFile(path.join(cwd,'.omp-audit','scope.json'),JSON.stringify({include:['src/'],exclude:['examples/']}));
  await until(() => evaluate(`${hunt}.disabled && ${txt}.includes('Recon: blocked')`));
  const changed=await evaluate("window.ompDesktop.auditInspect()");
  assert.equal(changed.scopeStatus,'proposal');
  const approval=await evaluate(`window.ompDesktop.auditSaveScope(${JSON.stringify({
    cwd, scope:changed.scope, expectedScopeRevision:changed.scopeRevision,
  })})`);
  assert.equal(approval.status,'ready');
  assert.equal((await publish()).status,'ready');
  await evaluate("[...document.querySelectorAll('#audit-panel button')].find(b=>b.textContent==='Launch War Room').click()");
  const server=await until(() => evaluate("(async()=>{const s=await window.ompDesktop.auditServerStatus();return s.running && s;})()"));
  const target=await until(async()=> (await (await fetch('http://127.0.0.1:'+win.debugPort+'/json/list')).json())
    .find(t=>t.url.startsWith('http://127.0.0.1:'+server.port+'/') && t.webSocketDebuggerUrl));
  const room=await connect(target.webSocketDebuggerUrl);
  t.after(()=>room.close());
  const inRoom=async expression=>{
    const {result,exceptionDetails}=await room.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if(exceptionDetails)throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  await until(()=>inRoom("document.querySelector('#recon-readiness')?.textContent==='Recon: ready'"));
  await inRoom("document.querySelector('button[data-view=scope]').click()");
  const fileSel='#static-analysis input[type=file]', boxSel='#static-analysis input[type=checkbox]';
  await until(()=>inRoom(`!document.querySelector('${fileSel}')?.disabled && !!document.querySelector('${fileSel}')`));
  await inRoom(`(()=>{const input=document.querySelector('${fileSel}'); const d=new DataTransfer();
    d.items.add(new File([${JSON.stringify(fixture)}],'keep.json',{type:'application/json'})); input.files=d.files;
    input.dispatchEvent(new Event('change')); document.querySelector('${boxSel}').click(); window.selectedAuditInput=input;})()`);
  const auditBefore=await evaluate("window.ompDesktop.auditInspect()");
  const staticRoute=new URL('/api/static/run',server.url);
  const token=new URL(server.url).searchParams.get('token');
  const unrelated=await fetch(staticRoute,{method:'POST',headers:{'x-audit-token':token,'content-type':'application/json'},
    body:JSON.stringify({engines:['aderyn'],expectedScopeRevision:auditBefore.scopeRevision,
      expectedSourceRevision:auditBefore.reconStatus.sourceRevision})});
  const unrelatedRun=(await unrelated.json()).result;
  assert.equal(unrelatedRun.status,'skipped');
  await until(()=>inRoom(`document.querySelector('#static-analysis').textContent.includes(${JSON.stringify(unrelatedRun.runId)})`));
  assert.equal(await inRoom(`window.selectedAuditInput===document.querySelector('${fileSel}') &&
    window.selectedAuditInput.files[0]?.name==='keep.json' && document.querySelector('${boxSel}').checked`),true);
  await fs.appendFile(path.join(cwd,'src','Example.sol'),'\n// War Room revision changed');
  await until(()=>inRoom("document.querySelector('#recon-readiness')?.textContent==='Recon: stale'"));
  assert.equal(await inRoom("document.querySelector('[data-prompt=vibe-hunt]').disabled"),true);
  assert.equal(await inRoom(`window.selectedAuditInput===document.querySelector('${fileSel}') &&
    window.selectedAuditInput.files[0]?.name==='keep.json' && !document.querySelector('${boxSel}').checked`),true);

});
