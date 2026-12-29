const { createHash } = require('node:crypto');
const http = require('node:http');
const LONG_LINE_COUNT = 17000;
const LONG_BODY_LENGTH = LONG_LINE_COUNT * 65;
const toolPrompts = new Map([
  ['fixture research init', [['init_experiment', { name: 'Fixture optimization', primary_metric: 'latency', metric_unit: 'ms', direction: 'lower', max_iterations: 10 }]]],
  ['fixture research run', [['run_experiment', { timeout_seconds: 5 }]]],
  ['fixture research keep', [['log_experiment', { metric: 10, status: 'keep', description: 'Baseline retained' }]]],
  ['fixture research discard', [['log_experiment', { metric: 12, status: 'discard', description: 'Slower variant discarded' }]]],
  ['fixture research notes', [['update_notes', { body: 'Measured two fixture iterations' }]]],
  ['fixture image', [['read', { path: 'fixture.png' }]]],
  ['fixture ask form', [['ask', { html: '<form><fieldset><legend>Choose a drink</legend><label><input type="radio" name="drink" value="tea" checked>Tea</label><label><input type="radio" name="drink" value="coffee">Coffee</label></fieldset><label>Cups <input type="number" name="cups" value="1"></label><img src="https://example.invalid/sample.png" alt="Optional example"></form>' }]]],
  ['fixture assistant browser snapshot', [['desktop_browser', { action: 'snapshot' }]]],
  ['fixture read', [['read', { path: 'marker.txt' }]]],
  ['fixture write', [['write', { path: 'approved.txt', content: 'APPROVED\n' }]]],
  ['fixture edit feed', [['edit', { input: '*** Begin Patch\n*** Update File: change.txt\n@@\n-before\n+after\n*** End Patch' }]]],
  ['fixture edit palette', [['edit', { input: '*** Begin Patch\n*** Update File: Palette.sol\n@@\n-  uint256 public value = 1;\n+  uint256 public value = 2; // <b>literal</b>\n*** End Patch' }]]],
  ['fixture missing', [['read', { path: 'missing-marker.txt' }]]],
  ['fixture pair', [['read', { path: 'marker.txt' }], ['read', { path: 'missing-marker.txt' }]]],
]);
const computerPrompts = new Set([
  'fixture computer observe',
  'fixture computer observe again',
  'fixture resume observe',
  'fixture computer set value',
  'fixture computer perform action',
  'fixture computer screenshot',
  'fixture computer coordinate type',
  'fixture computer move resize',
]);
const workspaceReplies = new Map([
  ['seed north workspace', 'NORTH-SAVED-REPLY'], ['seed south workspace', 'SOUTH-SAVED-REPLY'],
  ['desktop round trip', 'DESKTOP-ROUND-TRIP-REPLY'], ['new desktop chat', 'NEW-DESKTOP-CHAT-REPLY'],
  ['What should I review in this workspace?', 'Start with the changes in `split hunks.txt`.\n\n1. Open **Git** to compare the staged and unstaged hunks.\n2. Open **Files** to read the version in the working folder.\n\n> Both previews are read-only. Inspecting a change does not stage it.'],
  ['check literal markup', 'Examples stay **inert**:\n\n```html\n<img src=x onerror=alert(1)>\n```\n\n- A `code` span\n- Literal <script> text'],
  ['copy markdown fixture', 'Keep **Unicode 世界** and `punctuation`.\n\n```js\n  const word = "λ";  \n' + Array.from({ length: 20 }, (_, i) => 'const line' + i + ' = "' + 'x'.repeat(90) + '";').join('\n') + '\n\n```\n\n> A final line.'],
  ['fixture portrait reference', 'A current project image: [Portrait](./output/portrait.png)'],
  ['fixture portrait mixed reference', 'A current project image: [Portrait](./output/portrait.png)\n\nOrdinary output/portrait.png prose; [rejected](../outside.png)\n\n~~~md\n[code](output/not-a-preview.png)\n~~~'],
  ['fixture links', '- [The Horse](https://example.test/horse)\n- Plain https://example.test/plain.\n\n`https://code.example/test`\n\n```txt\nhttps://fenced.example/test\n```\n\n<em>https://html.example/test</em>\n\n[unsafe](javascript:alert(1))\n\n**Size comparison**\n\n| Audit | Footprint | In-scope source | Code type |\n|---|---:|---|---|\n| **Site** | 548 KB | `SCOPE.md` | *HTML* |\n| App | 2 GB | 4 \\| 5 | ~~retired~~ |\n\n- Parent\n  - Child'],
  ['fixture portrait alternatives', '![Portrait](output/portrait.png)\n`output/portrait.png`\n\n```md\n[Not a preview](./output/private.png)\n```\nhttps://example.test/remote.png'],
  ['fixture changes review', 'Review [the replacement](changed.txt#L10) and `changed.txt:3`.'],
  ['edited first marker', 'EDITED-FIRST-REPLY'],
]);
function generatedSiteReply(prompt) {
  const prefix = 'fixture generated website link ';
  if (typeof prompt !== 'string' || !prompt.startsWith(prefix)) return undefined;
  let url;
  try { url = new URL(prompt.slice(prefix.length)); } catch { return undefined; }
  if (url.protocol !== 'file:' || url.host || url.search || !/\.html?$/iu.test(url.pathname)) return undefined;
  return `[View generated site](${url.href})\n[personal-site/index.html](personal-site/index.html)\n[Outside page](file:///outside.html)\nFolder path personal-site/assets and \`personal-site\`\n[Assets](personal-site/assets/)`;
}

