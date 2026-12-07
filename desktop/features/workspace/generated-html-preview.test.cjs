const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, connect, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1' || !omp, timeout: 90000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

test('clicking a saved reply page link opens the selected project website in an isolated preview', options, async t => {
  const fixture = await createResumeFixture(omp);
  let display, window, preview, relativePreview;
  t.after(async () => {
    try { relativePreview?.close(); preview?.close(); }
    finally {
      try { await window?.close(); }
      finally { try { await display?.close(); } finally { await fixture.close(); } }
    }
  });
  const cwd = fixture.project('generated website');
  const website = path.join(cwd, 'output website');
  fs.mkdirSync(website);
  const page = path.join(website, 'index.html');
  fs.writeFileSync(page, '<!doctype html><title>Fixture generated website</title><h1>Verified project page</h1>');
  const personalSite = path.join(cwd, 'personal-site');
  fs.mkdirSync(personalSite);
  fs.writeFileSync(path.join(personalSite, 'index.html'),
    '<!doctype html><title>Fixture relative project page</title><h1>Relative project page</h1>');
  const href = pathToFileURL(page).href;
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  const chat = await fixture.seedChat(cwd, {
    text: `fixture generated website link ${href}`,
    expectedReply: `[View generated site](${href})\n[personal-site/index.html](personal-site/index.html)`,
  });
  display = await privateDisplay(fixture.root, fixture.env);
  const logs = [];
  window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env), OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
  { ...display, cwd, binary: process.env.OMP_DESKTOP_TEST_BINARY }, line => logs.push(line));
  const evaluate = source => window.evaluate(source);
  await until(() => evaluate(`!!${node('#prompt-text')} && !${node('#prompt-text')}.disabled`));
  const group = `#sessions button[data-session-group=${q(cwd)}]`;
  await until(() => evaluate(`!!${node(group)}`));
  if (await evaluate(`${node(group)}.ariaExpanded === 'false'`)) await evaluate(`${node(group)}.click()`);
  await until(() => evaluate(`!!${node(`#sessions button[data-session-id=${q(chat.id)}]`)}`));
  await evaluate(`${node(`#sessions button[data-session-id=${q(chat.id)}]`)}.click()`);
  await until(() => evaluate(`document.querySelectorAll('a.project-html-link').length === 2 &&
    ${node('a.project-html-link')}.textContent === 'View generated site'`));
  assert.notEqual(await evaluate(`getComputedStyle(${node('a.project-html-link')}).color`),
    await evaluate(`getComputedStyle(${node('.message-body')}).color`));
  await evaluate(`${node('a.project-html-link')}.click()`);
  const targets = () => fetch(`http://127.0.0.1:${window.debugPort}/json/list`).then(response => response.json());
  const target = await until(async () => (await targets())
    .find(item => item.type === 'page' && item.url.startsWith('omp-preview://')))
    .catch(async error => {
      const state = await evaluate(`JSON.stringify({ status:${node('a.project-html-link')}.nextElementSibling?.textContent,
        url:${node('a.project-html-link')}.dataset.projectHtmlUrl })`);
      throw new Error(`${error.message}; UI=${state}; logs=${logs.slice(-8).join(' | ')}`);
    });
  preview = await connect(target.webSocketDebuggerUrl);
  await preview.send('Runtime.enable');
  const read = async expression => {
    const { result, exceptionDetails } = await preview.send('Runtime.evaluate', { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.text);
    return result.value;
  };
  await until(() => read(`location.href === ${q(target.url)} && document.readyState === 'complete' && !!document.querySelector('h1')`));
  assert.equal(await read('document.title'), 'Fixture generated website');
  assert.equal(await read('document.querySelector("h1")?.textContent'), 'Verified project page');
  assert.match(target.url, /^omp-preview:\/\/[a-f0-9-]+\/output%20website\/index\.html$/);

  await evaluate(`document.querySelectorAll('a.project-html-link')[1].click()`);
  const relativeTarget = await until(async () => (await targets())
    .find(item => item.type === 'page' && item.url.startsWith('omp-preview://') &&
      item.url.endsWith('/personal-site/index.html')));
  relativePreview = await connect(relativeTarget.webSocketDebuggerUrl);
  await relativePreview.send('Runtime.enable');
  const relativeRead = async expression => {
    const { result, exceptionDetails } = await relativePreview.send('Runtime.evaluate', { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.text);
    return result.value;
  };
  await until(() => relativeRead(`location.href === ${q(relativeTarget.url)} && document.readyState === 'complete' && !!document.querySelector('h1')`));
  assert.equal(await relativeRead('document.title'), 'Fixture relative project page');
  assert.equal(await relativeRead('document.querySelector("h1")?.textContent'), 'Relative project page');
});
