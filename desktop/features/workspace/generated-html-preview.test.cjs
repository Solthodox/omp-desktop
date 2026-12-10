const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1' || !omp, timeout: 90000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

test('HTML links use the fixture browser and remain scoped to the selected project', options, async t => {
  const fixture = await createResumeFixture(omp);
  let display, window;
  t.after(async () => {
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { await fixture.close(); } }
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
  const assets = path.join(personalSite, 'assets');
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(assets, 'readme.txt'), 'Fixture asset directory');
  const href = pathToFileURL(page).href;
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  const chat = await fixture.seedChat(cwd, {
    text: `fixture generated website link ${href}`,
    expectedReply: `[View generated site](${href})\n[personal-site/index.html](personal-site/index.html)\n[Outside page](file:///outside.html)\nFolder path personal-site/assets and \`personal-site\`\n[Assets](personal-site/assets/)`,
  });
  const browserLog = path.join(fixture.root, 'browser.jsonl');
  display = await privateDisplay(fixture.root, fixture.env);
  const cliEnv = pinnedCliEnvironment(fixture.root, omp, fixture.env);
  window = await fixtureWindow({ ...cliEnv, OMP_DESKTOP_TEST_BROWSER_CAPTURE: browserLog,
    OMP_PROFILE: 'qa', DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
  { ...display, cwd, binary: process.env.OMP_DESKTOP_TEST_BINARY,
    entrypoint: path.resolve(__dirname, '../../test/helpers/browser-fixture-main.cjs') });
  const evaluate = source => window.evaluate(source);
  await until(() => evaluate(`!!${node('#prompt-text')} && !${node('#prompt-text')}.disabled`));
  const group = `#sessions button[data-session-group=${q(cwd)}]`;
  await until(() => evaluate(`!!${node(group)}`));
  if (await evaluate(`${node(group)}.ariaExpanded === 'false'`)) await evaluate(`${node(group)}.click()`);
  const row = `#sessions button[data-session-id=${q(chat.id)}]`;
  await until(() => evaluate(`!!${node(row)}`));
  await evaluate(`${node(row)}.click()`);
  await until(() => evaluate(`document.querySelectorAll('a.project-html-link').length === 3 &&
    document.querySelectorAll('a.project-directory-link').length === 3 &&
    ${node('a.project-html-link')}.textContent === 'View generated site'`));
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('a.project-directory-link'), a => a.textContent)`),
    ['personal-site/assets', 'personal-site', 'Assets']);
  assert.equal(await evaluate(`!!document.querySelector('a.project-html-link .site-favicon svg')`), true);
  assert.notEqual(await evaluate(`getComputedStyle(${node('a.project-html-link')}).color`),
    await evaluate(`getComputedStyle(${node('.message-body')}).color`));
  await evaluate(`${node('a.project-directory-link')}.click()`);
  await until(() => evaluate(`${node('#files-location')}.textContent.includes('personal-site/assets') &&
    ${node('#workspace-tablist #tab-files')}.ariaSelected === 'true'`));
  await evaluate(`${node('a.project-html-link')}.click()`);
  await until(() => fs.existsSync(browserLog) && fs.readFileSync(browserLog, 'utf8').trim().split('\n').length === 1)
    .catch(async error => {
      const state = await evaluate(`JSON.stringify({ html:${node('a.project-html-link')}.outerHTML,
        status:${node('a.project-html-link')}.nextElementSibling?.textContent,
        scope:typeof selected === 'undefined' ? null : selected?.handle })`);
      throw new Error(`${error.message}; fixture UI=${state}`);
    });
  let opened = fs.readFileSync(browserLog, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(opened[0].status, 200);
  assert.match(opened[0].body, /Verified project page/);
  await evaluate(`${node('a.project-html-link:nth-of-type(2)')}.click()`);
  await until(() => fs.readFileSync(browserLog, 'utf8').trim().split('\n').length === 2);
  opened = fs.readFileSync(browserLog, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(opened[1].status, 200);
  assert.match(opened[1].body, /Relative project page/);
  await evaluate(`${node('a.project-html-link:nth-of-type(3)')}.click()`);
  await until(() => evaluate(`${node('a.project-html-link:nth-of-type(3)')}.nextElementSibling?.textContent.includes('Only existing')`));
  assert.equal(fs.readFileSync(browserLog, 'utf8').trim().split('\n').length, 2);
});
