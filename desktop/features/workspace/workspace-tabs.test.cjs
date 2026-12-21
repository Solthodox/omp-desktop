const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 90000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

async function fixture(t, prepare) {
  const f = await createResumeFixture(omp);
  await fs.appendFile(path.join(f.agent, 'config.yml'), 'setupVersion: 3\n');
  let display, window;
  t.after(async () => {
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { await f.close(); } }
  });
  const cwd = f.project('tabs');
  await prepare?.(cwd, f.env);
  display = await privateDisplay(f.root, f.env);
  window = await fixtureWindow({ ...f.env, PATH: `${path.dirname(omp)}:${f.env.PATH}`, OMP_PROFILE: 'qa', SHELL: '/bin/bash',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
    { ...display, cwd });
  const evaluate = window.evaluate;
  const present = selector => until(() => evaluate(`Boolean(${node(selector)}?.checkVisibility() && !${node(selector)}.disabled)`));
  const click = async selector => {
    await present(selector);
    const { x, y } = await evaluate(`(() => { const element = ${node(selector)};
      element.scrollIntoView({block:'nearest',inline:'nearest'}); const r = element.getBoundingClientRect();
      return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
    await window.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await window.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  const key = async (selector, key) => {
    await present(selector);
    await evaluate(`${node(selector)}.focus()`);
    const fields = { key, code: key,
      windowsVirtualKeyCode: ({ ArrowLeft: 37, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, Delete: 46, Enter: 13 })[key] };
    await window.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...fields });
    if (key === 'Enter') await window.cdp.send('Input.dispatchKeyEvent', { type: 'char', ...fields, text: '\r' });
    await window.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...fields });
  };
  await present('#prompt-text');
  await present('[data-workspace-tool="git"]');
  return { ...window, evaluate, click, key, completionCalls: f.server.completionCalls,
    native: (title, label, press) => display.button(window.pid, title, label, press) };
}

test('workspace tabs are lazy, singleton, keyboard-operable and closable in both rail layouts', options, async t => {
  const ui = await fixture(t);
  const ids = () => ui.evaluate(`Array.from(document.querySelectorAll('#workspace-tablist [role=tab]'), tab => tab.id)`);
  const selected = () => ui.evaluate(`document.querySelector('#workspace-tablist [role=tab][aria-selected=true]')?.id`);
  const open = async tool => {
    if (await selected() !== 'tab-new') await ui.click('#workspace-new-tab');
    await ui.click(`[data-workspace-tool=${q(tool)}]`);
  };
  const closeButton = tool => `#workspace-tablist button[aria-label=${q(`Close ${tool[0].toUpperCase()}${tool.slice(1)}`)}]`;

  assert.equal(await ui.evaluate(`${node('#workspace-tablist')}?.getAttribute('role')`), 'tablist');
  assert.deepEqual(await ids(), ['tab-new']);
  assert.deepEqual(await ui.evaluate(`Array.from(document.querySelectorAll('[data-workspace-tool]'), b => b.dataset.workspaceTool)`),
    ['git', 'changes', 'files', 'autoresearch', 'subagents', 'terminal', 'browser', 'llama', 'audit', 'side-chat']);
  assert.equal(await ui.evaluate(`${node('#workspace-new-tab')}.getAttribute('aria-label')`), 'New workspace tab');
  assert.equal(ui.completionCalls, 0, 'painting the chooser must not invoke the model');
  const initialTargets = await (await fetch(`http://127.0.0.1:${ui.debugPort}/json/list`)).json();
  assert.equal(initialTargets.some(target => target.type === 'page' && target.url.split('?')[0].endsWith('/terminal.html')), false,
    'painting the chooser must not create a terminal target');

  // Open in a non-default order, then repeat choices to ensure singleton tabs focus rather than duplicate.
  await open('files'); await open('terminal'); await open('subagents'); await open('git');
  assert.deepEqual(await ids(), ['tab-files', 'tab-terminal', 'tab-subagents', 'tab-git']);
  assert.equal(await selected(), 'tab-git');
  assert.equal(await ui.evaluate(`document.querySelectorAll('#workspace-tablist [role=tab][tabindex="0"]').length`), 1);

  // + is a singleton chooser slot and replacing it with an already-open tool does not duplicate it.
  await ui.click('#workspace-new-tab');
  assert.deepEqual(await ids(), ['tab-files', 'tab-terminal', 'tab-subagents', 'tab-git', 'tab-new']);
  await ui.click('#workspace-new-tab');
  assert.equal((await ids()).filter(id => id === 'tab-new').length, 1);
  assert.equal(await ui.evaluate(`${node('[data-workspace-tool="git"] .workspace-choice-open')}.hidden`), false);
  await open('git');
  assert.deepEqual(await ids(), ['tab-files', 'tab-terminal', 'tab-subagents', 'tab-git']);
  assert.equal(await selected(), 'tab-git');

  await ui.key('#tab-git', 'ArrowRight');
  assert.equal(await ui.evaluate('document.activeElement.id'), 'tab-files');
  assert.equal(await selected(), 'tab-files');
  await ui.key('#tab-files', 'Home');
  assert.equal(await selected(), 'tab-files');
  await ui.key('#tab-files', 'End');
  assert.equal(await selected(), 'tab-git');

  // Deleting a focused background tab leaves the current selection in place.
  await ui.key('#tab-terminal', 'Delete');
  await ui.native('Close terminal', 'Close terminal');
  await until(async () => !(await ids()).includes('tab-terminal'));
  assert.deepEqual(await ids(), ['tab-files', 'tab-subagents', 'tab-git']);
  await ui.click(closeButton('subagents'));
  assert.deepEqual(await ids(), ['tab-files', 'tab-git']);
  assert.equal(await selected(), 'tab-git');
  await ui.click(closeButton('git'));
  await ui.click(closeButton('files'));
  assert.deepEqual(await ids(), ['tab-new']);
  assert.equal(await selected(), 'tab-new');

  await open('files'); await open('terminal'); await open('git');
  await ui.click('#tab-files');
  await ui.click(closeButton('files'));
  assert.deepEqual(await ids(), ['tab-terminal', 'tab-git']);
  assert.equal(await selected(), 'tab-terminal', 'closing an active tab selects its right-hand neighbor');
  await ui.click(closeButton('terminal'));
  await ui.native('Close terminal', 'Close terminal');
  await until(async () => !(await ids()).includes('tab-terminal'));
  assert.equal(await selected(), 'tab-git');
  await ui.click(closeButton('git'));
  assert.deepEqual(await ids(), ['tab-new']);

  // Exercise the same tab controller in the compact full-width rail, then restore desktop sizing.
  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 580, height: 640, deviceScaleFactor: 1, mobile: false });
  await until(() => ui.evaluate(`${node('#workspace-rail')}.getBoundingClientRect().width === 0`));
  await ui.click('#toggle-workspace');
  await until(() => ui.evaluate(`${node('#workspace-rail')}.getBoundingClientRect().width === 580`));
  await open('files'); await open('git');
  await ui.key('#tab-git', 'ArrowLeft');
  assert.equal(await selected(), 'tab-files');
  assert.equal(await ui.evaluate(`${node('#files-panel')}.checkVisibility()`), true);
  await open('terminal');
  await until(() => ui.evaluate(`${node('#workspace-terminal-status')}.textContent === 'Shell running'`));
  await ui.click(closeButton('terminal'));
  await ui.native('Close terminal', 'Close terminal');
  await until(async () => !(await ids()).includes('tab-terminal'));
  await ui.click(closeButton('files'));
  await ui.click(closeButton('git'));
  assert.deepEqual(await ids(), ['tab-new']);
  await ui.cdp.send('Emulation.clearDeviceMetricsOverride');
});

