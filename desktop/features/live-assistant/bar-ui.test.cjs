'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until, connect } = require('../../test/helpers/electron-window.cjs');

for (const provider of ['omp', 'gemini']) test('real Live bar on a private display: ' + provider,
  {skip:process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout:45000}, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(),'skydive-ui-'));
    let ui, display, page;
    t.after(async () => { page?.close(); try { await ui?.close(); } finally {
      try { await display?.close(); } finally {
        // An exiting GTK/portal daemon can briefly leave a disconnected FUSE
        // mount in this fixture's own runtime dir. Never ignore a lasting error.
        for (let attempt = 0; ; attempt++) {
          try { await fs.promises.rm(home, {recursive:true, force:true, maxRetries:3}); break; }
          catch (error) {
            if (error.code !== 'ENOTCONN' || attempt >= 6) throw error;
            await new Promise(resolve => setTimeout(resolve, 150));
          }
        }
      }
    } });
    const userData=path.join(home,'electron');
    fs.mkdirSync(userData,{mode:0o700});
    fs.writeFileSync(path.join(userData,'live-assistant-preferences.json'),
      JSON.stringify({preferredVoiceService:provider,shortcut:'off'}), {mode:0o600});
    const env = { HOME:home, XDG_RUNTIME_DIR:home, XDG_CONFIG_HOME:path.join(home,'config'), XDG_CACHE_HOME:path.join(home,'cache'),
      XDG_DATA_HOME:path.join(home,'data'), GIO_USE_VFS:'local', GIO_USE_VOLUME_MONITOR:'unix',
      GSETTINGS_BACKEND:'memory', GTK_USE_PORTAL:'0', GVFS_DISABLE_FUSE:'1', PATH:'/usr/bin:/bin', LANG:'C.UTF-8' };
    display = await privateDisplay(home,env);
    ui = await fixtureWindow({...env,DBUS_SESSION_BUS_ADDRESS:display.DBUS_SESSION_BUS_ADDRESS},
      {...display, entrypoint:'desktop/test/helpers/live-bar-app.cjs', binary:require('electron')});
    const pages = async () => (await (await fetch('http://127.0.0.1:'+ui.debugPort+'/json/list')).json());
    const bar = await until(async ()=>(await pages()).find(p=>p.url.endsWith('/live-assistant/renderer/index.html')));
    page=await connect(bar.webSocketDebuggerUrl);
    const evaluate=async expression=>{
      const {result,exceptionDetails}=await page.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
      if(exceptionDetails)throw Error(exceptionDetails.text);
      return result.value;
    };
    // Real pointer hit-testing catches CSS [hidden]/drag-region/layout regressions.
    const click=async sel=>{
      const target=JSON.stringify(sel);
      const point=await evaluate(`(()=>{const el=document.querySelector(${target}),r=el.getBoundingClientRect();
        const x=r.x+r.width/2,y=r.y+r.height/2;return !el.disabled && r.width && el.contains(document.elementFromPoint(x,y)) ? {x,y}:null;})()`);
      assert.ok(point,'reachable '+sel);
      for(const type of ['mousePressed','mouseReleased'])await page.send('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...point});
    };
    const phase=expected=>until(()=>evaluate("document.querySelector('#call-root').dataset.voicePhase==="+JSON.stringify(expected)));
    await phase('idle');
    await evaluate("const entry=document.querySelector('#call-input');entry.value='preserve text';entry.dispatchEvent(new Event('input',{bubbles:true}))");
    await click('#call-mic');
    if (provider === 'gemini') {
      await phase('error');
      assert.match(await evaluate("document.querySelector('#call-status').textContent"),/OMP_DESKTOP_GEMINI_API_KEY/);
      assert.equal(await evaluate("window.ompCall.state().then(s=>s.voice.active)"),false);
    } else {
      await phase('confirming');
      await display.button(ui.pid,'Start OMP Live call','Cancel');
      await phase('idle');
      assert.equal(await evaluate("document.querySelector('#call-input').value"),'preserve text');
      await click('#call-mic');
      await display.button(ui.pid,'Start OMP Live call','Start OMP Live');
      await phase('connecting'); await phase('listening');
      const wave = selector => evaluate(`Array.from(document.querySelectorAll('${selector} .level-bars i'),
        bar => Number(bar.style.getPropertyValue('--amplitude')))`);
      await until(async () => Math.max(...await wave('#levels-button')) > .5);
      await click('#levels-button'); await phase('muted');
      await until(async () => (await wave('#levels-button')).every(value => value <= .14));
      await click('#levels-button'); await phase('listening');
      await click('#stop-button'); await phase('listening');
      await click('#call-hang-up'); await phase('idle');
      assert.equal(await evaluate("document.querySelector('#call-input').value"),'preserve text');
      assert.equal(await evaluate("window.ompCall.state().then(s=>s.voice.active)"), false);
      await click('#call-mic');
      await display.button(ui.pid,'Start OMP Live call','Start OMP Live');
      await phase('listening');
      await click('#fold-button');
      await until(async () => Math.max(...await wave('#orb-button')) > .5);
      await click('#orb-hang-up'); await phase('idle');
      assert.equal(await evaluate("document.querySelector('#call-input').value"),'preserve text');
    }
    await click('#drawer-close');
    await until(async()=>!(await pages()).some(p=>p.id===bar.id));
    assert.ok((await pages()).some(p=>p.url.endsWith('/workspace/renderer/index.html')));
});
