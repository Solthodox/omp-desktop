'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 120000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

function createFakeLlama(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-llama-ui-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  const script = `#!/bin/sh
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="$ROOT/state"
mkdir -p "$STATE"
printf '%s %s LLM_CTX=%s\\n' "$1" "\${2:-}" "\${LLM_CTX:-}" >> "$ROOT/invocations.log"
case "$1" in
  list)
    printf '%-9s %-32s %-7s %-6s %s\\n' "MODEL" "ALIAS" "PORT" "CTX" "FILE"
    printf '%-9s %-32s %-7s %-6s %s\\n' "qwen3" "qwen3-4b-kimi" "8080" "114688" "models/qwen3.gguf"
    printf '%-9s %-32s %-7s %-6s %s\\n' "heretic" "qwen2.5-1.5b-heretic" "8081" "32768" "models/heretic.gguf"
    printf '%-9s %-32s %-7s %-6s %s\\n' "r1" "deepseek-r1-8b-abliterated" "8082" "131072" "models/r1.gguf"
    ;;
  status)
    for key in qwen3 heretic r1; do
      case "$key" in qwen3) port=8080;; heretic) port=8081;; r1) port=8082;; esac
      if [ -f "$STATE/$key.pid" ]; then
        echo "$key: running (pid $(cat "$STATE/$key.pid")) http://127.0.0.1:$port/v1 [healthy]"
      else
        echo "$key: stopped"
      fi
    done
    ;;
  start)
    key="$2"
    case "$key" in qwen3|heretic|r1) ;; *) echo "unknown model" >&2; exit 2;; esac
    echo 4242 > "$STATE/$key.pid"
    echo "started $key"
    ;;
  stop)
    key="$2"
    case "$key" in qwen3|heretic|r1) ;; *) echo "unknown model" >&2; exit 2;; esac
    rm -f "$STATE/$key.pid"
    echo "$key stopped"
    ;;
  *) echo "unknown command" >&2; exit 2;;
esac
`;
  const bin = path.join(root, 'bin', 'llm');
  fs.writeFileSync(bin, script);
  fs.chmodSync(bin, 0o755);
  return { root, bin, calls: () => fs.existsSync(path.join(root, 'invocations.log')) ? fs.readFileSync(path.join(root, 'invocations.log'), 'utf8').trim().split('\n').filter(Boolean) : [] };
}

function appendLlamaProvider(agent) {
  fs.appendFileSync(path.join(agent, 'models.yml'), [
    '  llama:',
    '    type: llama.cpp',
    '    api: openai-completions',
    '    auth: none',
    '    baseUrl: http://127.0.0.1:8080/v1',
    '    models:',
    '      - id: qwen3-4b-kimi',
    '        name: Qwen3 4B Kimi (local)',
    '        baseUrl: http://127.0.0.1:8080/v1',
    '        contextWindow: 32768',
    '        maxTokens: 8192',
    '        reasoning: true',
    '        input: [text]',
    '      - id: qwen2.5-1.5b-heretic',
    '        name: Qwen2.5 1.5B Heretic (local)',
    '        baseUrl: http://127.0.0.1:8081/v1',
    '        contextWindow: 32768',
    '        maxTokens: 4096',
    '        reasoning: false',
    '        input: [text]',
    '      - id: deepseek-r1-8b-abliterated',
    '        name: DeepSeek R1 8B Abliterated (local)',
    '        baseUrl: http://127.0.0.1:8082/v1',
    '        contextWindow: 16384',
    '        maxTokens: 4096',
    '        reasoning: true',
    '        input: [text]',
  ].join('\n') + '\n');
}

async function fixture(t) {
  const f = await createResumeFixture(omp);
  fs.appendFileSync(path.join(f.agent, 'config.yml'), 'setupVersion: 3\n');
  const llama = createFakeLlama(t);
  appendLlamaProvider(f.agent);
  let display, window;
  t.after(async () => {
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { await f.close(); } }
  });
  const cwd = f.project('llama');
  display = await privateDisplay(f.root, f.env);
  window = await fixtureWindow({
    ...f.env, PATH: `${path.dirname(omp)}:${f.env.PATH}`, OMP_PROFILE: 'qa', SHELL: '/bin/bash',
    OMP_DESKTOP_LLAMA_ROOT: llama.root, DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
  }, { ...display, cwd });
  const { evaluate } = window;
  const present = selector => until(() => evaluate(`Boolean(${node(selector)}?.checkVisibility() && !${node(selector)}.disabled)`));
  const text = selector => evaluate(`${node(selector)}?.textContent ?? ''`);
  const click = async selector => { await present(selector); await evaluate(`${node(selector)}.click()`); };
  const setSearch = async value => {
    await evaluate(`${node('#model-search')}.value=${q(value)}; ${node('#model-search')}.dispatchEvent(new Event('input', { bubbles: true }))`);
  };
  await present('#prompt-text');
  await present('#model-options-trigger');
  return { ...window, evaluate, present, text, click, setSearch, llama };
}