test('activity changes navigate to Git and Side chat keeps the workspace tab chooser accessible', options, async t => {
  const ui = await fixture(t, async (cwd, env) => {
    const git = (...args) => execFileSync('git', args, { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'pipe' });
    git('init', '-b', 'fixture');
    await fs.writeFile(path.join(cwd, 'changed.txt'), 'old\n');
    git('add', 'changed.txt');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture');
    await fs.writeFile(path.join(cwd, 'changed.txt'), 'new\nextra\n');
  });
  const read = ui.evaluate;
  const capture = async width => {
    const directory = process.env.OMP_DESKTOP_ACTIVITY_SCREENSHOTS;
    if (!directory || !path.isAbsolute(directory)) return;
    const { data } = await ui.cdp.send('Page.captureScreenshot', { format: 'png' });
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'activity-' + width + '.png'), Buffer.from(data, 'base64'));
  };
  const resize = width => ui.cdp.send('Emulation.setDeviceMetricsOverride',
    { width, height: 850, deviceScaleFactor: 1, mobile: false });
  await resize(1572);
  await until(() => read('!sendPrompt.hidden && !promptText.disabled'));
  await read(`promptText.value = 'fixture links';
    promptText.dispatchEvent(new Event('input', { bubbles: true }));
    `);
  await ui.click('#send-prompt');
  await until(() => read('turns.querySelector("[data-role=assistant]") && !turnBusy')).catch(async error => {
    throw new Error(error.message + ' ' + await read('JSON.stringify({turnBusy, status:turnStatus.textContent, connection:connectionStatus.textContent, connected, identityBlocked})'));
  });
  if (await read('workspaceOpen')) await ui.click('#toggle-workspace');
  await until(() => read('document.querySelector("#activity-changes")?.checkVisibility()'));
  assert.equal(await read('document.querySelector("#activity-changes .activity-added").textContent'), '+2');
  assert.equal(await read('document.querySelector("#activity-changes .activity-removed").textContent'), '-1');
  assert.equal(await read(`(() => {
    const card = document.querySelector('#activity-popover').getBoundingClientRect();
    const message = turns.querySelector('[data-role=assistant]').getBoundingClientRect();
    return card.width === 300 && message.right <= card.left;
  })()`), true);
  const sources = '#activity-summary details[data-section="sources"]';
  const results = '#activity-summary details[data-section="results"]';
  await ui.click(sources + ' summary');
  await ui.click(sources + ' button');
  assert.ok(await read('turns.contains(document.activeElement) && document.activeElement.matches("a.chat-link")'));
  await ui.click(results + ' summary');
  await ui.click(results + ' button');
  assert.ok(await read('turns.contains(document.activeElement) && document.activeElement.dataset.role === "assistant"'));
  await capture(1572);
  await ui.click('#activity-changes');
  await until(() => read('document.querySelector("#tab-git")?.getAttribute("aria-selected") === "true"'));
  await ui.click('#workspace-new-tab');
  await ui.click('[data-workspace-tool="side-chat"]');
  assert.equal(await read('document.querySelector("#side-chat-new-topic").textContent.trim()'), 'New topic');
  await ui.click('#workspace-new-tab');
  assert.equal(await read('document.querySelector("#tab-new").getAttribute("aria-selected")'), 'true');
  await ui.click('#toggle-workspace');

  for (const width of [960, 560]) {
    await resize(width);
    await ui.click('#activity-trigger');
    await until(() => read('document.querySelector("#activity-popover").checkVisibility()'));
    await capture(width);
    await read('document.querySelector("#activity-popover").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
    assert.equal(await read('document.activeElement.id'), 'activity-trigger');
    assert.equal(await read('document.querySelector("#activity-popover").hidden'), true);
  }
});

