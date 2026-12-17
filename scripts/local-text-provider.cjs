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
  ['fixture read', [['read', { path: 'marker.txt' }]]],
  ['fixture write', [['write', { path: 'approved.txt', content: 'APPROVED\n' }]]],
  ['fixture edit feed', [['edit', { input: '*** Begin Patch\n*** Update File: change.txt\n@@\n-before\n+after\n*** End Patch' }]]],
  ['fixture missing', [['read', { path: 'missing-marker.txt' }]]],
  ['fixture pair', [['read', { path: 'marker.txt' }], ['read', { path: 'missing-marker.txt' }]]],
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

// OMP prepends its date/cwd reminder to the first user turn. It is either a separate
// text part or (for a string message) the exact reminder plus two newlines. Only a
// complete fixture command can match, never a substring of a reminder, image or prose.
const dateReminder = /^<system-reminder>\nToday: [^\n]+; current working directory: '[^\n]*'\. Do not repeat this information in your reply\.\n<\/system-reminder>\n\n/;
function fixturePrompt(content) {
  const match = text => {
    const candidate = text.replace(dateReminder, '');
    return candidate === 'fixture autoresearch sequence' || toolPrompts.has(candidate) || workspaceReplies.has(candidate) || generatedSiteReply(candidate) !== undefined ?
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
      const observation = { markers, roles: messages.map(message => message.role), imageHashes };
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
      const workspaceReply = workspaceReplies.get(prompt) ?? generatedSiteReply(prompt);
      if (workspaceReply) {
        chunk({ role: 'assistant', content: workspaceReply }, 'stop');
        response.end('data: [DONE]\n\n');
        return;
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
      const specs = toolPrompts.get(prompt);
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
