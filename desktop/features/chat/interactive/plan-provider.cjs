const http = require('node:http');

const MAX_BODY = 1024 * 1024;
function createPlanProvider({ respond }) {
  if (typeof respond !== 'function') throw new TypeError('A deterministic plan fixture responder is required.');
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) { res.writeHead(413).end(); return; }
      chunks.push(chunk);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { res.writeHead(400).end(); return; }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'plan-fixture', object: 'model', owned_by: 'local-fixture' }] }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    requests.push(body);
    let answer;
    try { answer = await respond(body, requests.length); }
    catch { res.writeHead(500).end(); return; }
    if (!answer || typeof answer !== 'object' || !answer.message || typeof answer.message !== 'object') {
      res.writeHead(500).end(); return;
    }
    const id = `plan-fixture-${requests.length}`;
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, object: 'chat.completion', created: 1, model: body.model || 'plan-fixture',
        choices: [{ index: 0, message: answer.message, finish_reason: answer.finish_reason || 'stop' }], usage }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const delta = {};
    if (typeof answer.message.content === 'string') delta.content = answer.message.content;
    if (Array.isArray(answer.message.tool_calls)) {
      delta.tool_calls = answer.message.tool_calls.map((call, index) => ({
        index, id: call.id || `call-${index}`, type: 'function', function: call.function,
      }));
    }
    const chunk = (value, finish_reason = null) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1,
      model: body.model || 'plan-fixture', choices: [{ index: 0, delta: value, finish_reason }] })}\n\n`;
    res.write(chunk({ role: 'assistant', ...delta }));
    res.write(chunk({}, answer.finish_reason || (answer.message.tool_calls ? 'tool_calls' : 'stop')));
    res.end('data: [DONE]\n\n');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server, requests,
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        close: () => new Promise((done, fail) => server.close(error => error ? fail(error) : done())),
      });
    });
  });
}

module.exports = { createPlanProvider };