test('review preserves the diff while opening a numbered file and resolves verified chat references', options, async t => {
  const ui = await fixture(t, async (cwd, env) => {
    const git = (...args) => execFileSync('git', args, { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: '1' } });
    const target = path.join(cwd, 'changed.txt');
    const original = Array.from({ length: 32 }, (_, index) => 'line ' + (index + 1)).join('\n') + '\n';
    git('init', '-b', 'fixture');
    await fs.writeFile(target, original);
    await fs.writeFile(path.join(cwd, 'another.txt'), 'untouched\n');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture');
    const staged = original.replace('line 9\n', 'stage replacement\n').replace('line 26\n', 'second replacement\n');
    await fs.writeFile(target, staged);
    git('add', 'changed.txt');
    await fs.writeFile(target, 'inserted before staged hunk\n' + staged);
    await fs.writeFile(path.join(cwd, 'another.txt'), 'unstaged\n');
  });
  const read = ui.evaluate;
  const capture = async name => {
    const directory = process.env.OMP_DESKTOP_REVIEW_SCREENSHOTS;
    if (!directory || !path.isAbsolute(directory)) return;
    const { data } = await ui.cdp.send('Page.captureScreenshot', { format: 'png' });
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, name + '.png'), Buffer.from(data, 'base64'));
  };
  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  await until(() => read('!sendPrompt.hidden && !promptText.disabled'));
  await read(`promptText.value = 'fixture changes review';
    promptText.dispatchEvent(new Event('input', { bubbles: true }));`);
  await ui.click('#send-prompt');
  await until(() => read('turns.querySelector(".project-file-link") && !turnBusy'));
  if (await read('workspaceOpen')) await ui.click('#toggle-workspace');
  await ui.click('#activity-changes');
  await read('document.querySelector(".workspace-layout").style.setProperty("--inspector-width", "640px")');
  const another = '#git-files [data-path="another.txt"]', changed = '#git-files [data-path="changed.txt"]';
  await ui.key(another, 'ArrowDown');
  assert.equal(await read('document.activeElement.dataset.path'), 'changed.txt');
  await ui.key(changed, 'Enter');
  await until(() => read('document.querySelector("#git-staged").textContent.includes("stage replacement")'));
  assert.equal(await read('document.querySelector("#git-layer").value'), 'staged');
  assert.equal(await read(`document.querySelector('#git-staged .diff-add button').dataset.number`), '9');
  await read(`document.querySelector('#git-layout').value='split';
    document.querySelector('#git-layout').dispatchEvent(new Event('change', { bubbles: true }));`);
  assert.equal(await read(`(() => {
    const row = document.querySelector('#git-staged .diff-add').closest('.diff-split-row');
    return row.firstElementChild.textContent === 'line 9' &&
      row.lastElementChild.textContent === 'stage replacement';
  })()`), true);
  await read(`document.querySelector('#git-hunk').value='1';
    document.querySelector('#git-hunk').dispatchEvent(new Event('change', { bubbles: true }));`);
  assert.ok(await read('document.querySelector("#git-staged").scrollTop > 0'));
  await capture('split-diff');
  await ui.click('#git-open-file');
  await until(() => read('document.querySelector("#file-text .file-line-target")?.dataset.line === "27"'));
  assert.match(await read('document.querySelector("#file-text .file-line-target").textContent'), /second replacement/);
  await read(`document.querySelector('#file-search').value='line 3';
    document.querySelector('#file-search').dispatchEvent(new Event('input', { bubbles: true }));`);
  assert.match(await read('document.querySelector(".file-line-match").textContent'), /line 3/);
  await capture('full-file');
  await ui.click('#file-back-to-changes');
  assert.equal(await read('document.querySelector("#git-layout").value'), 'split');
  assert.equal(await read('document.querySelector("#git-hunk").value'), '1');
  await ui.click('#refresh-git');
  await until(() => read('!document.querySelector("#refresh-git").disabled'));
  assert.equal(await read('document.querySelector("#git-file").textContent'), 'changed.txt');
  await read(`document.querySelector('#git-layer').value='unstaged';
    document.querySelector('#git-layer').dispatchEvent(new Event('change', { bubbles: true }));`);
  assert.match(await read('document.querySelector("#git-unstaged").textContent'), /inserted before staged hunk/);
  assert.equal(await read('document.querySelector("#git-staged").checkVisibility()'), false);

  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 440, height: 700, deviceScaleFactor: 1, mobile: false });
  await until(() => read('innerWidth === 440 && workspaceToggle.ariaExpanded === "false"'));
  await ui.click('#toggle-workspace');
  await ui.key('#git-back', 'Enter');
  await until(() => read('document.activeElement.dataset.path === "changed.txt" && !document.querySelector("#git-preview").checkVisibility()'))
    .catch(async error => { throw new Error(error.message + ' ' + await read('JSON.stringify({ focus:document.activeElement.outerHTML.slice(0, 200), width:innerWidth, preview:document.querySelector("#git-panel").dataset.reading, scope:workspaceScope })')); });
  await ui.key('#toggle-workspace', 'Enter');
  await until(() => read('workspaceToggle.ariaExpanded === "false" && document.querySelector("#turns .project-file-link")?.checkVisibility()'))
    .catch(async error => { throw new Error(error.message + ' ' + await read('JSON.stringify({workspace:workspaceToggle.ariaExpanded, sessions:document.querySelector("#toggle-sessions").ariaExpanded, links:turns.querySelectorAll(".project-file-link").length, visible:turns.checkVisibility()})')); });
  await ui.key('#turns .project-file-link', 'Enter');
  await until(() => read('document.querySelector("#file-text .file-line-target")?.dataset.line === "10"'));
  await ui.key('#files-back', 'Enter');
  assert.equal(await read('document.querySelector("#file-preview").checkVisibility()'), false);
  await until(() => read('document.activeElement.dataset.path === "changed.txt"'))
    .catch(async error => { throw new Error(error.message + ' ' + await read('JSON.stringify({focus:document.activeElement.outerHTML.slice(0, 250), list:document.querySelector("#files-list").innerHTML.slice(0,800), shown:document.querySelector("#files-list").checkVisibility(), layout:workspaceToggle.ariaExpanded})')); });
});

