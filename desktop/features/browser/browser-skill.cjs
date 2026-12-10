'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const SKILL_NAME = 'browser-use';
const MANAGED_MARKER_PREFIX = '<!-- omp-desktop-managed: browser-use';
const MANAGED_MARKER = '<!-- omp-desktop-managed: browser-use v6 -->';

const SKILL_MD = `---
name: browser-use
description: See and control the user's visible embedded OMP Desktop browser tab for the current chat using the native desktop_browser tool. ALWAYS use desktop_browser first whenever the user asks "can you see the browser", "what is in the browser", or asks to search, inspect, click, type, or scroll in their browser.
---

${MANAGED_MARKER}

# Embedded Browser Control (\`browser-use\`)

You are running inside **OMP Desktop**, which provides a **visible embedded browser tab** right next to this chat and registers the native **\`desktop_browser\`** tool directly in your tool list.

## Preferred usage (native tool)

Call the native \`desktop_browser\` tool directly (no \`bash\` needed):

- \`desktop_browser({ action: "snapshot" })\` — **Default way to read the page**: returns a compact indented ARIA accessibility tree (including open Shadow DOM and same-origin iframes) with \`[ref=N]\` handles and coordinates, at zero vision token cost.
- \`desktop_browser({ action: "navigate", url: "https://..." })\` — Open an \`http://\` or \`https://\` URL in the embedded Browser tab.
- \`desktop_browser({ action: "click", index: 0 })\` or \`desktop_browser({ action: "click", x: 520, y: 310 })\` — Move the animated agent cursor to the target element or viewport coordinate and click it.
- \`desktop_browser({ action: "press", key: "ArrowRight" })\` — Send a keyboard key (\`ArrowRight\`, \`ArrowLeft\`, \`Escape\`, \`Enter\`, \`PageDown\`) to navigate carousels, lightboxes, or dialogs visibly in the browser.
- \`desktop_browser({ action: "type", index: 2, text: "hello", submit: true })\` — Focus an input/textarea, type text, and optionally submit.
- \`desktop_browser({ action: "scroll", direction: "down", amount: 500 })\` — Scroll smoothly and return updated viewport text.
- \`desktop_browser({ action: "screenshot", reason: "..." })\` — **Expensive (uses vision tokens).** ONLY call when pixel vision is strictly necessary for the task (evaluating photos/images, inspecting CSS/layout/colors/charts, or reading text inside an image). NEVER call just to read text, check links, or confirm a click.
- \`desktop_browser({ action: "back" | "forward" | "reload" })\` — Navigate history or reload.

## Guidelines

1. When the user asks you to use the browser, perform **every** navigation/click/carousel step visibly inside \`desktop_browser\`—do **not** fall back to \`curl\` or HTML scraping in \`bash\`.
2. Rely on \`snapshot\` for all text, links, buttons, forms, and navigation checks. Only use \`screenshot\` when the task strictly requires seeing pixels.
3. Prefer snapshot indices (\`index\`), coordinate clicks (\`x\`, \`y\`), or \`press\` (\`ArrowRight\`/\`Escape\`) to step through image viewers and lightboxes visibly.
4. Never enter real credentials or secrets unless the user explicitly provides them and asks you to submit them.
`;

const HELPER_SCRIPT = `#!/usr/bin/env node
'use strict';

const url = process.env.OMP_DESKTOP_BROWSER_URL;
const token = process.env.OMP_DESKTOP_BROWSER_TOKEN;

function fail(message) {
  process.stderr.write(message + '\\n');
  process.exit(1);
}

if (!url || !token) {
  fail('OMP Desktop Browser Use is not active for this session. Enable Settings -> Browser Use in OMP Desktop.');
}

const [action, ...rest] = process.argv.slice(2);
if (!action) {
  fail('Usage: browser-use.cjs <navigate|snapshot|click|type|scroll|back|forward|reload> [args...]');
}

let payload;
switch (action) {
  case 'navigate':
    if (!rest[0]) fail('Usage: browser-use.cjs navigate <url>');
    payload = { action: 'navigate', url: rest[0] };
    break;
  case 'snapshot':
  case 'screenshot':
  case 'back':
  case 'forward':
  case 'reload':
    payload = { action };
    break;
  case 'press':
    if (!rest[0]) fail('Usage: browser-use.cjs press <key>');
    payload = { action: 'press', key: rest[0] };
    break;
  case 'click':
    if (!rest[0]) fail('Usage: browser-use.cjs click <index-or-selector>');
    payload = /^\\d+$/.test(rest[0]) ? { action: 'click', index: Number(rest[0]) } : { action: 'click', selector: rest[0] };
    break;
  case 'type': {
    const submit = rest.includes('--submit');
    const positional = rest.filter(arg => arg !== '--submit');
    if (positional.length < 2) fail('Usage: browser-use.cjs type <index-or-selector> <text> [--submit]');
    const target = positional[0];
    const text = positional.slice(1).join(' ');
    payload = /^\\d+$/.test(target)
      ? { action: 'type', index: Number(target), text, submit }
      : { action: 'type', selector: target, text, submit };
    break;
  }
  case 'scroll': {
    const dir = (rest[0] || 'down').toLowerCase();
    const amount = Number(rest[1]) || 480;
    payload = { action: 'scroll', direction: dir, amount };
    break;
  }
  default:
    fail('Unsupported action: ' + action);
}

(async () => {
  const response = await fetch(url + '/action', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + token,
    },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  if (!response.ok) fail(text || ('Browser bridge error: HTTP ' + response.status));
  process.stdout.write(text + '\\n');
})().catch(error => fail(error.message || 'Could not reach OMP Desktop browser bridge.'));
`;