function generatedImageReply(prompt) {
  const destination = /^fixture sandbox image (sandbox:\/\S+\.png)$/u.exec(prompt)?.[1];
  return destination && `[View the image](${destination})\n\n[rejected](sandbox:/etc/private.png)`;
}

// OMP prepends its date/cwd reminder to the first user turn. It is either a separate
// text part or (for a string message) the exact reminder plus two newlines. Only a
// complete fixture command can match, never a substring of a reminder, image or prose.
const dateReminder = /^<system-reminder>\nToday: [^\n]+; current working directory: '[^\n]*'\. Do not repeat this information in your reply\.\n<\/system-reminder>\n\n/;
function fixturePrompt(content) {
  const match = text => {
    const candidate = text.replace(dateReminder, '').trimEnd();
    return candidate === 'fixture autoresearch sequence' || computerPrompts.has(candidate) ||
      toolPrompts.has(candidate) || workspaceReplies.has(candidate) || generatedSiteReply(candidate) !== undefined ||
      generatedImageReply(candidate) !== undefined ?
      candidate : undefined;
  };
  if (typeof content === 'string') return match(content);
  if (!Array.isArray(content)) return;
  let prompt;
  for (const part of content) {
    if (part.type !== 'text' || typeof part.text !== 'string') continue;
    const candidate = match(part.text);
    if (!candidate) continue;
    if (prompt) return; // Ambiguous: do not choose a tool on the caller's behalf.
    prompt = candidate;
  }
  return prompt;
}

function userText(message) {
  if (typeof message?.content === 'string') return message.content;
  return Array.isArray(message?.content) ? message.content.filter(part => part.type === 'text').map(part => part.text).join('') : '';
}