test('autoresearch journal opens without creating an OMP experiment', options, async t => {
  const ui = await fixture(t);
  await ui.evaluate(`promptText.value = 'desktop round trip'; promptText.dispatchEvent(new Event('input', { bubbles: true }));`);
  await ui.click('#send-prompt');
  await until(() => ui.evaluate('turns.querySelector("[data-role=assistant]") && !turnBusy'));
  const calls = ui.completionCalls;
  await ui.click('[data-workspace-tool="autoresearch"]');
  await until(() => ui.evaluate('document.querySelector("#autoresearch-panel [role=status]").textContent.includes("No experiments")'));
  assert.match(await ui.evaluate('document.querySelector("#autoresearch-panel [role=status]").textContent'), /No experiments/);
  assert.equal(await ui.evaluate('document.querySelector("#autoresearch-panel").checkVisibility()'), true);
  assert.equal(ui.completionCalls, calls);
});

test('autoresearch reviews recorded results and logs with keyboard and narrow Back navigation', options, async t => {
  const ui = await fixture(t, async (cwd, env) => {
    const storage = path.join(cwd, 'experiment-storage');
    await fs.mkdir(storage);
    env.OMP_AUTORESEARCH_DB_DIR = storage;
    const key = '--' + cwd.replace(/^\//, '').replaceAll('/', '-') + '--';
    execFileSync('python3', ['-c', `import sqlite3,sys
c=sqlite3.connect(sys.argv[1])
c.executescript("""PRAGMA user_version=1;
CREATE TABLE sessions(id INTEGER PRIMARY KEY,name,goal,branch,primary_metric,metric_unit,direction,current_segment,max_iterations,notes,closed_at,baseline_commit);
INSERT INTO sessions VALUES(1,'Fixture optimization','Optimize fixture',NULL,'latency','ms','lower',0,3,'Recorded notes',NULL,NULL);
CREATE TABLE runs(id INTEGER PRIMARY KEY,session_id,segment,started_at,completed_at,duration_ms,exit_code,timed_out,status,description,metric,parsed_primary,commit_hash,flagged,flagged_reason,abandoned_at,log_path);
INSERT INTO runs VALUES(1,1,0,100,200,100,0,0,'keep','Baseline implementation',10,10,NULL,0,NULL,NULL,'/outside/refused');
INSERT INTO runs VALUES(2,1,0,200,300,100,0,0,'discard','Alternative loop',12,12,NULL,0,NULL,NULL,'/outside/refused');""")
c.commit();c.close()`, path.join(storage, key + '.db')]);
  });
  await ui.evaluate(`promptText.value = 'desktop round trip'; promptText.dispatchEvent(new Event('input', { bubbles: true }));`);
  await ui.click('#send-prompt');
  await until(() => ui.evaluate('turns.querySelector("[data-role=assistant]") && !turnBusy'));
  await ui.click('[data-workspace-tool="autoresearch"]');
  await until(() => ui.evaluate('document.querySelector("#autoresearch-panel ol").textContent.includes("Alternative loop")'));
  await ui.click('#autoresearch-panel ol li:nth-child(2) button');
  await until(() => ui.evaluate('document.querySelector("#autoresearch-panel article").textContent.includes("Log unavailable")'));
  assert.match(await ui.evaluate('document.querySelector("#autoresearch-panel article").textContent'), /Alternative loop/);
  assert.equal(await ui.evaluate('document.querySelectorAll(".research-trend circle").length'), 2);
  const captures = process.env.OMP_DESKTOP_RESEARCH_SCREENSHOTS;
  if (captures && path.isAbsolute(captures)) {
    await fs.mkdir(captures, { recursive: true });
    const { data } = await ui.cdp.send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(path.join(captures, 'autoresearch-journal.png'), Buffer.from(data, 'base64'));
  }
  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 560, height: 850, deviceScaleFactor: 1, mobile: false });
  await until(() => ui.evaluate('innerWidth === 560'));
  if (!await ui.evaluate('document.querySelector("#autoresearch-panel").checkVisibility()')) await ui.click('#toggle-workspace');
  await ui.key('#autoresearch-panel [data-back]', 'Enter');
  await until(() => ui.evaluate('document.activeElement.closest("ol")?.getAttribute("aria-label") === "Iterations"'));
  assert.equal(await ui.evaluate('document.activeElement.closest("ol")?.getAttribute("aria-label")'), 'Iterations');
  await ui.cdp.send('Emulation.clearDeviceMetricsOverride');
});

