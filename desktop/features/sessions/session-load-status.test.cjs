'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const createStatus = require('./session-load-status.js');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

test('loading feedback belongs to the latest request, and does not consume its result', async () => {
  const el = {dataset:{}};
  const status = createStatus(el), first = deferred(), second = deferred();
  const a = status.track('Opening saved session…', () => first.promise);
  const b = status.track('Loading messages…', () => second.promise);
  first.reject(Error('old IPC failed'));
  await assert.rejects(a, /old IPC failed/);
  assert.equal(el.dataset.state, 'loading');
  assert.equal(el.textContent, 'Loading messages…');
  second.resolve({status:'ready'});
  assert.deepEqual(await b, {status:'ready'});
  assert.equal(el.textContent, '');
  assert.equal(el.dataset.state, 'idle');
});

test('stalled, late, cancelled and failed loads never leave a spinner', async () => {
  const el = {dataset:{}};
  let tick;
  const status = createStatus(el, {schedule: fn => { tick = fn; return 1; }, cancel() {}});
  const d = deferred(), work = status.track('Opening…', () => d.promise);
  tick(); assert.equal(el.dataset.state, 'timeout'); assert.match(el.textContent, /timed out/);
  d.resolve('late result'); assert.equal(await work, 'late result');
  assert.equal(el.dataset.state,'idle');
  const interrupted = deferred(), waiting = status.track('Reading…', () => interrupted.promise);
  status.clear(); tick(); interrupted.resolve();
  await waiting; assert.equal(el.dataset.state,'idle');
  await assert.rejects(status.track('Opening…', () => { throw Object.assign(Error('user cancelled'), {name:'AbortError'}); }));
  assert.equal(el.dataset.state,'idle');
  await assert.rejects(status.track('Opening…', () => { throw Error('private-path-sentinel'); }));
  assert.equal(el.dataset.state,'error');
  assert.doesNotMatch(el.textContent, /private-path/);
});

// Observe the real button, catalog and IPC. Hold only delivery of a successful
// preview until the assertions run; this makes a multi-second read deterministic.
const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('Desktop shows accessible progress while opening saved messages without writing the saved chat', {
  skip: process.platform !== 'linux' || !omp || process.env.OMP_DESKTOP_UI_TEST !== '1',
  timeout: 90000,
}, async t => {
  const {createResumeFixture}=require('../../test/helpers/resume-fixture.cjs');
  const {privateDisplay}=require('../../test/helpers/private-display.cjs');
  const {fixtureWindow,until}=require('../../test/helpers/electron-window.cjs');
  const fixture=await createResumeFixture(omp);
  let display, win;
  t.after(async()=>{try{await win?.close();}finally{try{await display?.close();}finally{await fixture.close();}}});
  const launch=fixture.project('launch'), target=await fixture.seedChat(fixture.project('saved'),{title:'Loading QA',text:'Synthetic saved reply'});
  const journal=fs.readFileSync(target.file);
  fs.appendFileSync(path.join(fixture.agent,'config.yml'),'setupVersion: 3\n');
  display=await privateDisplay(fixture.root,fixture.env);
  win=await fixtureWindow({...fixture.env,PATH:path.dirname(omp)+':'+fixture.env.PATH,OMP_PROFILE:'qa',
    DBUS_SESSION_BUS_ADDRESS:display.DBUS_SESSION_BUS_ADDRESS},{...display,cwd:launch});
  const read=win.evaluate;
  await until(()=>read('typeof sessionLoadStatus === "object" && cliReady && !busy && !catalogBusy && connected'),30000);
  await read("if (!document.querySelector('#toggle-sessions').matches('[aria-expanded=true]')) document.querySelector('#toggle-sessions').click()");
  const group='#sessions button[data-session-group='+JSON.stringify(target.cwd)+']';
  const row='#sessions button[data-session-id='+JSON.stringify(target.id)+']';
  await until(()=>read('!!document.querySelector('+JSON.stringify(group)+') && !catalogBusy'));
  await read('if(document.querySelector('+JSON.stringify(group)+').ariaExpanded === "false") document.querySelector('+JSON.stringify(group)+').click()');
  await read("window.__releaseLoad=undefined; const track=sessionLoadStatus.track; sessionLoadStatus.track=(label,readSource)=>track(label,async()=>{const result=await readSource();if(label==='Loading messages…')await new Promise(resolve=>window.__releaseLoad=resolve);return result;});");
  await read('document.querySelector('+JSON.stringify(row)+').click()');
  await until(()=>read("typeof window.__releaseLoad==='function' && document.querySelector('#session-load-status').dataset.state==='loading'"),20000);
  const info=await read("(()=>{const n=document.querySelector('#session-load-status');return [n.textContent,n.getAttribute('role'),n.getAttribute('aria-live'),n.getAttribute('aria-atomic'),n.checkVisibility(),getComputedStyle(n,'::before').borderTopStyle,getComputedStyle(n).pointerEvents,n.contains(document.activeElement)];})()");
  assert.deepEqual(info,['Loading messages…','status','polite','true',true,'solid','none',false]);
  await read('window.__releaseLoad()');
  await until(()=>read("document.querySelector('#session-load-status').dataset.state==='idle' && !busy && document.querySelector('#turns').textContent.includes('Synthetic saved reply')"),20000);
  assert.deepEqual(fs.readFileSync(target.file),journal);
});