test('Llama utility manages serving, the footer chip stops it, and choosing an idle model prompts to serve or switch', options, async t => {
  const ui = await fixture(t);
  const { evaluate, present, text, click, setSearch, llama } = ui;
  const dialogOpen = () => evaluate(`${node('#llama-prompt-dialog')}.open`);
  const chooseModel = async search => {
    await click('#model-options-trigger');
    await until(() => evaluate(`${node('#model-options')}.matches(':popover-open')`));
    await click('#browse-models');
    await until(() => evaluate(`!${node('#model-search')}.hidden`));
    await setSearch(search);
    await until(() => evaluate(`Array.from(${node('#model-options-list')}.querySelectorAll('button'), b => b.textContent).some(t => t.includes(${q(search)}))`));
    await evaluate(`Array.from(${node('#model-options-list')}.querySelectorAll('button')).find(b => b.textContent.includes(${q(search)})).click()`);
  };

  // Llama is available as a Workspace tool and reports the three local models.
  await click('#workspace-new-tab');
  await click('[data-workspace-tool="llama"]');
  await until(() => evaluate(`${node('#tab-llama')}.getAttribute('aria-selected') === 'true'`));
  await until(() => evaluate(`!!${node('#llama-list [data-llama-model="qwen3"]')}`));
  assert.equal(await text('#llama-list [data-llama-model="qwen3"] .llama-model-state'), 'Stopped');
  assert.equal((await text('#llama-list [data-llama-model="r1"] .llama-model-meta')).includes('16K context'), true);
  assert.equal(await evaluate(`${node('#llama-server-pill')}.hidden`), true);

  // A stopped llama model opens the serving window; Cancel keeps the previous model.
  await chooseModel('llama/qwen3-4b-kimi');
  await until(dialogOpen);
  assert.match(await text('#llama-prompt-heading'), /not serving/i);
  assert.match(await text('#llama-prompt-message'), /Qwen3 4B Kimi/);
  await click('#llama-prompt-cancel');
  await until(async () => !(await dialogOpen()));
  assert.equal(await text('#chat-model'), 'localfixture/test-local');
  assert.equal(llama.calls().some(line => line.startsWith('start ')), false);

  // Serving from the window starts the model with the laptop-safe context and applies it to the chat.
  await chooseModel('llama/qwen3-4b-kimi');
  await until(dialogOpen);
  await click('#llama-prompt-serve');
  await until(async () => !(await dialogOpen()));
  await until(async () => (await text('#chat-model')) === 'llama/qwen3-4b-kimi');
  assert.ok(llama.calls().includes('start qwen3 LLM_CTX=32768'), JSON.stringify(llama.calls()));
  await until(() => evaluate(`!${node('#llama-server-pill')}.hidden`));
  assert.match(await text('#llama-server-open'), /Llama · qwen3 :8080/);

  // Choosing another stopped model while one is serving offers a switch that stops the old model first.
  await chooseModel('llama/qwen2.5-1.5b-heretic');
  await until(dialogOpen);
  assert.match(await text('#llama-prompt-detail'), /stop qwen3 first/);
  assert.equal(await text('#llama-prompt-serve'), 'Switch model');
  await click('#llama-prompt-cancel');
  await until(async () => !(await dialogOpen()));
  assert.equal(await text('#chat-model'), 'llama/qwen3-4b-kimi');
  await chooseModel('llama/qwen2.5-1.5b-heretic');
  await until(dialogOpen);
  await click('#llama-prompt-serve');
  await until(async () => !(await dialogOpen()));
  await until(async () => (await text('#chat-model')) === 'llama/qwen2.5-1.5b-heretic');
  const calls = llama.calls();
  assert.ok(calls.includes('stop qwen3 LLM_CTX='), JSON.stringify(calls));
  assert.ok(calls.includes('start heretic LLM_CTX='), JSON.stringify(calls));
  assert.match(await text('#llama-server-open'), /Llama · heretic :8081/);

  // A running model needs no prompt; the footer chip stops it and hides.
  await chooseModel('llama/qwen3-4b-kimi');
  await until(dialogOpen);
  await click('#llama-prompt-cancel');
  await until(async () => !(await dialogOpen()));
  await chooseModel('llama/qwen2.5-1.5b-heretic');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(await dialogOpen(), false);
  await click('#llama-server-stop');
  await until(() => evaluate(`${node('#llama-server-pill')}.hidden`));
  assert.ok(llama.calls().some(line => line.startsWith('stop heretic ')));
  await until(() => evaluate(`${node('#llama-list [data-llama-model="heretic"]')}?.dataset.state === 'stopped'`));
  assert.equal(await text('#llama-list [data-llama-model="heretic"] .llama-model-state'), 'Stopped');

  // The panel's own Serve and Stop controls work and keep the chip in sync.
  await until(() => evaluate(`${node('#llama-panel')}.checkVisibility()`));
  const serveHeretic = '#llama-list [data-llama-model="heretic"] [data-llama-action="serve"]';
  await click(serveHeretic);
  await until(() => evaluate(`${node('#llama-list [data-llama-model="heretic"]')}?.dataset.state === 'running'`));
  await until(() => evaluate(`!${node('#llama-server-pill')}.hidden`));
  const stopHeretic = '#llama-list [data-llama-model="heretic"] [data-llama-action="stop"]';
  await click(stopHeretic);
  await until(() => evaluate(`${node('#llama-list [data-llama-model="heretic"]')}?.dataset.state === 'stopped'`));
  await until(() => evaluate(`${node('#llama-server-pill')}.hidden`));
});