test('Files renders safe Markdown and offline syntax, and collapse preserves the active reader', options, async t => {
  const markdown = [
    '# Architecture', '', 'A **read-only** guide with *emphasis* and \x60inline code\x60.', '',
    '> Boundary: local project.', '', '- [x] Ready', '- [ ] Pending', '',
    '| Part | Role |', '| --- | --- |', '| Renderer | Read only |', '',
    '~~~solidity', 'contract Reader { function answer() public pure returns (uint) { return 42; } }', '~~~', '',
    '[Local contract](src/Reader.sol)', '', '[External site](https://example.invalid/preview-link)', '',
    '[Unsafe address](javascript:document.body.remove())', '', '![Hidden remote image](https://example.invalid/preview-pixel.png)', '',
    '<img src="https://example.invalid/raw.png" onerror="window.badFilePreview=true">',
    '<script>window.badFilePreview=true</script>', '', '---', '',
    ...Array.from({length: 45}, (_, i) => 'Scrollable paragraph ' + i + '.\n'),
  ].join('\n');
  const contract = [
    'pragma solidity ^0.8.0;', '// Source only', 'contract Reader {',
    '  function answer() public pure returns (uint) { return 42; }',
    '  // LONG: ' + 'x'.repeat(800), '}',
    ...Array.from({length: 1400}, (_, i) => '// sample line ' + i + (i === 1266 ? ' PAGED_MATCH' : '')),
  ].join('\n');
  const ui = await fixture(t, async cwd => {
    await fs.mkdir(path.join(cwd, 'src'));
    await fs.writeFile(path.join(cwd, 'architecture.md'), markdown);
    await fs.writeFile(path.join(cwd, 'src/Reader.sol'), contract);
    await fs.writeFile(path.join(cwd, 'large.js'), 'const plain = 42;\n' + '// keep plain\n'.repeat(20000));
  });
  const read = ui.evaluate;
  const wait = (selector, expression = 'checkVisibility()') => until(() => read(node(selector) + '?.' + expression));
  const size = width => ui.cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
  const entry = file => '#files-list [data-path=' + q(file) + ']';
  const search = async value => read(node('#file-search') + '.value=' + q(value) + ';' + node('#file-search') + ".dispatchEvent(new Event('input',{bubbles:true}))");
  const width = selector => read(node(selector) + '.getBoundingClientRect().width');
  const capture = async name => {
    const folder = process.env.OMP_DESKTOP_REVIEW_SCREENSHOTS;
    if (!folder || !path.isAbsolute(folder)) return;
    const { data } = await ui.cdp.send('Page.captureScreenshot', { format: 'png' });
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, name + '.png'), Buffer.from(data, 'base64'));
  };

  await size(1600);
  await read('promptText.value = "Fixture Files preview"; promptText.dispatchEvent(new Event("input", { bubbles: true }));');
  await ui.click('#send-prompt');
  await until(() => read('turns.querySelector("[data-role=assistant]") && !turnBusy'));
  if (!(await read('workspaceOpen'))) await ui.click('#toggle-workspace');
  await ui.click('[data-workspace-tool="files"]');
  await read('document.querySelector(".workspace-layout").style.setProperty("--inspector-width", "680px")');
  await ui.click(entry('architecture.md'));
  await wait('#file-markdown h1');
  assert.equal(await read(node('#file-markdown h1') + '.textContent'), 'Architecture');
  assert.equal(await read(node('#file-markdown strong') + '.textContent'), 'read-only');
  assert.equal(await read(node('#file-markdown em') + '.textContent'), 'emphasis');
  for (const tag of ['blockquote', 'hr', 'table', 'tbody td', 'li', 'pre code']) await wait('#file-markdown ' + tag, 'isConnected');
  const tasks = await read('Array.from(document.querySelectorAll("#file-markdown input"), x => [x.checked, x.disabled])');
  assert.deepEqual(tasks, [[true, true], [false, true]]);
  assert.ok(await read(node('#file-markdown input') + '.getBoundingClientRect().width < 24'), 'task checks fit inline');
  assert.equal(await read(node('#file-markdown pre code') + '.textContent.trim()'),
    'contract Reader { function answer() public pure returns (uint) { return 42; } }');
  await wait('#file-markdown pre code .syntax-keyword');
  assert.equal(await read('!!document.querySelector("#file-markdown :is(img,script,iframe,object,[onerror],[href^=javascript])")'), false);
  assert.equal(await read('Boolean(window.badFilePreview)'), false);
  assert.equal(await read('performance.getEntriesByType("resource").some(e => e.name.includes("example.invalid"))'), false);
  await capture('files-markdown-expanded');

  const before = await width('#file-markdown');
  await ui.key('#files-toggle-tree', 'Enter');
  await until(() => read(node('#files-toggle-tree') + '.getAttribute("aria-expanded") === "false"'));
  const after = await width('#file-markdown');
  assert.ok(after > before + 60, JSON.stringify({ before, after }));
  t.diagnostic('1600px fixture: hiding the Files tree widened Markdown from ' + Math.round(before) + 'px to ' + Math.round(after) + 'px');
  assert.equal(await read(node(entry('architecture.md')) + '.getAttribute("aria-current")'), 'true');

  await read(node('#file-markdown') + '.scrollTop=250');
  await ui.click('#file-toggle-raw');
  await wait('#file-text .file-source-line');
  assert.match(await read(node('#file-text') + '.textContent'), /# Architecture/);
  await ui.click('#file-toggle-raw');
  await wait('#file-markdown');
  assert.equal(await read(node('#file-markdown') + '.scrollTop'), 250);
  await capture('files-markdown-collapsed');

  await search('Scrollable paragraph 0');
  await wait('#file-text .file-line-match');
  assert.match(await read(node('#file-search-status') + '.textContent'), /1 of 1/);
  await ui.click('#files-toggle-tree');
  await wait(entry('architecture.md'));
  assert.equal(await read(node('#file-search') + '.value'), 'Scrollable paragraph 0');
  await ui.click('#file-toggle-raw');
  await wait('#file-markdown');
  await ui.key('#file-search', 'Enter');
  await wait('#file-text .file-line-match');
  await ui.click('#file-toggle-raw');
  const local = await read('Array.from(document.querySelectorAll("#file-markdown :is(button, a)")).find(x => x.textContent === "Local contract")?.outerHTML');
  assert.ok(local, 'the in-project Markdown link is keyboard action-capable');
  await read('Array.from(document.querySelectorAll("#file-markdown :is(button, a)")).find(x => x.textContent === "Local contract").click()');
  await wait('#file-text .syntax-keyword');
  assert.equal(await read(node('#file-name') + '.textContent'), 'src/Reader.sol');
  assert.equal(await read(node('#file-text .syntax-function') + '.textContent'), 'answer');
  assert.ok(await read('Array.from(document.querySelectorAll("#file-text .syntax-number")).some(x => x.textContent === "42")'));
  assert.equal(await read(node('#file-text .syntax-comment') + '.textContent'), '// Source only');
  assert.equal(await read(node('#file-text') + '.scrollWidth > ' + node('#file-text') + '.clientWidth'), true);
  const foreground = await read('getComputedStyle(' + node('#file-text .syntax-keyword') + ').color');
  assert.notEqual(foreground, await read('getComputedStyle(' + node('#file-text') + ').color'));
  await capture('files-solidity');

  await search('PAGED_MATCH');
  await wait('#file-text .file-line-match');
  assert.match(await read(node('#file-text .file-line-match') + '.textContent'), /PAGED_MATCH/);
  assert.equal(await read(node('#file-text .file-line-match') + '.dataset.line'), '1273');
  await size(900);
  await until(() => read('innerWidth === 900'));
  if (!(await read(node('#files-panel') + '.checkVisibility()'))) await ui.click('#toggle-workspace');
  await wait('#files-panel');
  assert.equal(await read(node('#file-name') + '.textContent'), 'src/Reader.sol');
  assert.equal(await read(node('#file-search') + '.value'), 'PAGED_MATCH');
  assert.equal(await read(node('#file-text .file-line-match') + '.dataset.line'), '1273');
  await capture('files-compact');
  await size(1600);
  await until(() => read('innerWidth === 1600'));
  await read('document.querySelector(".workspace-layout").style.setProperty("--inspector-width", "680px")');
  await wait(entry(''));
  await ui.click(entry(''));
  await ui.click(entry('large.js'));
  await wait('#file-text [data-line="1"]');
  assert.match(await read(node('#file-text [data-line="1"]') + '.textContent'), /const plain/);
  assert.equal(await read('!!document.querySelector("#file-text .syntax-keyword")'), false);
  assert.equal(await read('document.querySelectorAll("#file-text .file-source-line").length'), 1000);
});

