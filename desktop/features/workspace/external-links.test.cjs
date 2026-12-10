const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1' || !omp, timeout: 60000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;
const reply = '- [The Horse](https://example.test/horse)\n- Plain https://example.test/plain.\n\n' +
  '`https://code.example/test`\n\n```txt\nhttps://fenced.example/test\n```\n\n' +
  '<em>https://html.example/test</em>\n\n[unsafe](javascript:alert(1))\n\n**Size comparison**\n\n' +
  '| Audit | Footprint | In-scope source | Code type |\n|---|---:|---|---|\n' +
  '| **Site** | 548 KB | `SCOPE.md` | *HTML* |\n| App | 2 GB | 4 \\| 5 | ~~retired~~ |\n\n- Parent\n  - Child';

test('HTTP links render with site badges and open externally only on click; code and unsafe links stay inert', options, async t => {
  const fixture = await createResumeFixture(omp);
  let display, window;
  t.after(async () => {
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { await fixture.close(); } }
  });
  const cwd = fixture.project('links');
  const chat = await fixture.seedChat(cwd, { text: 'fixture links', expectedReply: reply });
  const trace = path.join(fixture.root, 'opened-urls.txt'), browser = path.join(fixture.root, 'browser-fixture.sh');
  const opener = '#!/bin/sh\nprintf "%s\\n" "$@" >> "$LINK_TRACE"\n';
  fs.writeFileSync(browser, opener, { mode: 0o700 });
  const bin = path.join(fixture.root, 'open-bin');
  fs.mkdirSync(bin);
  for (const name of ['xdg-open', 'gio']) fs.writeFileSync(path.join(bin, name), opener, { mode: 0o700 });
  fixture.env.BROWSER = browser;
  fixture.env.LINK_TRACE = trace;
  fixture.env.PATH = `${bin}:${fixture.env.PATH}`;
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  display = await privateDisplay(fixture.root, fixture.env);
  window = await fixtureWindow({ ...fixture.env, PATH: `${path.dirname(omp)}:${fixture.env.PATH}`, OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd });
  const evaluate = source => window.evaluate(source);
  await until(() => evaluate(`!!${node('#prompt-text')} && !${node('#prompt-text')}.disabled`));
  const group = `#sessions button[data-session-group=${q(cwd)}]`;
  await until(() => evaluate(`!!${node(group)}`));
  if (await evaluate(`${node(group)}.ariaExpanded === 'false'`)) await evaluate(`${node(group)}.click()`);
  await until(() => evaluate(`!!${node(`#sessions button[data-session-id=${q(chat.id)}]`)}`));
  await evaluate(`${node(`#sessions button[data-session-id=${q(chat.id)}]`)}.click()`);
  await until(() => evaluate(`document.querySelectorAll('#turns .message-body a.chat-link').length === 2`));
  const links = await evaluate(`Array.from(document.querySelectorAll('#turns .message-body a.chat-link'), a =>
    ({href:a.href,label:a.querySelector('.chat-link-label').textContent,
      globe:!!a.querySelector('.site-favicon svg'),color:getComputedStyle(a).color,
      icon:!!a.querySelector('.site-favicon img')}))`);
  assert.deepEqual(links.map(link => [link.href, link.label]), [
    ['https://example.test/horse', 'The Horse'], ['https://example.test/plain', 'https://example.test/plain'],
  ]);
  assert.ok(links.every(link => link.globe && !link.icon && link.color !== 'rgb(241, 240, 237)'),
    'a local globe precedes the click; no remote icon was prefetched');
  assert.equal(await evaluate(`document.querySelectorAll('#turns code a, #turns pre a').length`), 0);
  assert.equal(await evaluate(`${node('#turns li[data-role=assistant] .message-body')}.textContent.includes('[unsafe](javascript:alert(1))')`), true);
  assert.equal(await evaluate(`${node('#turns li[data-role=assistant] .message-body')}.textContent.includes('<em>https://html.example/test</em>')`), true);
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#turns table tr'), row =>
    [...row.cells].map(cell => cell.textContent))`), [
    ['Audit', 'Footprint', 'In-scope source', 'Code type'],
    ['Site', '548 KB', 'SCOPE.md', 'HTML'], ['App', '2 GB', '4 | 5', 'retired'],
  ]);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('#turns tbody td:nth-child(2)')).textAlign`), 'right');
  for (const [selector, value] of [['td strong', 'Site'], ['td code', 'SCOPE.md'], ['td em', 'HTML'],
    ['td del', 'retired'], ['ul ul li', 'Child']]) {
    assert.equal(await evaluate(`${node('#turns ' + selector)}.textContent`), value);
  }
  if (process.env.OMP_DESKTOP_LINK_SCREENSHOT) {
    const { data } = await window.cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(process.env.OMP_DESKTOP_LINK_SCREENSHOT, Buffer.from(data, 'base64'));
  }
  await evaluate(`document.querySelector('#turns .message-body a.chat-link').click()`);
  await until(() => evaluate(`Boolean(${node('#tab-browser')}?.checkVisibility() && ${node('#workspace-browser-url')}.value === 'https://example.test/horse')`));
  await until(() => evaluate(`!${node('#workspace-browser-external')}.disabled`));
  await evaluate(`${node('#workspace-browser-external')}.click()`);
  await until(() => fs.existsSync(trace) && fs.readFileSync(trace, 'utf8').includes('https://example.test/horse')).catch(async error => {
    throw new Error(`${error.message}: ${await evaluate(`JSON.stringify({
      status:document.querySelector('.chat-link-status')?.textContent,
      href:document.querySelector('a.chat-link')?.href,
      browser:document.querySelector('a.chat-link')?.dataset.externalUrl
    })`)}`);
  });
  assert.equal(await evaluate(`document.querySelectorAll('#turns .message-body .site-favicon img').length`), 0,
    'a reserved test domain has no favicon network request');
});