function skillPaths(agentDir) {
  if (typeof agentDir !== 'string' || !path.isAbsolute(agentDir)) throw new TypeError('agentDir must be an absolute path');
  const dir = path.join(agentDir, 'skills', SKILL_NAME);
  return {
    dir,
    skillFile: path.join(dir, 'SKILL.md'),
    scriptDir: path.join(dir, 'scripts'),
    scriptFile: path.join(dir, 'scripts', 'browser-use.cjs'),
  };
}

async function getBrowserSkillStatus(agentDir) {
  if (typeof agentDir !== 'string' || !path.isAbsolute(agentDir)) {
    return { status: 'unavailable', enabled: false, managed: false, message: 'No active OMP profile directory.' };
  }
  const { skillFile } = skillPaths(agentDir);
  try {
    const stat = await fs.lstat(skillFile);
    if (!stat.isFile()) return { status: 'ready', enabled: false, managed: false, conflict: true, message: 'A non-file browser-use entry exists in this OMP profile.' };
    const content = await fs.readFile(skillFile, 'utf8');
    const managed = content.includes(MANAGED_MARKER_PREFIX);
    if (managed && !content.includes(MANAGED_MARKER)) {
      const { dir, scriptDir, scriptFile } = skillPaths(agentDir);
      await fs.mkdir(scriptDir, { recursive: true });
      await fs.writeFile(skillFile, SKILL_MD.replaceAll('<skill-dir>', dir), 'utf8');
      await fs.writeFile(scriptFile, HELPER_SCRIPT, { encoding: 'utf8', mode: 0o755 });
    }
    return {
      status: 'ready',
      enabled: managed,
      managed,
      conflict: !managed,
      message: managed ? 'Installed in this OMP profile' : 'A custom browser-use skill already exists in this OMP profile.',
    };
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'ready', enabled: false, managed: false, conflict: false, message: 'Off' };
    return { status: 'unavailable', enabled: false, managed: false, message: 'Could not inspect the OMP skills directory.' };
  }
}

async function setBrowserSkillEnabled(agentDir, enable) {
  const current = await getBrowserSkillStatus(agentDir);
  if (current.status !== 'ready') return current;
  const { dir, skillFile, scriptDir, scriptFile } = skillPaths(agentDir);
  if (enable) {
    if (current.conflict) {
      return { status: 'conflict', enabled: false, managed: false, conflict: true,
        message: 'Refused to overwrite an existing custom browser-use skill in this OMP profile.' };
    }
    const content = SKILL_MD.replaceAll('<skill-dir>', dir);
    await fs.mkdir(scriptDir, { recursive: true });
    await fs.writeFile(skillFile, content, 'utf8');
    await fs.writeFile(scriptFile, HELPER_SCRIPT, { encoding: 'utf8', mode: 0o755 });
    return { status: 'ready', enabled: true, managed: true, conflict: false, message: 'Installed in this OMP profile' };
  }
  if (current.conflict) {
    return { status: 'conflict', enabled: false, managed: false, conflict: true,
      message: 'Refused to remove a custom browser-use skill not managed by OMP Desktop.' };
  }
  if (current.managed) {
    await fs.rm(dir, { recursive: true, force: true });
  }
  return { status: 'ready', enabled: false, managed: false, conflict: false, message: 'Off' };
}

module.exports = {
  SKILL_NAME,
  MANAGED_MARKER,
  skillPaths,
  getBrowserSkillStatus,
  setBrowserSkillEnabled,
};