function createServer(models = ['test-local']) {
  let calls = 0;
  let lastCompletionModel;
  let lastImageHashes = [];
  const issued = new Map(), receipts = [], requestObservations = [];
  let armedBarrier;
  const retryCounts = new Map();
  function holdNextReply(matches) {
    if (armedBarrier) throw new Error('A provider barrier is already armed');
    let enteredResolve, releaseResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    const released = new Promise(resolve => { releaseResolve = resolve; });
    armedBarrier = { enteredResolve, released, matches };
    return { entered, release() { releaseResolve(); } };
  }
  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: models.map(id => ({ id, object: 'model', owned_by: 'fixture' })) }));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > 48 * 1024 * 1024) request.destroy();
      else chunks.push(chunk);
    });
    request.on('end', async () => {
      let input;
      let messages;
      let tools;
      let model;
      try {
        ({ messages, tools, model } = JSON.parse(Buffer.concat(chunks, size).toString('utf8')));
        input = JSON.stringify(messages.at(-1));
      } catch { response.writeHead(400).end(); return; }
      if (!models.includes(model)) { response.writeHead(404).end(); return; }
      lastCompletionModel = model;
      calls++;
      const lastUser = messages.findLastIndex(message => message.role === 'user');
      const user = messages[lastUser];
      const userContent = userText(user);
      const markers = ['retry-once', 'usage', 'image check', 'slow reply', 'fixture marker',
        'queue-parent-one', 'queue-parent-stop', 'queue-alpha', 'queue-beta', 'queue-gamma',
        'queue-duplicate', 'queue-after-stop', 'composer-held-reply']
        .filter(marker => userContent.includes(marker));
      const imageHashes = messages.flatMap(message => Array.isArray(message.content) ?
        message.content.filter(part => part.type === 'image_url')
          .map(part => part.image_url?.url).filter(url => typeof url === 'string') : [])
        .map(url => {
          const match = /^data:image\/(png|jpeg|webp);base64,(.+)$/.exec(url);
          return match ? createHash('sha256').update(Buffer.from(match[2], 'base64')).digest('hex') : null;
        });
      const observation = { markers, roles: messages.map(message => message.role), imageHashes,
        toolMessages: messages.slice(lastUser + 1).filter(message => message.role === 'tool').length };
      requestObservations.push(observation);
      lastImageHashes = imageHashes;
      const barrier = armedBarrier;
      if (barrier && (!barrier.matches || barrier.matches(observation))) {
        armedBarrier = undefined;
        barrier.enteredResolve(observation);
        await barrier.released;
      }
      const retryKey = /\bretry-once(?: (?:live|saved|stale|tools))?\b/u.exec(userContent)?.[0];
      if (retryKey) {
        const count = (retryCounts.get(retryKey) || 0) + 1;
        retryCounts.set(retryKey, count);
        if (count === 1) {
          response.writeHead(503, { 'content-type': 'application/json', 'x-should-retry': 'false' });
          response.end(JSON.stringify({ error: { message: 'LOCAL_TEST_PRIVATE' } }));
          return;
        }
      }
      if (input.includes('provider failure')) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'LOCAL_TEST_PRIVATE' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = { id: `chatcmpl-${calls}`, object: 'chat.completion.chunk', created: 0, model };
      const chunk = (delta, finish_reason = null, usage) =>
        response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }], ...(usage && { usage }) })}\n\n`);
      const prompt = fixturePrompt(user?.content);
      if (markers.includes('usage')) {
        chunk({ role: 'assistant', content: 'Usage fixture reply.' });
        const promptTokens = userContent.includes('usage compact fixture') ? 24_000 : 512;
        chunk({}, 'stop', { prompt_tokens: promptTokens, completion_tokens: 128, total_tokens: promptTokens + 128 });
        response.end('data: [DONE]\n\n');
        return;
      }
      const mentionInput = messages.findLast(message => message.role === 'user' && !userText(message).includes('<file path="'));
      if (userText(mentionInput).includes('file mention fixture')) {
        const mentionMarkers = ['MENTION-NORTH', 'MENTION-SOUTH', 'MENTION-LAUNCH', 'MENTION-OUTSIDE', 'NORTH-FILE-MARKER', 'SOUTH-FILE-MARKER']
          .filter(marker => messages.some(message => userText(message).includes(marker)));
        chunk({ role: 'assistant', content: `Fixture file context: ${mentionMarkers.join(', ') || 'none'}` }, 'stop');
        response.end('data: [DONE]\n\n');
        return;
      }
      if (userContent.includes('FIXTURE_BROWSER_PLAN_FLOW')) {
        const tail = messages.slice(lastUser + 1);
        const browserTool = tools?.find(tool => tool.function?.name === 'desktop_browser')?.function;
        if (userContent.includes('Plan approved.')) {
          const toolResults = tail.filter(message => message.role === 'tool');
          const browserActions = browserTool?.parameters?.properties?.action?.enum;
          if (!Array.isArray(browserActions) || !browserActions.includes('reload') || !browserActions.includes('click')) {
            chunk({ role: 'assistant', content: `PLAN_BROWSER_EXEC_TOOL_MISMATCH ${JSON.stringify(
              browserTool?.parameters?.properties?.action?.enum || tools?.map(entry => entry.function?.name) || [])}` }, 'stop');
          } else if (toolResults.length === 0) {
            chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `plan_browser_reload_${calls}`, type: 'function',
              function: { name: 'desktop_browser', arguments: '{"action":"reload"}' } }] });
            chunk({}, 'tool_calls');
          } else if (toolResults.length === 1) {
            const content = JSON.stringify(toolResults[0].content);
            if (content.includes('read-only') || content.includes('Open the Browser tab')) {
              chunk({ role: 'assistant', content: `PLAN_BROWSER_EXECUTION_FAILED ${content.slice(0, 500)}` }, 'stop');
            } else {
              chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `plan_browser_snapshot_${calls}`, type: 'function',
                function: { name: 'desktop_browser', arguments: '{"action":"snapshot"}' } }] });
              chunk({}, 'tool_calls');
            }
          } else if (toolResults.length >= 2) {
            const content = JSON.stringify(toolResults[1].content);
            const ok = content.includes('Plan browser fixture heading');
            chunk({ role: 'assistant', content: ok ? 'PLAN_BROWSER_EXECUTION_READY' :
              `PLAN_BROWSER_EXECUTION_FAILED ${content.slice(0, 500)}` }, 'stop');
          } else {
            chunk({ role: 'assistant', content: `PLAN_BROWSER_EXECUTION_FAILED ${JSON.stringify(toolResults[0].content)}` }, 'stop');
          }
          response.end('data: [DONE]\n\n');
          return;
        }
        const lastCallName = tail.findLast(message => message.role === 'assistant' && message.tool_calls?.length)
          ?.tool_calls.at(-1)?.function?.name;
        const writeTool = tools?.find(tool => tool.function?.name === 'write')?.function;
        if (lastCallName === 'write') {
          const bashTool = tools?.find(tool => tool.function?.name === 'bash')?.function;
          const commandKey = Object.keys(bashTool?.parameters?.properties || {})
            .find(name => /command|cmd/iu.test(name)) || 'command';
          chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `plan_browser_propose_${calls}`, type: 'function',
            function: { name: 'bash', arguments: JSON.stringify({ [commandKey]: 'propose "fixture browser"' }) } }] });
          chunk({}, 'tool_calls');
        } else if (!lastCallName && writeTool) {
          const fields = Object.keys(writeTool.parameters?.properties || {});
          const pathKey = fields.find(name => /path|file/iu.test(name)) || 'path';
          const contentKey = fields.find(name => /content|text/iu.test(name)) || 'content';
          chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `plan_browser_write_${calls}`, type: 'function',
            function: { name: 'write', arguments: JSON.stringify({
              [pathKey]: 'local://fixture-browser-plan.md',
              [contentKey]: '# Browser Plan\n\nFIXTURE_BROWSER_PLAN_FLOW\n\n## Steps\n\n1. Verify browser access after approval.\n',
            }) } }] });
          chunk({}, 'tool_calls');
        } else {
          chunk({ role: 'assistant', content: 'PLAN_BROWSER_PLAN_WRITE_MISSING' }, 'stop');
        }
        response.end('data: [DONE]\n\n');
        return;
      }
      if (userContent.includes('FIXTURE_PLAN_BROWSER_SNAPSHOT')) {
        const tool = tools?.find(entry => entry.function?.name === 'desktop_browser')?.function;
        const toolResults = messages.slice(lastUser + 1).filter(message => message.role === 'tool');
        const visibleTab = userContent.includes('(visible tab)');
        const callBrowser = action => chunk({ role: 'assistant', tool_calls: [{ index: 0,
          id: `call_browser_${calls}_${toolResults.length}`, type: 'function',
          function: { name: 'desktop_browser', arguments: JSON.stringify({ action }) } }] });
        if (!tool?.parameters?.properties?.action?.enum?.includes('snapshot')) {
          chunk({ role: 'assistant', content: `PLAN_BROWSER_TOOL_MISSING_OR_WRITABLE ${JSON.stringify(
            tool?.parameters ?? tools?.map(entry => entry.function?.name) ?? [])}` }, 'stop');
        } else if (!visibleTab) {
          if (toolResults.length === 0) {
            callBrowser('snapshot');
            chunk({}, 'tool_calls');
          } else {
            const content = JSON.stringify(toolResults[0].content);
            const marker = content.includes('Open the Browser tab in this chat') ? 'PLAN_BROWSER_TAB_REQUIRED' : 'PLAN_BROWSER_FAILED';
            chunk({ role: 'assistant', content: marker }, 'stop');
          }
        } else if (toolResults.length === 0) {
          callBrowser('reload');
          chunk({}, 'tool_calls');
        } else if (toolResults.length === 1) {
          const content = JSON.stringify(toolResults[0].content);
          if (content.includes('read-only')) {
            callBrowser('snapshot');
            chunk({}, 'tool_calls');
          } else {
            chunk({ role: 'assistant', content: `PLAN_BROWSER_WRITABLE_IN_PLAN ${content.slice(0, 500)}` }, 'stop');
          }
        } else {
          const content = JSON.stringify(toolResults[1].content);
          const marker = content.includes('Plan browser fixture heading') ? 'PLAN_BROWSER_PAGE_VISIBLE'
            : `PLAN_BROWSER_FAILED ${content.slice(0, 500)}`;
          chunk({ role: 'assistant', content: marker }, 'stop');
        }
        response.end('data: [DONE]\n\n');
        return;
      }
      const workspaceReply = workspaceReplies.get(prompt) ?? generatedSiteReply(prompt) ?? generatedImageReply(prompt);
      if (workspaceReply) {
        chunk({ role: 'assistant', content: workspaceReply }, 'stop');
        response.end('data: [DONE]\n\n');
        return;
      }
      const computerEntry = (() => {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]?.role !== 'user') continue;
          const candidate = fixturePrompt(messages[i].content);
          if (computerPrompts.has(candidate)) return { index: i, prompt: candidate };
        }
        return null;
      })();
      if (computerEntry) {
        const computerPrompt = computerEntry.prompt;
        const computerLastUser = computerEntry.index;
        const end = () => response.end('data: [DONE]\n\n');
        const fail = message => { chunk({ role: 'assistant', content: message }, 'stop'); return end(); };
        const tail = messages.slice(computerLastUser + 1);
        const toolMessages = tail.filter(message => message.role === 'tool');
        const parseResult = message => {
          const raw = userText(message);
          const start = raw.indexOf('{');
          if (start < 0) return { raw, parsed: null };
          try { return { raw, parsed: JSON.parse(raw.slice(start)) }; } catch { return { raw, parsed: null }; }
        };
        const results = toolMessages.map(parseResult);
        const lastCall = tail.findLast(message => message.role === 'assistant' && Array.isArray(message.tool_calls))?.tool_calls?.[0];
        const requestedName = lastCall?.function?.name;
        if (requestedName && requestedName !== 'computer_use_linux') return fail('Fixture unexpected tool: ' + requestedName);
        if (results.length !== toolMessages.length) return fail('Fixture result correlation failed.');
        const nextCall = (name, args) => {
          const matches = (tools || []).filter(tool => tool.function?.name === name);
          if (matches.length === 0) return fail('Fixture tool not advertised: ' + name);
          if (matches.length > 1) return fail('Fixture duplicate tool definitions: ' + name + ' x' + matches.length);
          const definition = matches[0].function;
          chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `computer_${calls}_${results.length}`, type: 'function',
            function: { name, arguments: JSON.stringify(args) } }] });
          chunk({}, 'tool_calls');
          return end();
        };
        const listWindows = index => results[index]?.parsed;
        const toolReason = index => (results[index]?.raw || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        const alphaFrom = parsed => parsed?.windows?.find(window => window.title === 'OMP Fixture Alpha') || null;
        const axFrom = index => results[index]?.parsed;
        const step = results.length;
        if (computerPrompt === 'fixture computer observe' || computerPrompt === 'fixture computer observe again' || computerPrompt === 'fixture resume observe') {
          if (step === 0) return nextCall('computer_use_linux', { action: 'list_windows' });
          const alpha = alphaFrom(listWindows(0));
          if (!alpha) {
            const reason = toolReason(0);
            return fail('Fixture Alpha window not observed.' + (reason ? ' ' + reason : ''));
          }
          if (step === 1) return nextCall('computer_use_linux', { action: 'get_app_state', window_id: alpha.window_id });
          const ax = axFrom(1);
          if (!ax?.observation_id) return fail('Fixture accessibility observation missing.');
          const names = (ax.accessibility_tree || []).map(node => node.name).filter(Boolean);
          chunk({ role: 'assistant', content: `COMPUTER-OBSERVE:${alpha.title}:${names.includes('Alpha entry') && names.includes('Alpha button') ? 'markers-present' : 'markers-missing'}` }, 'stop');
          return end();
        }
        if (computerPrompt === 'fixture computer set value' || computerPrompt === 'fixture computer perform action') {
          if (step === 0) return nextCall('computer_use_linux', { action: 'list_windows' });
          const alpha = alphaFrom(listWindows(0));
          if (!alpha) {
            const reason = toolReason(0);
            return fail('Fixture Alpha window not observed.' + (reason ? ' ' + reason : ''));
          }
          if (step === 1) return nextCall('computer_use_linux', { action: 'get_app_state', window_id: alpha.window_id });
          const ax = axFrom(1);
          if (!ax?.observation_id) return fail('Fixture accessibility observation missing.');
          const targetName = computerPrompt === 'fixture computer set value' ? 'Alpha entry' : 'Alpha button';
          const target = (ax.accessibility_tree || []).find(node => node.name === targetName);
          if (!target) return fail(`Fixture ${targetName} not observed.`);
          if (step === 2) {
            return nextCall('computer_use_linux', computerPrompt === 'fixture computer set value'
              ? { action: 'set_value', observation_id: ax.observation_id, element_index: target.index, value: 'OMP-CU-42' }
              : { action: 'perform_action', observation_id: ax.observation_id, element_index: target.index });
          }
          chunk({ role: 'assistant', content: 'COMPUTER-TOOL-DONE' }, 'stop');
          return end();
        }
        if (computerPrompt === 'fixture computer screenshot') {
          if (step === 0) return nextCall('computer_use_linux', { action: 'screenshot' });
          const caption = results[0]?.parsed;
          if (!caption?.observation_id) return fail('Fixture screenshot missing.');
          chunk({ role: 'assistant', content: `COMPUTER-SHOT:${caption.width}x${caption.height}:${caption.coordinate_width}:${caption.scale}:${caption.cropped_to_window}` }, 'stop');
          return end();
        }
        if (computerPrompt === 'fixture computer coordinate type') {
          if (step === 0) return nextCall('computer_use_linux', { action: 'list_windows' });
          const alpha = alphaFrom(listWindows(0));
          if (!alpha) {
            const reason = toolReason(0);
            return fail('Fixture Alpha window not observed.' + (reason ? ' ' + reason : ''));
          }
          if (step === 1) return nextCall('computer_use_linux', { action: 'get_app_state', window_id: alpha.window_id });
          const ax = axFrom(1);
          const entry = (ax?.accessibility_tree || []).find(node => node.name === 'Alpha entry');
          if (!ax?.observation_id || !entry?.bounds) return fail('Fixture Alpha entry not observed.');
          if (step === 2) return nextCall('computer_use_linux', { action: 'activate_window', window_id: alpha.window_id });
          if (step === 3) return nextCall('computer_use_linux', { action: 'list_windows' });
          const listed = listWindows(3)?.windows?.find(window => window.window_id === alpha.window_id);
          if (!listed?.bounds) return fail('Fixture Alpha window bounds missing after activation.');
          if (step === 4) return nextCall('computer_use_linux', { action: 'screenshot', window_id: alpha.window_id });
          const shot = results[4]?.parsed;
          if (!shot?.observation_id) return fail('Fixture window screenshot missing.');
          if (step === 5) {
            const screenX = entry.bounds.x + entry.bounds.width / 2;
            const screenY = entry.bounds.y + entry.bounds.height / 2;
            const captureX = screenX - listed.bounds.x;
            const captureY = screenY - listed.bounds.y;
            const pixelX = Math.round(captureX * shot.scale);
            const pixelY = Math.round(captureY * shot.scale);
            if (pixelX < 0 || pixelY < 0 || pixelX >= shot.width || pixelY >= shot.height) return fail('Fixture entry is outside the window screenshot.');
            return nextCall('computer_use_linux', { action: 'click', observation_id: shot.observation_id, x: pixelX, y: pixelY });
          }
          if (step === 6) return nextCall('computer_use_linux', { action: 'list_windows' });
          if (step === 7) return nextCall('computer_use_linux', { action: 'type_text', window_id: alpha.window_id, text: 'TYPED-BY-CLICK' });
          chunk({ role: 'assistant', content: 'COMPUTER-TOOL-DONE' }, 'stop');
          return end();
        }
        if (computerPrompt === 'fixture computer move resize') {
          if (step === 0) return nextCall('computer_use_linux', { action: 'list_windows' });
          const alpha = alphaFrom(listWindows(0));
          if (!alpha) {
            const reason = toolReason(0);
            return fail('Fixture Alpha window not observed.' + (reason ? ' ' + reason : ''));
          }
          if (step === 1) return nextCall('computer_use_linux', { action: 'move_window', window_id: alpha.window_id, x: 120, y: 140 });
          if (step === 2) return nextCall('computer_use_linux', { action: 'list_windows' });
          if (step === 3) return nextCall('computer_use_linux', { action: 'resize_window', window_id: alpha.window_id, width: 420, height: 240 });
          if (step === 4) return nextCall('computer_use_linux', { action: 'list_windows' });
          const final = listWindows(4)?.windows?.find(window => window.window_id === alpha.window_id);
          if (!final?.bounds) return fail('Fixture final window bounds missing.');
          chunk({ role: 'assistant', content: `COMPUTER-MOVE-RESIZE:${final.bounds.x}:${final.bounds.y}:${final.bounds.width}:${final.bounds.height}` }, 'stop');
          return end();
        }
        return fail('Fixture computer prompt unsupported.');
      }
      if (prompt === 'fixture autoresearch sequence') {
        const steps = ['init', 'run', 'keep', 'run', 'discard', 'notes'].map(step => toolPrompts.get('fixture research ' + step)[0]);
        const results = messages.slice(lastUser + 1).filter(message => message.role === 'tool');
        for (const result of results) if (!receipts.some(receipt => receipt.id === result.tool_call_id))
          receipts.push({ prompt, id: result.tool_call_id, content: userText(result) });
        const step = steps[results.length];
        if (!step) chunk({ role: 'assistant', content: 'AUTORESEARCH-SEQUENCE-COMPLETE' }, 'stop');
        else {
          const [name, args] = step;
          const definition = tools?.find(tool => tool.function?.name === name)?.function;
          if (!definition) chunk({ role: 'assistant', content: 'Fixture tool not advertised: ' + name }, 'stop');
          else {
            chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `research_${calls}_${results.length}`, type: 'function',
              function: { name, arguments: JSON.stringify(definition.parameters?.required?.includes('i') ? { i: 'Fixture experiment iteration', ...args } : args) } }] });
            chunk({}, 'tool_calls');
          }
        }
        response.end('data: [DONE]\n\n');
        return;
      }
      let specs = toolPrompts.get(prompt);
      // Installed OMP versions may lazily expose the browser skill through the
      // ordinary shell tool instead of advertising desktop_browser directly.
      // Exercise its actual profile-scoped helper, not a fake snapshot.
      if (prompt === 'fixture assistant browser snapshot' &&
          !tools?.some(tool => tool.function?.name === 'desktop_browser')) {
        const bash = tools?.find(tool => tool.function?.name === 'bash')?.function;
        const commandKey = bash?.parameters?.properties?.command ? 'command' : 'cmd';
        specs = [['bash', { [commandKey]: 'helper="$HOME/.omp/profiles/qa/agent/skills/browser-use/scripts/browser-use.cjs"; test -f "$helper" || helper="$HOME/.omp/agent/skills/browser-use/scripts/browser-use.cjs"; node "$helper" snapshot' }]];
      }
      if (specs) {
        const end = () => response.end('data: [DONE]\n\n');
        const tail = messages.slice(lastUser + 1);
        if (!tail.length) {
          const definitions = specs.map(([name]) => tools?.find(tool => tool.function?.name === name)?.function);
          if (definitions.some(def => !def)) {
            chunk({ role: 'assistant', content: 'Fixture tool not advertised.' }, 'stop');
            return end();
          }
          const ids = specs.map((_, index) => `call_${calls}_${index}`);
          issued.set(ids[0], { prompt, ids });
          chunk({ role: 'assistant', tool_calls: specs.map(([name, args], index) => ({
            index, id: ids[index], type: 'function', function: { name, arguments: JSON.stringify(
              definitions[index].parameters?.required?.includes('i') ? { i: `Checking fixture ${name}`, ...args } : args) },
          })) });
          chunk({}, 'tool_calls');
        } else {
          const requested = tail.find(message => message.role === 'assistant')?.tool_calls;
          const batch = issued.get(requested?.[0]?.id);
          const results = tail.filter(message => message.role === 'tool');
          if (!batch || batch.prompt !== prompt || results.length !== batch.ids.length ||
              !batch.ids.every((id, index) => requested[index]?.id === id && results.some(result => result.tool_call_id === id))) {
            chunk({ role: 'assistant', content: 'Fixture result correlation failed.' }, 'stop');
          } else {
            for (const result of results) receipts.push({ prompt, id: result.tool_call_id, content: userText(result) });
            issued.delete(batch.ids[0]);
            chunk({ role: 'assistant', content: `Fixture received: ${batch.ids.join(', ')}` });
            chunk({}, 'stop');
          }
        }
        return end();
      }
      if (input.includes('scroll follow fixture')) {
        chunk({ role: 'assistant', content: 'BEGIN-SCROLL\n\n' });
        for (let i = 0; i < 36; i++) {
          await new Promise(resolve => setTimeout(resolve, 20));
          if (response.destroyed) return;
          chunk({ content: `Paragraph ${i}: ` + 'scroll follow text '.repeat(16) + '\n\n' });
        }
        chunk({ content: 'END-SCROLL\n' });
        chunk({}, 'stop');
        response.end('data: [DONE]\n\n');
        return;
      }
      if (input.includes('image check')) {
        const count = messages.flatMap(message => Array.isArray(message.content) ?
          message.content.filter(part => part.type === 'image_url') : []).length;
        chunk({ role: 'assistant', content: `RECEIVED_IMAGES:${count}` });
        chunk({}, 'stop');
        response.end('data: [DONE]\n\n');
        return;
      }
      if (input.includes('large reply')) {
        chunk({ role: 'assistant', content: 'BEGIN-LARGE:' });
        for (let offset = 0; offset < LONG_LINE_COUNT; offset += 1000) {
          const lines = Array.from({ length: 1000 }, (_, index) =>
            createHash('sha256').update(String(offset + index)).digest('hex') + '\n');
          chunk({ content: lines.join('') });
        }
        chunk({ content: ':END-LARGE' });
        chunk({}, 'stop');
        response.end('data: [DONE]\n\n');
        return;
      }
      chunk({ role: 'assistant', content: 'Hello ' });
      if (input.includes('slow reply')) return;
      const finish = setTimeout(() => {
        if (response.destroyed) return;
        chunk({ content: 'from OMP.' });
        chunk({}, 'stop');
        response.end('data: [DONE]\n\n');
      }, userContent.replace(dateReminder, '') === 'queue review' ? 20000 : 75);
      response.once('close', () => clearTimeout(finish));
    });
  });
  Object.defineProperty(server, 'completionCalls', { get: () => calls });
  Object.defineProperty(server, 'lastCompletionModel', { get: () => lastCompletionModel });
  Object.defineProperty(server, 'lastImageHashes', { get: () => lastImageHashes });
  Object.defineProperty(server, 'requestObservations', { get: () => requestObservations.slice() });
  Object.defineProperty(server, 'toolReceipts', { get: () => receipts.slice() });
  server.holdNextReply = holdNextReply;
  return server;
}

if (require.main === module) {
  const port = Number(process.argv[2] || 8765);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('Usage: node scripts/local-text-provider.cjs [loopback-port]');
    process.exitCode = 2;
  } else {
    const server = createServer();
    server.on('error', error => {
      if (error.code === 'EADDRINUSE') {
        console.error(`Port ${port} is already in use. Leave that service running; choose another port and set the same port in your disposable models.yml baseUrl.`);
      } else {
        console.error(`Could not start the loopback text fixture on port ${port} (${error.code || 'unknown error'}).`);
      }
      process.exitCode = 1;
    });
    server.listen(port, '127.0.0.1', () => {
      console.log(`Local text fixture listening on http://127.0.0.1:${port}/v1`);
    });
  }
}

module.exports = { createServer, LONG_BODY_LENGTH };
