'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {createResumeFixture}=require('../../test/helpers/resume-fixture.cjs');
const {fixtureWindow,until}=require('../../test/helpers/electron-window.cjs');
const {privateDisplay}=require('../../test/helpers/private-display.cjs');

const omp=process.env.OMP_DESKTOP_TEST_CLI;
test('composer recovers idle, abort, error and close without losing a draft or resending it', {
  skip:process.platform!=='linux'||process.env.OMP_DESKTOP_UI_TEST!=='1'||!omp,timeout:90000,
},async t=>{
  const fixture=await createResumeFixture(omp);
  let display,win,held,release;
  t.after(async()=>{
    release?.();
    try{await win?.close();}finally{try{await display?.close();}finally{await fixture.close();}}
  });
  const cwd=fixture.project('composer-lifecycle');
  await fs.appendFile(path.join(fixture.agent,'config.yml'),'setupVersion: 3\n');
  display=await privateDisplay(fixture.root,fixture.env);
  win=await fixtureWindow({...fixture.env,PATH:path.dirname(omp)+':'+fixture.env.PATH,OMP_PROFILE:'qa',
    DBUS_SESSION_BUS_ADDRESS:display.DBUS_SESSION_BUS_ADDRESS},{...display,cwd});
  const read=win.evaluate;
  const wait=async (expr,label)=>{try {await until(()=>read(expr),16000);}catch(e){
    throw new Error(label+': '+await read('JSON.stringify({connected,busy,turnBusy,admitting,draftKey,identityBlocked,selectionProblem,st:turnStatus.textContent,cs:connectionStatus.textContent})'),{cause:e});
  }};
  const type=value=>read('promptText.value='+JSON.stringify(value)+';promptText.dispatchEvent(new Event("input",{bubbles:true}));');
  await wait('connected && !busy && !promptText.disabled','new chat ready');

  // Real profile-switch UI must ask using a visible, cancelable dialog.
  await type('keep this draft');
  await read('void switchToProfile("named","security")');
  await wait('discardDialog.open','discard confirmation shown');
  await read('cancelSwitch.click()');
  await wait('!discardDialog.open && !busy && !sendPrompt.disabled','cancel restored composer');
  assert.equal(await read('promptText.value'),'keep this draft');

  await type('one synthetic turn');
  held=fixture.server.holdNextReply();
  let released=false; release=()=>{if(!released){released=true;held.release();}};
  await read('sendPrompt.click()'); await held.entered;
  await wait('turnBusy && !admitting && !promptText.disabled','admitted while reply held');
  const calls=fixture.server.completionCalls;
  await type('draft during reply');
  release();
  await wait('!turnBusy && !busy && !admitting && !identityBlocked && !!writerPanelHandle && !!selected?.handle && !modelTrigger.disabled','real reply settled');
  assert.equal(await read('promptText.value'),'draft during reply');
  await wait('!catalogBusy && !settlingHistory','settled history read');
  // Missing final UI event: the writer-verifed idle notification is sufficient;
  // a stale generation or an explicitly nonsettled outcome is NOT.
  await read('applyTurn({generation:owner,kind:"turn-active"}); applyTurn({generation:owner,kind:"result",settled:false,status:"completed"});applyTurn({generation:"not-the-owner",kind:"queue-ready"})');
  assert.equal(await read('turnBusy'),true);
  await read('applyTurn({generation:owner,kind:"queue-ready"})');
  assert.equal(await read('!turnBusy && !sendPrompt.disabled && !modelTrigger.disabled'),true);
  await read('applyTurn({generation:owner,kind:"turn-active"});stopPrompt.click()');
  await wait('!aborting && !turnBusy && !sendPrompt.disabled','native abort already idle');
  await read('applyTurn({generation:owner,kind:"turn-active"}); applyTurn({generation:owner,kind:"error",message:"Fixture turn interrupted"})');
  assert.equal(await read('!turnBusy && !sendPrompt.disabled && !promptText.disabled'),true);
  assert.equal(await read('promptText.value'),'draft during reply');
  // Close the real writer through IPC (without the manual-disconnect button's
  // own catalog refresh); a filed draft must reopen as a verified preview only.
  await read('(async()=>{const old=owner;const result=await window.ompDesktop.disconnect(old,false); if(result.status!=="disconnected") throw Error(result.message); if(owner===old)connectionClosed({generation:old,message:"Fixture connection closed."});})()');
  await wait('!connected && !catalogBusy && highlightedHandle === selected.handle && !sendPrompt.disabled && !modelTrigger.disabled','recover verified saved preview');
  assert.equal(await read('promptText.value'),'draft during reply');
  assert.equal(fixture.server.completionCalls,calls,'cannot replay uncertain or drafted words');
});
