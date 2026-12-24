const assert = require('node:assert/strict');
const { test } = require('node:test');

const load = () => import('./native-review.mjs');
const labels = ['1. Review against a base branch (PR Style)', '2. Review uncommitted changes',
  '3. Review a specific commit', '4. Review a specific PR/MR', '5. Custom review instructions'];
const request = '## Code Review Request\n\nNATIVE FIXTURE REQUEST';
function fixture(execute) {
  const manager = {};
  const command = { name: 'review', execute };
  const session = { customCommands: [{ command, path: 'bundled:review', resolvedPath: 'bundled:review', source: 'bundled' }] };
  return { session, ctx: { sessionManager: manager }, current: async () => true };
}
test('only the loaded native local review target generates the request', async () => {
  const { resolveNativeReview } = await load();
  const base = fixture(async (args, ctx, raw) => {
    assert.deepEqual(args, []); assert.equal(raw, '');
    assert.ok(ctx.hasUI); assert.equal(ctx.sessionManager, base.ctx.sessionManager);
    assert.equal(await ctx.ui.select('Review Mode', labels), labels[1]);
    return request;
  });
  assert.deepEqual(await resolveNativeReview({ ...base, kind: 'uncommitted' }), { status: 'ready', prompt: request });
});
test('native branch and commit pickers are listed without sending a review and verify the exact selected option again', async () => {
  const { resolveNativeReview } = await load();
  for (const [kind, first, title, options] of [
    ['base', labels[0], 'Select base branch to compare against', ['main', 'origin/main']],
    ['commit', labels[2], 'Select commit to review', ['abc123 fix parser', 'def456 initial']],
  ]) {
    let chosen;
    const base = fixture(async (_, { ui }) => {
      assert.equal(await ui.select('Review Mode', labels), first);
      chosen = await ui.select(title, [...options, 'unsafe\nlabel']);
      return chosen ? request : undefined;
    });
    assert.deepEqual(await resolveNativeReview({ ...base, kind, listing: true }), { status: 'ready', options });
    assert.equal(chosen, undefined);
    assert.deepEqual(await resolveNativeReview({ ...base, kind, target: options[0] }), { status: 'ready', prompt: request });
    assert.equal(chosen, options[0]);
    assert.equal((await resolveNativeReview({ ...base, kind, target: 'not offered' })).status, 'refused');
    assert.equal(chosen, undefined);
  }
});
test('missing/overridden command, unexpected menu, changed identity, and returned errors fail closed', async () => {
  const { resolveNativeReview } = await load();
  const base = fixture(async (_, { ui }) => {
    await ui.select('Review Mode', labels);
    return request;
  });
  const overrides = [{ customCommands: [] }, { customCommands: [{
    ...base.session.customCommands[0], source: 'project',
  }] }, { ...base.session, extensionRunner: { getCommand: () => ({}) } }];
  for (const session of overrides)
    assert.equal((await resolveNativeReview({ ...base, session, kind: 'uncommitted' })).status, 'unavailable');
  let current = true;
  const stale = fixture(async (_, { ui }) => {
    await ui.select('Review Mode', labels); current = false; return request;
  });
  assert.equal((await resolveNativeReview({ ...stale, kind: 'uncommitted', current: async () => current })).status, 'refused');
  for (const [scenario, expected] of [
    [async (_, { ui }) => { await ui.select('Unexpected picker', labels); return request; }, 'unavailable'],
    [async (_, { ui }) => { await ui.select('Review Mode', labels); return 'fatal error'; }, 'unavailable'],
    [async (_, { ui }) => { await ui.select('Review Mode', labels); return undefined; }, 'empty'],
    [async () => { throw new Error('secret'); }, 'unavailable'],
  ]) assert.equal((await resolveNativeReview({ ...fixture(scenario), kind: 'uncommitted' })).status, expected);
});
test('empty diff and invalid targets are not provider requests', async () => {
  const { resolveNativeReview } = await load();
  const base = fixture(async (_, { ui }) => {
    await ui.select('Review Mode', labels);
    ui.notify('No reviewable files (all changes filtered out)', 'warning');
  });
  assert.equal((await resolveNativeReview({ ...base, kind: 'uncommitted' })).status, 'empty');
  assert.equal((await resolveNativeReview({ ...base, kind: 'commit' })).status, 'refused');
  assert.equal((await resolveNativeReview({ ...base, kind: 'pr' })).status, 'refused');
});
