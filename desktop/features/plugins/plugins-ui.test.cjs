'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const { createResumeFixture }=require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay }=require('../../test/helpers/private-display.cjs');
const { fixtureWindow,until }=require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment }=require('../../test/helpers/pinned-cli.cjs');
const { detachedPluginOperation }=require('./plugins-host.cjs');
const omp=process.env.OMP_DESKTOP_TEST_CLI;

test('Plugins sidebar: native cached catalog, search, safe metadata, cancel, preserve chat draft',{
  skip:!omp||process.env.OMP_DESKTOP_UI_TEST!=='1'||process.platform!=='linux',timeout:90000
},async t=>{
  const fixture=await createResumeFixture(omp);
  let display,win;
  t.after(async()=>{try{await win?.close();}finally{try{await display?.close();}finally{await fixture.close();}}});
  const home=fixture.env.HOME, agentDir=path.join(home,'.omp','agent'), cwd=fixture.project('plugins-ui');
  fs.mkdirSync(agentDir,{recursive:true});
  fs.copyFileSync(path.join(fixture.agent,'models.yml'),path.join(agentDir,'models.yml'));
  fs.writeFileSync(path.join(agentDir,'config.yml'),fs.readFileSync(path.join(fixture.agent,'config.yml'),'utf8')+'\nsetupVersion: 3\nstartup:\n  setupWizard: false\n');
  const catalog=path.join(fixture.root,'local catalog');
  fs.mkdirSync(path.join(catalog,'.omp-plugin'),{recursive:true});
  fs.mkdirSync(path.join(catalog,'demo'),{recursive:true});
  fs.writeFileSync(path.join(catalog,'.omp-plugin','marketplace.json'),JSON.stringify({
    name:'ui-fixture',owner:{name:'Fixture'},plugins:[{name:'demo-plugin',description:'<img src=x onerror=alert(1)> Example description',source:'./demo',version:'1.0.0',author:{name:'Fixture Publisher',email:'private@example.invalid'},category:'development',tags:['testing'],license:'MIT',homepage:'https://example.invalid/demo',icon:'https://example.invalid/remote.svg'},...['design-kit','review-helper','media-tool'].map(name=>({name,description:'Fixture plugin for '+name,source:'./demo',category:'utilities'}))]
  }));
  fs.writeFileSync(path.join(catalog,'demo','package.json'),JSON.stringify({name:'demo-plugin',version:'1.0.0',omp:{}}));
  const scope={token:'ui-fixture',executable:omp,cwd,home,agentDir,profile:{mode:'default'},env:fixture.env};
  assert.deepEqual(await detachedPluginOperation(scope,'add',{source:catalog},path.join(__dirname,'plugins-bridge.mjs'),async()=>true),{status:'saved'});
  display=await privateDisplay(fixture.root,fixture.env);
  win=await fixtureWindow({...pinnedCliEnvironment(fixture.root,omp,fixture.env),DBUS_SESSION_BUS_ADDRESS:display.DBUS_SESSION_BUS_ADDRESS},
    {...display,cwd});
  const read=js=>win.evaluate(js);
  const click=id=>read("document.querySelector("+JSON.stringify(id)+").click()");
  await until(()=>read("cliReady && !busy && !setupPurpose && document.querySelector('#app-boot-splash').hidden"),35000);
  await read("document.querySelector('#prompt-text').value='unsent fixture draft'; document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true}));");
  assert.deepEqual(await read("[...document.querySelector('.workspace-primary-nav').children].map(b=>b.id)"),['new-chat','mission-nav','codex-dot-nav','code-review-nav','plugins-nav']);
  assert.ok(await read("[...document.querySelectorAll('.workspace-primary-nav > button:not([hidden])')].every(b=>getComputedStyle(b).backgroundColor==='rgba(0, 0, 0, 0)')"));
  assert.ok(await read("new Set([...document.querySelectorAll('.workspace-primary-nav > button:not([hidden]) .icon')].map(i=>i.getBoundingClientRect().x)).size===1"));
  await click('#plugins-nav');
  await until(()=>read("document.querySelector('#plugins-status').textContent.includes('1 configured marketplace')"),35000);
  assert.equal(await read("document.querySelector('#plugins-view').hidden"),false);
  assert.equal(await read("document.querySelector('#plugins-nav').getAttribute('aria-current')"),'page');
  assert.notEqual(await read("getComputedStyle(document.querySelector('#plugins-nav')).backgroundColor"),'rgba(0, 0, 0, 0)');

  assert.match(await read("document.querySelector('#plugins-results').innerText"),/No installed plugins/);
  await click('#plugins-discover');
  assert.match(await read("document.querySelector('#plugins-results').innerText"),/demo-plugin/);
  assert.equal(await read("document.querySelector('#plugins-results img')===null"),true);
  assert.match(await read("document.querySelector('#plugins-results').innerText"),/Example description/);
  assert.equal(await read("document.querySelector('#plugins-results').dataset.layout"),'grid');
  assert.equal(await read("document.querySelectorAll('.plugins-card').length"),4);
  assert.ok(await read("new Set([...document.querySelectorAll('.plugins-avatar')].map(n=>n.className)).size>1"));
  assert.ok(await read("getComputedStyle(document.querySelector('.plugins-cards')).display==='grid'"));
  await click('#plugins-list');
  assert.equal(await read("document.querySelector('#plugins-results').dataset.layout"),'list');
  await click('#plugins-grid');
  await read("document.querySelector('#plugins-size').value='small';document.querySelector('#plugins-size').dispatchEvent(new Event('change'))");
  assert.equal(await read("document.querySelector('#plugins-results').dataset.size"),'small');
  assert.ok(await read("getComputedStyle(document.querySelector('.plugins-cards')).gridTemplateColumns.split(' ').length>=2"));
  await click('.plugins-card-title');
  assert.equal(await read("document.querySelector('#plugins-detail-dialog').open"),true);
  assert.match(await read("document.querySelector('#plugins-detail-content').innerText"),/Fixture Publisher/);
  assert.match(await read("document.querySelector('#plugins-detail-content').innerText"),/MIT/);
  assert.match(await read("document.querySelector('#plugins-detail-content').innerText"),/Example description/);
  assert.equal(await read("document.querySelector('#plugins-detail-content img')===null"),true);
  assert.doesNotMatch(await read("document.querySelector('#plugins-detail-content').innerText"),/private@example|remote.svg/);
  if(process.env.OMP_PLUGINS_UI_SCREENSHOT){
    await new Promise(resolve=>setTimeout(resolve,220));
    await win.cdp.send('Page.enable');
    const {data}=await win.cdp.send('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(process.env.OMP_PLUGINS_UI_SCREENSHOT.replace(/\.png$/,'-detail.png'),Buffer.from(data,'base64'));
  }
  await click('#plugins-detail-close');
  assert.equal(await read("document.querySelector('#plugins-detail-dialog').open"),false);
  await read("document.querySelector('#plugins-size').value='large';document.querySelector('#plugins-size').dispatchEvent(new Event('change'))");
  assert.equal(await read("document.querySelector('#plugins-results').dataset.size"),'large');
  assert.deepEqual(await read("JSON.parse(localStorage.getItem('omp.plugins.display.v1'))"),{layout:'grid',size:'large'});
  await read("document.querySelector('#plugins-size').value='medium';document.querySelector('#plugins-size').dispatchEvent(new Event('change'))");

  await read("document.querySelector('#plugins-search').value='no-such-plugin';document.querySelector('#plugins-search').dispatchEvent(new Event('input'))");
  assert.match(await read("document.querySelector('#plugins-results').innerText"),/No marketplace plugins match/);
  await read("document.querySelector('#plugins-search').value='';document.querySelector('#plugins-search').dispatchEvent(new Event('input'))");
  await click('#plugins-add');
  assert.equal(await read("document.querySelector('#plugins-add-dialog').open"),true);
  await click('#plugins-add-dialog button[value=cancel]');
  assert.equal(await read("document.querySelector('#plugins-add-dialog').open"),false);
  if(process.env.OMP_PLUGINS_UI_SCREENSHOT){
    await new Promise(resolve=>setTimeout(resolve,220));
    await win.cdp.send('Page.enable');
    const {data}=await win.cdp.send('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(process.env.OMP_PLUGINS_UI_SCREENSHOT,Buffer.from(data,'base64'));
  }
  await click('#plugins-close');
  assert.equal(await read("document.querySelector('#plugins-view').hidden"),true);
  assert.equal(await read("document.querySelector('#prompt-text').value"),'unsent fixture draft');
});

// Use the actual workspace, IPC, confirmation and installed OMP. Replace only
// the public GitHub source with deterministic local data in this test process.
test('Codex catalog: URL shortcut, pinned compatibility preview, cancel, explicit native project install and preserved draft',{
  skip:!omp||process.env.OMP_DESKTOP_UI_TEST!=='1'||process.platform!=='linux'||Boolean(process.env.OMP_DESKTOP_TEST_BINARY),timeout:120000
},async t=>{
  const fixture=await createResumeFixture(omp);
  let display,win;
  t.after(async()=>{try{await win?.close();}finally{try{await display?.close();}finally{await fixture.close();}}});
  const home=fixture.env.HOME,agent=path.join(home,'.omp','agent'),cwd=fixture.project('codex-plugins-ui');
  fs.mkdirSync(agent,{recursive:true});
  fs.copyFileSync(path.join(fixture.agent,'models.yml'),path.join(agent,'models.yml'));
  fs.writeFileSync(path.join(agent,'config.yml'),fs.readFileSync(path.join(fixture.agent,'config.yml'),'utf8')+'\nsetupVersion: 3\nstartup:\n  setupWizard: false\n');
  const desktop=path.resolve(__dirname,'../..'), bootstrap=path.join(fixture.root,'codex-fixture.cjs');
  const revision=require('./codex-portable-pin.json').revision,marker=path.join(fixture.root,'codex-source-calls');
  const files=[{path:'skills/demo/SKILL.md',text:'---\nname: demo\ndescription: Local fixture skill\n---\n# Fixture\nSynthetic content only.\n'},
    {path:'LICENSE',text:'MIT License\n\nCopyright 2026 Fixture\n'}];
  fs.writeFileSync(bootstrap,`
const fs=require('node:fs');
const host=require(${JSON.stringify(path.join(__dirname,'plugins-host.cjs'))}), original=host.createPluginsHost;
const revision=${JSON.stringify(revision)};
const log=op=>fs.appendFileSync(${JSON.stringify(marker)},op+'\\n');
const codexSource={
  catalog:async()=>{log('catalog');return {revision,plugins:[{id:'superpowers',name:'Portable fixture',category:'Developer tools',supported:true},{id:'figma',name:'Connector fixture',category:'Design',supported:false},{id:'higgsfield',name:'Vendor fixture',category:'Tools',compatibility:'Vendor MCP available',supported:true}]};},
  inspect:async(id)=>{log('inspect:'+id);return {id,name:id==='superpowers'?'Portable fixture':'Connector fixture',revision,sourceUrl:'https://github.com/openai/plugins/tree/'+revision+'/plugins/'+id,
      ...(id==='higgsfield'&&{kind:'public-mcp',endpoint:'https://mcp.higgsfield.ai/mcp',authNote:'Generation may spend credits.'}),
      files:id==='superpowers'?${JSON.stringify(files)}:[],excluded:['Codex connector <not-markup>'],reason:id==='superpowers'?'Review the listed portable files.':'Requires a Codex-only connector.',portable:id==='superpowers'};}
};
host.createPluginsHost=options=>original({...options,codexSource});
require(${JSON.stringify(path.join(desktop,'main.cjs'))});
`);
  display=await privateDisplay(fixture.root,fixture.env);
  win=await fixtureWindow({...pinnedCliEnvironment(fixture.root,omp,fixture.env),DBUS_SESSION_BUS_ADDRESS:display.DBUS_SESSION_BUS_ADDRESS},
    {...display,cwd,entrypoint:bootstrap});
  const read=js=>win.evaluate(js),click=selector=>read('document.querySelector('+JSON.stringify(selector)+').click()');
  const text=(selector)=>read('document.querySelector('+JSON.stringify(selector)+').textContent');
  await until(()=>read("cliReady&&!busy&&!setupPurpose&&document.querySelector('#app-boot-splash').hidden"),35000);
  await read("document.querySelector('#prompt-text').value='unchanged draft';document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true}))");
  await click('#plugins-nav');
  await until(()=>read("document.querySelector('#plugins-status').textContent.includes('installed')"),35000);
  assert.equal(fs.existsSync(marker),false);
  await click('#plugins-add');
  await read("document.querySelector('#plugins-source').value='https://github.com/openai/plugins'");
  await click('#plugins-add-dialog button[value=add]');
  await until(()=>read("document.querySelector('#plugins-status').textContent.includes('3 Codex plugins')"));
  assert.equal(await read("document.querySelector('#plugins-codex').getAttribute('aria-pressed')"),'true');
  const view='#plugins-results';
  assert.equal(await read("document.querySelectorAll('#plugins-results .plugins-card').length"),3);
  assert.equal(await read("document.querySelector('#plugins-results img')===null"),true);
  assert.equal(fs.readFileSync(marker,'utf8'),'catalog\n');
  await click('.plugins-codex-filter input');
  assert.equal(await read("document.querySelectorAll('#plugins-results .plugins-card').length"),2);
  assert.match(await text(view),/Portable fixture/);
  await click('.plugins-codex-filter input');
  await read("document.querySelector('#plugins-scope').value='project';document.querySelector('#plugins-scope').dispatchEvent(new Event('change'))");
  await click('[aria-label="Preview Connector fixture"]');
  await until(()=>read("document.querySelector('#plugins-detail-content').textContent.includes('Not available in OMP')"));
  assert.match(await text('#plugins-detail-content'),/Requires a Codex-only connector/);
  assert.equal(await read("document.querySelector('#plugins-detail-actions button')===null"),true);
  assert.equal(await read("document.querySelector('#plugins-detail-content not-markup')===null"),true);
  await click('#plugins-detail-close');
  await click('[aria-label="Preview Portable fixture"]');
  await until(()=>read("!!document.querySelector('#plugins-detail-actions button')"));
  assert.match(await text('#plugins-detail-content'),/Portable files.*SKILL.md.*LICENSE/s);
  assert.match(await text('#plugins-detail-content'),/Not imported.*Codex connector <not-markup>/s);
  assert.match(await text('#plugins-detail-content'),new RegExp(revision));
  if(process.env.OMP_PLUGINS_UI_SCREENSHOT){
    const {data}=await win.cdp.send('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(process.env.OMP_PLUGINS_UI_SCREENSHOT.replace(/\.png$/,'-codex.png'),Buffer.from(data,'base64'));
  }
  await click('#plugins-detail-actions button');
  await display.button(win.pid,'Adapt Codex plugin','Cancel');
  await until(()=>read("document.querySelector('#plugins-status').textContent.includes('Nothing was installed')"));
  await click('#plugins-installed');
  assert.match(await text(view),/No installed plugins/);
  await click('#plugins-codex');
  await click('[aria-label="Preview Portable fixture"]');
  await until(()=>read("!!document.querySelector('#plugins-detail-actions button')"));
  await click('#plugins-detail-actions button');
  await display.button(win.pid,'Adapt Codex plugin','Install');
  await until(()=>read("document.querySelector('#plugins-installed').getAttribute('aria-pressed')==='true'&&document.querySelector('#plugins-status').textContent.includes('installed in this project')"),35000);
  assert.match(await text(view),/superpowers/i);
  assert.match(await text(view),/This project/);
  await click('#plugins-codex');await click('[aria-label="Preview Vendor fixture"]');
  await until(()=>read("document.querySelector('#plugins-detail-content').textContent.includes('Vendor connection available')"));
  assert.match(await text('#plugins-detail-content'),/Generation may spend credits/);
  assert.match(await text('#plugins-detail-content'),/mcp\.higgsfield\.ai/);
  await click('#plugins-detail-actions button');await display.button(win.pid,'Add vendor MCP connection','Cancel');
  await until(()=>read("document.querySelector('#plugins-status').textContent.includes('Nothing was installed')"));
  await click('[aria-label="Preview Vendor fixture"]');await until(()=>read("!!document.querySelector('#plugins-detail-actions button')"));
  await click('#plugins-detail-actions button');await display.button(win.pid,'Add vendor MCP connection','Add disabled connection');
  await until(()=>read("document.querySelector('#plugins-status').textContent.includes('No account was connected')"),35000);
  assert.match(await text(view),/higgsfield/i);
  await click('#plugins-close');
  assert.equal(await read("document.querySelector('#prompt-text').value"),'unchanged draft');
});
