'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createSettingsHostAdapter } = require('./settings-host.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('an explicitly enabled no-chat global write rejects stale leaves, project tokens, and secret tokens',
  { skip: !omp, timeout: 60000 }, async t => {
    const fixture = await createResumeFixture(omp);
    t.after(() => fixture.close());
    const { env, agent: agentDir, version } = fixture;
    const cwd = fixture.project('settings-cas'), config = path.join(agentDir,'config.yml');
    const profile = fixture.profile;
    const scope = { token: 'fixture-generation', executable: omp, version, cwd, agentDir, profile, configFiles: [], env };
    const adapter = createSettingsHostAdapter({ resolveScope: async () => scope, allowDetachedGlobalWrites: true });
    const read = async (key, layer='global') => {
      const result = await adapter.read({ scope: layer, query: key });
      assert.equal(result.status,'ok',JSON.stringify(result).slice(0,256));
      return result.items.find(item=>item.id===key);
    };
    const before = await read('advisor.enabled');
    assert.equal(before.writable,true);
    const changed = !before.value;
    execFileSync(omp,['--profile',profile.name,'config','set','advisor.enabled',String(changed)],
      {cwd,env:pinnedCliEnvironment(fixture.root,omp,env),timeout:15000});
    const afterChange=fs.readFileSync(config,'utf8');
    assert.equal((await adapter.apply({ token:before.token,edit:{kind:'set',value:!changed} })).status,'conflict');
    const project = await read('advisor.enabled','project');
    assert.equal(project.writable,false);
    assert.equal((await adapter.apply({scope:'project',token:project.token,edit:{kind:'set',value:!changed}})).status,'unavailable');
    const secret = await read('live.apiKey');
    assert.equal(secret.writable,false);
    assert.equal((await adapter.apply({token:secret.token,edit:{kind:'set',value:'unused-fixture'}})).status,'unavailable');
    assert.equal(fs.readFileSync(config,'utf8'),afterChange);

    // The no-chat native confirmation has returned but a new writer arrives
    // while the settings-only subprocess is preparing. No write frame is sent.
    let allowed=true,revokeOnSpawn=false;
    const racing=createSettingsHostAdapter({resolveScope:async()=>scope,allowDetachedGlobalWrites:()=>allowed,
      spawnImpl:(...args)=>{const child=spawn(...args);if(revokeOnSpawn)allowed=false;return child;}});
    const row=(await racing.read({scope:'global',query:'advisor.enabled'})).items[0];
    assert.equal(row.writable,true);revokeOnSpawn=true;
    assert.equal((await racing.apply({token:row.token,edit:{kind:'set',value:!changed}})).status,'stale');
    assert.equal(fs.readFileSync(config,'utf8'),afterChange);
  });

test('profile menu edits global settings with no selected chat, preserving cancel and no-session behavior',
  { skip: !omp || process.env.OMP_DESKTOP_UI_TEST!=='1' || process.platform!=='linux',timeout:110000 }, async t=>{
    const fixture=await createResumeFixture(omp);
    let display,window;
    t.after(async()=>{try{await window?.close();}finally{try{await display?.close();}finally{await fixture.close();}}});
    const agent=path.join(fixture.env.HOME,'.omp','agent');fs.mkdirSync(agent,{recursive:true});
    fs.copyFileSync(path.join(fixture.agent,'models.yml'),path.join(agent,'models.yml'));
    const config=path.join(agent,'config.yml');
    fs.writeFileSync(config,fs.readFileSync(path.join(fixture.agent,'config.yml'),'utf8')+'\nsetupVersion: 3\n');
    const project=fixture.project('no-chat-settings'),env=pinnedCliEnvironment(fixture.root,omp,fixture.env);
    display=await privateDisplay(fixture.root,fixture.env);
    window=await fixtureWindow({...env,DBUS_SESSION_BUS_ADDRESS:display.DBUS_SESSION_BUS_ADDRESS},{...display,cwd:project});
    const read=source=>window.evaluate(source);
    await until(()=>read('cliReady && !busy && !setupPurpose && document.querySelector("#connection-details").hidden === false'),35000);
    await read('(async()=>{if(connected) await disconnectChat();})()');
    assert.equal(await read('!connected && !selected'),true,'fixture must not own or select a chat');
    const sessionNames=()=>fs.existsSync(path.join(agent,'sessions'))?
      fs.readdirSync(path.join(agent,'sessions'),{recursive:true}).filter(name=>name.endsWith('.jsonl')).sort():[];
    const beforeSessions=sessionNames();
    await read('document.querySelector("#profile-trigger").click();document.querySelector("#profile-settings-btn").click()');
    await until(()=>read('!document.querySelector("#settings-view").hidden && !!document.querySelector(".omp-settings-full input[type=search]")'),15000);
    await read("const box=document.querySelector('.omp-settings-full input[type=search]');box.value='startup.setupWizard';box.dispatchEvent(new Event('input',{bubbles:true}));");
    const field=".omp-settings-full .omp-settings-content fieldset";
    const ready="document.querySelectorAll('"+field+"').length===1 && !document.querySelector('"+field+" button').disabled && !!document.querySelector('"+field+" input[type=checkbox]')";
    await until(()=>read(ready),25000);
    const before=await read("document.querySelector('"+field+" input[type=checkbox]').checked");
    const edit=()=>read("document.querySelector('"+field+" input[type=checkbox]').checked="+(!before)+";document.querySelector('"+field+" button').click()");
    const get=()=>execFileSync(omp,['--profile','default','config','get','startup.setupWizard'],{cwd:project,env,encoding:'utf8',timeout:15000}).trim();
    assert.equal(get(),String(before));
    await edit();await display.button(window.pid,'Change OMP settings','Cancel');
    assert.equal(get(),String(before));
    await until(()=>read(ready + " && !document.querySelector('.omp-settings-full .omp-settings-content').inert && document.querySelector('.omp-settings-full .omp-settings-main-header + .omp-settings-status').textContent.startsWith('1 of ') "),18000);
    await edit();await display.button(window.pid,'Change OMP settings','Apply setting');
    await until(()=>get()===String(!before),18000);
    assert.equal(await read('!connected && !selected'),true);
    assert.deepEqual(sessionNames(),beforeSessions);
  });

