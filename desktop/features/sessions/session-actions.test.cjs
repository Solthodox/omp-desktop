const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const enabled = process.platform === 'linux' && process.env.OMP_DESKTOP_UI_TEST === '1' && omp;
const q = JSON.stringify;
const group = cwd => `[data-session-group=${q(cwd)}]`;
const row = id => `[data-session-id=${q(id)}]`;

test('navigator archives and deletes only confirmed chat or workspace histories and omits the temporary root',
  { skip: !enabled, timeout: 120000 }, async t => {
    const f = await createResumeFixture(omp);
    let display, win;
    t.after(async () => { try { await win?.close(); } finally { try { await display?.close(); } finally { await f.close(); } } });
    const north = f.project('north'), south = f.project('south'), nested = path.join(f.env.TMPDIR, 'project');
    fs.mkdirSync(nested);
    const seed = (cwd, title) => f.seedChat(cwd, { text: title, title });
    const a = await seed(north, 'Archive one'), b = await seed(north, 'Delete one');
    const c = await seed(north, 'Archive team'), d = await seed(north, 'Archive another');
    const e = await seed(south, 'Delete team'), g = await seed(south, 'Delete another');
    const hidden = await seed(f.env.TMPDIR, 'Internal'), visible = await seed(nested, 'Nested project');
    const marker = path.join(north, 'keep.txt');
    fs.writeFileSync(marker, 'project files are not session history');
    display = await privateDisplay(f.root, f.env);
    win = await fixtureWindow({ ...f.env, PATH: `${path.dirname(omp)}:${f.env.PATH}`, OMP_PROFILE: 'qa',
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
    { ...display, cwd: f.project('launch'), binary: process.env.OMP_DESKTOP_TEST_BINARY });
    const { evaluate } = win;
    const node = s => `document.querySelector(${q(s)})`;
    const present = s => evaluate(`Boolean(${node(s)})`);
    const click = async s => {
      await until(() => evaluate(`${node(s)}?.checkVisibility() && !${node(s)}.disabled`));
      await evaluate(`${node(s)}.click()`);
    };
    await until(() => present(group(nested)));
    assert.equal(await present(group(f.env.TMPDIR)), false);
    assert.equal(await present('#inspect-session-file'), false);
    await click(group(north));
    async function choose(selector, action, confirm) {
      await click(`${selector} + .row-actions`);
      await click(`#session-actions [data-action=${action}]`);
      const verb = action === 'archive' ? 'Archive' : 'Delete';
      await display.button(win.pid, `${verb} saved chats`, confirm ? verb : 'Cancel');
      await until(() => evaluate(`!${node('#refresh-sessions')}.disabled`), 20000);
      if (confirm) assert.equal(await present(selector), false, await evaluate(`${node('#management-status')}.textContent`));
    }
    await choose(row(b.id), 'delete', false);
    assert.ok(fs.existsSync(b.file));
    await choose(row(a.id), 'archive', true);
    assert.ok(fs.existsSync(b.file));
    await choose(row(b.id), 'delete', true);
    await choose(group(north), 'archive', false);
    assert.ok(fs.existsSync(c.file) && fs.existsSync(d.file));
    await choose(group(north), 'archive', true);
    assert.ok(fs.existsSync(e.file) && fs.existsSync(g.file));
    await choose(group(south), 'delete', true);
    for (const chat of [a, b, c, d, e, g]) assert.equal(fs.existsSync(chat.file), false);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'project files are not session history');
    assert.ok(fs.existsSync(hidden.file) && fs.existsSync(visible.file));
    assert.equal(await present(group(nested)), true);
  });
