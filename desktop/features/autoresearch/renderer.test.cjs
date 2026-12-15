const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 90000 };

test('Autoresearch uses the composer, applies a max-iteration setting, shows submitted work and stops cleanly', options, async t => {
  const fixture = await createResumeFixture(omp);
  await fs.appendFile(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  const cwd = fixture.project('renderer');
  let display, window;
  t.after(async () => {
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { await fixture.close(); } }
  });
  display = await privateDisplay(fixture.root, fixture.env);
  window = await fixtureWindow({
    ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
    OMP_PROFILE: 'qa',
    SHELL: '/bin/bash',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
  }, { ...display, cwd });
  const read = window.evaluate;
  const setDraft = text => read(`(() => {
    promptText.focus(); promptText.value = ${JSON.stringify(text)};
    promptText.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const enter = async () => {
    const fields = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await window.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...fields });
    await window.cdp.send('Input.dispatchKeyEvent', { type: 'char', ...fields, text: '\r' });
    await window.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...fields });
  };
  await until(() => read('Boolean(promptText?.checkVisibility() && !promptText.disabled)'));

  await setDraft('/autoresearch');
  await enter();
  await until(() => read('pendingResearchDraft'));
  assert.deepEqual(await read(`({
    focus: document.activeElement.id,
    draft: composerSkill.text(),
    mode: document.getElementById('active-mode-label').textContent,
    iterationsHidden: researchIterationsChip.hidden,
    dialogRemoved: !document.getElementById('research-objective-dialog'),
  })`), { focus: 'prompt-text', draft: '', mode: 'Autoresearch', iterationsHidden: false, dialogRemoved: true });
  await read('document.getElementById("clear-active-mode").click()');
  await until(() => read('!pendingResearchDraft'));

  await setDraft('keep my unsent note');
  await read('addTrigger.click(); addMenu.querySelector("[data-mode=autoresearch]").click()');
  await until(() => read('pendingResearchDraft'));
  assert.equal(await read('composerSkill.text()'), 'keep my unsent note');
  assert.equal(await read('document.activeElement.id'), 'prompt-text');
  await read('researchIterationsChip.click()');
  await until(() => read('!researchIterationsPopover.hidden'));
  assert.deepEqual(await read('Array.from(researchIterationsPopover.querySelectorAll("[data-iterations]"), button => button.textContent)'),
    ['No limit', '5', '10', '20', '50']);
  await read(`researchIterationsPopover.querySelector('[data-iterations="10"]').click();
    document.getElementById('research-iterations-done').click()`);
  assert.equal(await read('researchIterationsChipLabel.textContent'), 'Max 10 iterations');

  const objective = 'fixture optimize latency';
  const submitted = `${objective}\n\nAutoresearch setting: call init_experiment with max_iterations=10, and preserve that per-segment cap when starting a new segment.`;
  await setDraft(objective);
  await enter();
  await until(() => read('researchState.enabled && !researchState.starting && !busy'));
  assert.equal(await read('composerSkill.text()'), '');
  assert.equal(await read('researchState.objective'), submitted);
  assert.equal(await read('pendingResearchDraft'), false);
  assert.deepEqual(await read(`({
    hidden: document.getElementById('research-card').hidden,
    status: document.getElementById('research-card-status').textContent,
    objective: document.getElementById('research-card-summary').textContent,
    progress: document.getElementById('research-card-progress').hasAttribute('data-indeterminate'),
  })`), { hidden: false, status: 'Active', objective: submitted, progress: true });
  assert.equal(await read(`Array.from(document.querySelectorAll('#turns [data-role=user] .message-body'),
    node => node.textContent).filter(text => text === ${JSON.stringify(submitted)}).length`), 1);
  assert.match(await read('turns.textContent'), /(?:Working|Responding) ·/u);
  await until(() => read('!turnBusy && turns.textContent.includes("Processed for ")'));
  assert.match(await read('turns.textContent'), /Processed for /u);

  await read('if (workspaceToggle.ariaExpanded !== "true") workspaceToggle.click()');
  await until(() => read('workspaceToggle.ariaExpanded === "true"'));
  await read('document.querySelector("[data-workspace-tool=autoresearch]").click()');
  await until(() => read('document.getElementById("autoresearch-panel").checkVisibility()'));
  await until(() => read('document.querySelector("#autoresearch-panel [role=status]").textContent.includes("No experiments")'));
  assert.deepEqual(await read(`({
    state: document.getElementById('autoresearch-panel').dataset.state,
    startHidden: document.querySelector('#autoresearch-panel [data-start]').hidden,
    stopHidden: document.querySelector('#autoresearch-panel [data-stop]').hidden,
  })`), { state: 'active', startHidden: true, stopHidden: false });

  await read('document.querySelector("#autoresearch-panel [data-stop]").click()');
  await until(() => read('!researchState.enabled && !researchBusy() && document.getElementById("research-card").hidden'));
  assert.deepEqual(await read(`({
    state: document.getElementById('autoresearch-panel').dataset.state,
    startHidden: document.querySelector('#autoresearch-panel [data-start]').hidden,
    stopHidden: document.querySelector('#autoresearch-panel [data-stop]').hidden,
  })`), { state: 'inactive', startHidden: false, stopHidden: true });
});
