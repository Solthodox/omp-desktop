const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { LONG_BODY_LENGTH } = require('../../../scripts/local-text-provider.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 90000 };
const q = JSON.stringify;
const node = id => `document.getElementById(${q(id)})`;
const distance = `(${node('turns')}.scrollHeight - ${node('turns')}.clientHeight - ${node('turns')}.scrollTop)`;
const reasoning = state => `#turns [data-reasoning-state=${q(state)}]`;
const prose = 'The fixture reasoning is finished; this is public prose.';
const privateTrace = 'PRIVATE_REASONING_SENTINEL';

test('real OMP rich Markdown, thinking and keyboard/tail behavior at both Linux sizes', options, async t => {
  const f = await createResumeFixture(omp, { reasoningModel: 'test-reasoning' });
  let ui;
  t.after(async () => { try { await ui?.close(); } finally { await f.close(); } });
  const config = path.join(f.agent, 'config.yml');
  fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace('localfixture/test-local', 'localfixture/test-reasoning'));
  const cwd = f.project('chat feed'), bin = path.join(f.env.HOME, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(omp, path.join(bin, 'omp'));
  let leaked = false;
  ui = await fixtureWindow({ ...f.env, OMP_PROFILE: 'qa' }, { cwd, binary: process.env.OMP_DESKTOP_FEED_BINARY },
    diagnostic => { leaked ||= diagnostic.includes(privateTrace); });
  const { cdp, evaluate } = ui;
  const wait = (expression, timeout) => until(() => evaluate(expression), timeout).catch(async error => {
    throw new Error(`${error.message}: ${expression}; ${await evaluate(`${node('turn-status')}.textContent`)}`);
  });
  const idle = () => wait(`!${node('prompt-text')}.disabled`);
  const settled = status => wait(`${node('turn-status')}.textContent.includes(${q(`${status}; session settled`)})`);
  async function enter(modifiers = 0, repeat = false) {
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers };
    await cdp.send('Input.dispatchKeyEvent', { ...key, type: 'keyDown', autoRepeat: repeat, ...(modifiers ? {} : { text: '\r' }) });
    await cdp.send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
  }
  async function draft(message) {
    await idle();
    await evaluate(`${node('prompt-text')}.focus(); ${node('prompt-text')}.select()`);
    await cdp.send('Input.insertText', { text: message });
  }
  async function send(message) {
    await draft(message);
    await enter(2); // CDP Control
  }
  async function resize(width, height) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await wait(`innerWidth === ${width} && innerHeight === ${height}`);
  }
  async function capture(name) {
    const directory = process.env.OMP_DESKTOP_FEED_SCREENSHOTS;
    if (!directory) return;
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(directory, `${name}.png`), Buffer.from(data, 'base64'));
  }
  const frame = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const footerCount = () => evaluate('document.querySelectorAll("#turns .turn-evidence").length');
  async function jump() {
    await wait(`!${node('jump-reply')}.hidden`);
    await evaluate(`${node('jump-reply')}.focus()`);
    await enter();
    assert.equal(await evaluate(`document.activeElement === ${node('turns')} && ${node('jump-reply')}.hidden && ${distance} <= 1`), true);
  }
  async function scrollToHeading() {
    await evaluate('document.querySelector("#turns h1").scrollIntoView({block:"center",container:"nearest"})');
    await frame();
  }

  await resize(1280, 900);
  await idle();
  assert.match(await evaluate(`${node('chat-model')}.textContent`), /test-reasoning/);
  await evaluate(`window.feedEvents = []; window.ompDesktop.onTurn(update => window.feedEvents.push(update))`);
  assert.equal(await evaluate(`${node('jump-reply')}.hidden`), true);
  await draft('plain Enter');
  await enter();
  assert.equal(await evaluate(`${node('prompt-text')}.value`), 'plain Enter\n');
  await draft('fixture rich feed');
  await enter(2, true);
  assert.equal(await evaluate(`${node('prompt-text')}.value`), 'fixture rich feed');
  await evaluate(`${node('prompt-text')}.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', ctrlKey:true, isComposing:true, bubbles:true, cancelable:true }))`);
  assert.equal(await evaluate(`${node('prompt-text')}.disabled`), false);
  await enter(2);
  await settled('completed');
  await idle();
  assert.equal(f.server.completionCalls, 1);

  const observed = await evaluate(`(() => {
    const body = document.querySelector('#turns li[data-role="assistant"] .message-body');
    const text = selector => body.querySelector(selector)?.textContent;
    return {
      heading:text('h1'), strong:text('strong'), emphasis:text('em'), strike:text('del'),
      start:body.querySelector('ol')?.start, checked:!!body.querySelector('ol li ul [aria-label="Checked task"]'),
      unchecked:!!body.querySelector('ol li ul [aria-label="Unchecked task"]'), quote:text('blockquote'),
      column:text('thead th.align-right'), data:text('tbody tr:last-child td.align-right'),
      lang:text('.message-code-label'), code:text('pre code'),
      diff:Array.from(body.querySelectorAll('pre code span'), line=>[line.className,line.textContent]),
      target:text('.message-link-target'), literal:body.textContent,
      unsafe:!!body.querySelector('a, img, script, iframe, input, [href], [src], [onerror]') || !!window.FIXTURE_MARKUP_EXECUTED,
    };
  })()`);
  assert.deepEqual({ ...observed, literal: undefined }, {
    heading: 'Inspect a proposed change', strong: 'file contents', emphasis: 'actual diff', strike: 'guess',
    start: 3, checked: true, unchecked: true, quote: 'The workspace panels are read-only.',
    column: 'State', data: 'Not yet', lang: 'ts', code: '  const message = "π 🟠";  \n    console.log(message);\t ',
    diff: [['diff-meta', '--- a/change.txt\n'], ['diff-meta', '+++ b/change.txt\n'], ['diff-meta', '@@ -1 +1 @@\n'],
      ['diff-remove', '-1│before\n'], ['diff-add', '+1|after']],
    target: ' (https://example.test/reference)', literal: undefined, unsafe: false,
  });
  for (const literal of ['[script](javascript:', '[file](file:', '[relative](change.txt)', '<script>', '<img src=', 'Image not embedded: Fixture remote image']) {
    assert.ok(observed.literal.includes(literal), `missing literal preview for ${literal}`);
  }
  assert.equal(await footerCount(), 0);
  assert.equal(f.server.feedImageRequests, 0);
  await scrollToHeading();
  await capture('rich-feed-1280');
  await resize(520, 650);
  await scrollToHeading();
  assert.equal(await evaluate(`(() => {
    const feed = ${node('turns')}, composer = document.querySelector('.composer');
    return feed.scrollWidth <= feed.clientWidth && feed.getBoundingClientRect().bottom <= composer.getBoundingClientRect().top &&
      composer.getBoundingClientRect().bottom <= innerHeight &&
      ['attach-png','policy-button','model-options-trigger','send-prompt'].every(id => {
        const box = document.getElementById(id).getBoundingClientRect();
        return box.height >= 36 && box.width >= 36 && box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
      });
  })()`), true);
  await capture('rich-feed-520');
  await jump();
  await capture('rich-feed-tail-520');

  const release = f.server.holdNextThinkingReply();
  try {
    await send('fixture thinking feed');
    await wait(`document.querySelector(${q(reasoning('running'))})?.textContent === 'Thinking…'`);
    await wait(`${distance} <= 1`);
    assert.equal(await evaluate(`${node('send-prompt')}.hidden && !${node('stop-prompt')}.hidden && ${node('stop-prompt')}.offsetWidth === 36`), true);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 260, y: 200, deltaX: 0, deltaY: -400 });
    await wait(`${distance} > 48 && !${node('jump-reply')}.hidden`);
    await frame();
    const before = await evaluate(`${node('turns')}.scrollTop`);
    release();
    await settled('completed');
    await frame();
    assert.equal(await evaluate(`${node('turns')}.scrollTop`), before);
    assert.equal(await evaluate(`document.querySelectorAll(${q(reasoning('completed'))}).length`), 1);
    assert.equal(await evaluate(`Array.from(document.querySelectorAll('#turns .message-body')).filter(el=>el.textContent === ${q(prose)}).length`), 1);
    await jump();
  } finally { release(); }

  const stopRelease = f.server.holdNextThinkingReply();
  try {
    await send('fixture thinking feed');
    await wait(`!!document.querySelector(${q(reasoning('running'))}) && !${node('stop-prompt')}.disabled`);
    await evaluate(`${node('stop-prompt')}.focus()`);
    await enter();
    await settled('aborted');
    await idle();
    assert.equal(await evaluate(`document.querySelectorAll(${q(reasoning('interrupted'))}).length`), 1);
    assert.equal(await evaluate(`document.querySelector(${q(reasoning('interrupted'))}).textContent`), 'Thinking interrupted');
    assert.equal(await evaluate(`document.activeElement === ${node('prompt-text')}`), true);
  } finally { stopRelease(); }
  assert.equal(await evaluate(`document.body.textContent.includes(${q(privateTrace)}) || JSON.stringify(window.feedEvents).includes(${q(privateTrace)})`), false);
  assert.equal(leaked, false);
  assert.equal(f.server.lastCompletionModel, 'test-reasoning');

  await send('large reply');
  await settled('completed');
  await wait(`${distance} <= 1`);
  const large = await evaluate(`(() => {
    const body = ${node('turns')}.lastElementChild.querySelector('.message-body');
    return [body.textContent.length, body.textContent.startsWith('BEGIN-LARGE:'), body.textContent.endsWith(':END-LARGE'), body.childElementCount];
  })()`);
  assert.deepEqual(large, [LONG_BODY_LENGTH + 'BEGIN-LARGE::END-LARGE'.length, true, true, 0]);
  for (const offset of [48, 49]) {
    await evaluate(`{ const feed = ${node('turns')}; feed.scrollTop = feed.scrollHeight - feed.clientHeight - ${offset}; }`);
    await frame();
    assert.equal(await evaluate(`${node('jump-reply')}.hidden`), offset === 48);
  }
  await evaluate(`${node('turns')}.scrollTop = 0`);
  await jump();
  assert.equal(await footerCount(), 0);
  assert.equal(f.server.feedImageRequests, 0);

  assert.deepEqual(await evaluate(`(() => {
    const node = document.createElement('div');
    function literal(text) {
      window.renderMessageText(node, text);
      return node.childElementCount === 0 && node.textContent === text;
    }
    const budgets = ['x\\n'.repeat(512) + 'last', '*x* '.repeat(2100), '> '.repeat(26) + 'nested'].map(literal);
    const marked = window.marked;
    try {
      window.marked = { lexer() { throw Error('fixture lexer failure'); } };
      return [...budgets, literal('**remain entirely literal**')];
    } finally { window.marked = marked; }
  })()`), [true, true, true, true]);

  const evidence = await evaluate(`(() => {
    const reads = Array.from({length:21}, (_,i) => ({hasOutput:true, update:{name:'read',state:'completed',
      sources:[{kind:'file',target:'/shared.txt'},{kind:'file',target:'/read-'+i+'.txt'}]}}));
    const edits = Array.from({length:21}, (_,i) => ({update:{name:'edit',state:'completed',changesOmitted:true,
      changes:[{path:'/dest-'+i+'.txt'},{path:'/other-'+i+'.txt'}]}}));
    const footer = turnEvidence([...reads, ...edits, {update:{name:'edit',state:'requested',changes:[{path:'/proposal'}]}},
      {update:{name:'bash',state:'completed'}}, {update:{name:'bash',state:'interrupted'}}]);
    return Array.from(footer.children, section => [section.open, section.querySelector('summary').textContent,
      section.querySelector('button').textContent, section.querySelectorAll('button').length,
      section.querySelector('p').textContent]);
  })()`);
  assert.deepEqual(evidence, [
    [false, 'Results · 22', 'edit · Completed · /dest-0.txt (2 shown)', 20, 'More in the activity above'],
    [false, 'Sources · 22', 'File · /shared.txt', 20, 'More in the activity above'],
  ]);

  // Isolate an interleaving the loopback provider cannot schedule: a speculative
  // second message retracts, and an unseen canonical block fits before a known row.
  const projected = await evaluate(`(() => {
    const send = event => applyTurn({generation: owner, ...event});
    send({kind:'delta',messageId:'fixture-order-a',contentIndex:1,text:'will finalize'});
    const kept = ${node('turns')}.lastElementChild;
    send({kind:'delta',messageId:'fixture-order-b',contentIndex:0,text:'speculative only'});
    const retracted = ${node('turns')}.lastElementChild;
    send({kind:'message',messageId:'fixture-order-a',blocks:[
      {role:'thinking',state:'completed',summary:'A **provider summary**',contentIndex:0},
      {role:'assistant',text:'Final prose',contentIndex:1},
      {role:'assistant',text:'Adjacent prose',contentIndex:2},
    ]});
    send({kind:'message',messageId:'fixture-order-b',blocks:[]});
    const summary = kept.previousElementSibling.querySelector('details');
    return [summary.open, summary.querySelector('.message-body strong').textContent,
      kept.querySelector('.message-body').textContent, retracted.isConnected];
  })()`);
  assert.deepEqual(projected, [false, 'provider summary', 'Final prose\nAdjacent prose', false]);
  assert.equal(await evaluate('document.scrollingElement.scrollHeight === document.scrollingElement.clientHeight'), true);
});