test('preview polish renders Mermaid offline and highlights Solidity in Files and Git', options, async t => {
  const source = [
    '// SPDX-License-Identifier: MIT',
    'pragma solidity ^0.8.25;',
    '/// @notice Demonstrates a local preview.',
    'contract Ledger {',
    '    event Stored(address indexed author, uint256 value);',
    '    error TooSmall(uint256 value);',
    '    uint256 private total = 42;',
    '    modifier nonzero(uint256 value) { if (value == 0) revert TooSmall(value); _; }',
    '    function write(uint256 value) external nonzero(value) {',
    '        total = value;',
    '        emit Stored(msg.sender, total);',
    '    }',
    '}',
    'library Helper { function flag() internal pure returns (string memory) { return "preview"; } }',
    'interface IShape { function area() external view returns (uint256); }',
  ].join('\n') + '\n';
  const chart = [
    '# Preview fixtures', '', '~~~mermaid', 'flowchart LR',
    '    A["Start here"] --> B{"Validated"}',
    '    B --> C["Ready"]', '~~~', '',
    '~~~mermaid', 'flowchart LR', '    A[Broken [ ---> ???', '~~~', '',
    '~~~mermaid', 'flowchart LR', '    A["No remote image"] --> B["Inert"]',
    '    click A href "https://example.invalid/preview-request" "unsafe"',
    '~~~',
    '', '~~~mermaid', 'flowchart LR',
    '    A["Wide stage one"] --> B["Wide stage two"] --> C["Wide stage three"] --> D["Wide stage four"] --> E["Wide stage five"] --> F["Wide stage six"]',
    '~~~',
  ].join('\n');
  const ui = await fixture(t, async (cwd, env) => {
    const git = (...args) => execFileSync('git', args, { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: '1' } });
    git('init', '-b', 'fixture');
    await fs.writeFile(path.join(cwd, 'diagrams.md'), chart);
    await fs.writeFile(path.join(cwd, 'Ledger.sol'), source.replace('total = 42', 'total = 7'));
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture');
    await fs.writeFile(path.join(cwd, 'Ledger.sol'), source);
    git('add', 'Ledger.sol');
  });
  const read = ui.evaluate;
  const present = selector => until(() => read(node(selector) + '?.checkVisibility()'));
  const capture = async name => {
    const folder = process.env.OMP_DESKTOP_REVIEW_SCREENSHOTS;
    if (!folder || !path.isAbsolute(folder)) return;
    const { data } = await ui.cdp.send('Page.captureScreenshot', { format: 'png' });
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, name + '.png'), Buffer.from(data, 'base64'));
  };
  const open = async kind => {
    if (await read('!!' + node('#tab-' + kind))) await ui.click('#tab-' + kind);
    else {
      if (!(await read(node('#workspace-chooser') + '?.checkVisibility()'))) await ui.click('#workspace-new-tab');
      await ui.click('[data-workspace-tool=' + q(kind) + ']');
    }
  };
  const entry = (list, name) => list + ' [data-path=' + q(name) + ']';
  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 960, deviceScaleFactor: 1, mobile: false });
  await read('promptText.value="Preview fixtures"; promptText.dispatchEvent(new Event("input",{bubbles:true}));');
  await ui.click('#send-prompt');
  await until(() => read('turns.querySelector("[data-role=assistant]") && !turnBusy'));
  if (!(await read('workspaceOpen'))) await ui.click('#toggle-workspace');
  await open('files');
  await read('document.querySelector(".workspace-layout").style.setProperty("--inspector-width", "680px")');
  await ui.click(entry('#files-list', 'diagrams.md'));
  await present('#file-markdown');
  await ui.key('#files-toggle-tree', 'Enter');
  await until(() => read(node('#files-toggle-tree') + '.ariaExpanded === "false"'));
  assert.ok(await read(node('#files-toggle-tree svg use') + '?.getAttribute("href")'));
  assert.equal(await read(node('#files-toggle-tree') + '.getAttribute("aria-controls")'), 'files-list');
  assert.match(await read(node('#files-toggle-tree') + '.getAttribute("aria-label")'), /tree|directory/i);
  await until(() => read(node('#file-markdown .file-mermaid svg[role=img]') + '?.textContent.includes("Start here")'), 16000);
  await until(() => read(node('#file-markdown .file-mermaid-error') + '?.textContent.length > 0'), 16000);
  assert.match(await read(node('#file-markdown') + '.textContent'), /A\[Broken/);
  const wide = node('#file-markdown .file-mermaid:last-of-type');
  await until(() => read(wide + '?.querySelector("svg")?.textContent.includes("Wide stage six")'), 16000);
  assert.equal(await read(wide + '.tabIndex'), 0);
  const small = node('#file-markdown .file-mermaid:first-of-type');
  assert.ok(await read(small + '.scrollWidth <= ' + small + '.clientWidth + 1'), 'compact diagrams fit in the rail');
  assert.ok(await read(wide + '.scrollWidth > ' + wide + '.clientWidth'), 'wide diagrams scroll instead of shrinking all labels');
  assert.equal(await read('!!document.querySelector("#file-markdown :is(script,foreignObject,iframe,[onload],[onclick],a[href^=http],img[src^=http])")'), false);
  assert.equal(await read('performance.getEntriesByType("resource").some(e=>e.name.includes("example.invalid"))'), false);
  await capture('mermaid-and-tree');
  await ui.click('#file-toggle-raw');
  assert.match(await read(node('#file-text') + '.textContent'), /~~~mermaid/);
  await ui.click('#files-toggle-tree');
  await ui.click(entry('#files-list', 'Ledger.sol'));
  await present('#file-text .syntax-keyword');
  const spans = await read('Array.from(document.querySelectorAll("#file-text span[class^=syntax-]"), n=>[n.textContent,n.className,getComputedStyle(n).color])');
  for (const lexeme of ['pragma', 'contract', 'event', 'error', 'address', 'uint256', 'private', 'modifier',
    'function', 'library', 'interface', 'memory', '"preview"', '42']) {
    assert.ok(spans.some(([content]) => content === lexeme), 'Solidity token: ' + lexeme);
  }
  assert.ok(spans.some(([content]) => content.includes('@notice')), 'NatSpec receives syntax color');
  assert.ok(new Set(spans.map(row => row[2])).size >= 5, 'colors are painted by Electron');
  await capture('solidity-highlight');
  await open('git');
  await ui.click(entry('#git-files', 'Ledger.sol'));
  await present('#git-staged .diff-add');
  await present('#git-staged .diff-remove');
  await present('#git-staged .diff-add .syntax-number');
  const paint = selector => read('(() => { const canvas = document.createElement("canvas");' +
    'canvas.width=canvas.height=1;const c=canvas.getContext("2d"); c.fillStyle=getComputedStyle(' +
    node(selector) + ').backgroundColor;c.fillRect(0,0,1,1);return [...c.getImageData(0,0,1,1).data];})()');
  const added = await paint('#git-staged .diff-add');
  const removed = await paint('#git-staged .diff-remove');
  assert.ok(added[3] && added[1] > added[0], 'additions paint green: ' + added);
  assert.ok(removed[3] && removed[0] > removed[1], 'deletions paint red: ' + removed);
  assert.match(await read(node('#git-staged .diff-hunk-heading') + '.textContent'), /@@/);
  await capture('git-unified-colors');
  await read(node('#git-layout') + '.value="split";' + node('#git-layout') + '.dispatchEvent(new Event("change",{bubbles:true}))');
  await present('#git-staged .diff-split-row .diff-add .syntax-number');
  await present('#git-staged .diff-split-row .diff-remove .syntax-number');
  await capture('git-split-colors');
});
