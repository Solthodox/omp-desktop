const assert = require('node:assert/strict');
const { test } = require('node:test');

test('Ask serializes forms and acknowledges a repeated response without redelivering it', async () => {
  const { installAskFormBridge } = await import('./ask-form-bridge.mjs');
  const events = new Map(), delivered = [], sent = [];
  let tool;
  const pi = {
    pi: { settings: {}, BUILTIN_TOOLS: { ask: () => ({
      name: 'ask', async execute(_id, params, _signal, _onUpdate, ctx) {
        const result = await ctx.ui.formDialog(params.html);
        delivered.push(result);
        return result;
      }
    }) } },
    registerTool: value => { tool = value; },
    on: (name, fn) => events.set(name, fn),
  };
  const answer = installAskFormBridge(pi, message => { sent.push(message); return true; });
  const ctx = { agent: { kind: 'main' }, hasUI: true, ui: {}, sessionModes: { getState: () => ({}) }, abort() {} };
  const execute = id => tool.execute(id, { html: '<form>' + id + '</form>' }, undefined, undefined, ctx);
  const first = execute('first'), second = execute('second');
  await new Promise(resolve => setImmediate(resolve));
  const opened = () => sent.filter(message => message.type === 'ask_form');
  assert.equal(opened().length, 1);
  const id = opened()[0].id;
  assert.equal(answer(id, { choice: 'answer' }), true);
  assert.equal(answer(id, { choice: 'duplicate' }), true);
  assert.deepEqual(await first, { data: { choice: 'answer' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened().length, 2);
  assert.equal(answer(opened()[1].id, undefined), true);
  assert.equal(await second, undefined);
  assert.deepEqual(delivered, [{ data: { choice: 'answer' } }, undefined]);
  events.get('session_switch')({}, ctx);
  assert.equal(answer(id, { choice: 'stale' }), false);
});
