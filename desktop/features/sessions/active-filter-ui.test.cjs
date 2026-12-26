'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until, connect } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const q = JSON.stringify;
const query = s => 'document.querySelector(' + q(s) + ')';
const row = id => '#sessions button[data-session-id=' + q(id) + ']';
const group = cwd => '#sessions button[data-session-group=' + q(cwd) + ']';
const click = (read,s) => read(query(s)+'.click()');
const visible = (read,s) => read('!!'+query(s)+' && '+query(s)+'.checkVisibility()');
const type = (read, value) => read('promptText.value='+q(value)+';promptText.dispatchEvent(new Event("input",{bubbles:true}))');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const reader = cdp => async expression => {
  const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise:true, returnByValue:true });
  if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
  return result.value;
};
async function phase(name, check) {
  try { return await until(check, 18000); } catch (error) { throw Error(name + ': ' + error.message); }
}

test('Active-only filter follows real retained OMP writers, including idle, without touching saved chats or sending drafts',
  {skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout:100000}, async t => {
    const f = await createResumeFixture(omp);
    let display, win, secondCdp, hold;
    t.after(async () => {
      hold?.release(); secondCdp?.close();
      try { await win?.close(); } finally { try { await display?.close(); } finally { await f.close(); } }
    });
    fs.appendFileSync(path.join(f.agent,'config.yml'), 'setupVersion: 3\n');
    const north = f.project('north'), south = f.project('south');
    const old = await f.seedChat(north,{title:'Closed north',text:'Closed north'});
    const other = await f.seedChat(south,{title:'Closed south',text:'Closed south'});
    const original = [hash(old.file),hash(other.file)];
    display = await privateDisplay(f.root,f.env);
    win = await fixtureWindow({...pinnedCliEnvironment(f.root,omp,f.env),OMP_PROFILE:'qa', GIO_USE_VFS:'local',
      GSETTINGS_BACKEND:'memory',DBUS_SESSION_BUS_ADDRESS:display.DBUS_SESSION_BUS_ADDRESS},{...display,cwd:north});
    const read = win.evaluate;
    const chats = async () => (await (await fetch('http://127.0.0.1:'+win.debugPort+'/json/list')).json())
      .filter(p=>p.type==='page'&&p.url.endsWith('/desktop/features/workspace/renderer/index.html'));
    await phase('ready',()=>read('connected && !busy && !catalogBusy && !promptText.disabled'));
    const first = (await chats())[0].id;
    assert.equal(await read(query('#active-chats-filter')+'.ariaPressed'),'false');
    assert.equal(await visible(read,group(south)),true);
    // Pin the inactive north chat through the native pin UI.
    await phase('pin action exists',()=>read('!!'+query(row(old.id)+' + .row-hover-actions [aria-label="Pin chat"]')));
    await click(read,row(old.id)+' + .row-hover-actions [aria-label="Pin chat"]');
    const pinned = '#pinned-sessions button[data-session-id='+q(old.id)+']';
    await phase('native pin settled',()=>visible(read,pinned));
    // Toggle before first admission: the unsaved connected workspace is not fabricated as a journal.
    await click(read,'#active-chats-filter');
    await phase('fresh connected workspace visible',()=>visible(read,group(north)));
    assert.equal(await visible(read,group(south)),false);
    assert.equal(await visible(read,pinned),false);
    await click(read,'#active-chats-filter');
    const initialCalls = f.server.completionCalls;
    await type(read,'First normal fixture message'); await click(read,'#send-prompt');
    await phase('first real reply materialized',()=>read('connected && !turnBusy && !busy && !catalogBusy && !!selected?.handle'));
    const id=await read('selected.id'), owner=await read('owner');
    await click(read,'#active-chats-filter');
    await phase('connected idle chat visible',()=>visible(read,row(id)));
    assert.equal(await visible(read,pinned),false);
    assert.equal(await visible(read,group(south)),false);
    await type(read,'Draft stays intact');
    const calls=f.server.completionCalls;
    await click(read,'#active-chats-filter');
    assert.equal(await visible(read,pinned),true);
    assert.equal(await read('promptText.value'),'Draft stays intact');
    assert.equal(await read('owner'),owner);
    assert.equal(calls,initialCalls+1);
    assert.equal(f.server.completionCalls,calls);
    hold=f.server.holdNextReply();
    await type(read,'Second normal fixture message'); await click(read,'#send-prompt');
    await hold.entered;
    await phase('running writer',()=>read('turnBusy && connected'));
    if(await read(query(group(south))+'.ariaExpanded')==='false')await click(read,group(south));
    await click(read,row(other.id));
    const target=await phase('other retained view',async()=>(await chats()).find(p=>p.id!==first));
    secondCdp=await connect(target.webSocketDebuggerUrl);
    const second=reader(secondCdp);
    await phase('saved preview',()=>second('selected?.id==='+q(other.id)+' && !connected && !busy && !catalogBusy'));
    await type(second,'Unsent south draft');
    await click(second,'#active-chats-filter');
    await phase('retained running project visible',()=>visible(second,group(north)));
    if(await second(query(group(north))+'.ariaExpanded')==='false')await click(second,group(north));
    await phase('retained live row visible',()=>visible(second,row(id)));
    assert.equal(await visible(second,group(south)),false);
    assert.equal(await visible(second,pinned),false);
    assert.equal(await second('promptText.value'),'Unsent south draft');
    hold.release(); hold=undefined;
    await phase('same native writer idle',()=>read('connected && !turnBusy && owner==='+q(owner)));
    assert.equal(await visible(second,row(id)),true);
    assert.equal(await second(query(row(id))+'.dataset.connected'),'true');
    assert.equal(f.server.completionCalls,calls+1);
    if(process.env.OMP_ACTIVE_FILTER_SCREENSHOT) {
      const shot=await secondCdp.send('Page.captureScreenshot',{format:'png',fromSurface:true});
      fs.writeFileSync(process.env.OMP_ACTIVE_FILTER_SCREENSHOT,Buffer.from(shot.data,'base64'),{flag:'wx',mode:0o600});
    }
    await click(second,row(id));
    await phase('returned to exact retained writer',()=>read('document.hasFocus() && owner==='+q(owner)));
    assert.equal(await read(query('#active-chats-filter')+'.ariaPressed'),'true');
    await read('disconnectChat()');
    await phase('disconnection hides last active row',()=>read('!connected && !busy && !catalogBusy && '+query('#active-chats-status')+'.textContent.includes("No connected chats")'));
    assert.equal(await visible(read,group(north)),false);
    await click(read,'#active-chats-filter');
    await phase('original saved rows restored',()=>visible(read,group(south)));
    assert.deepEqual([hash(old.file),hash(other.file)],original);
    assert.equal(f.server.completionCalls,calls+1);
  });
