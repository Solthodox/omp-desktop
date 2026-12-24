'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMissionControlRegistry } = require('./registry.cjs');

const meta = (profileKey = 'default', project = 'demo', chat = 'Test chat') => ({ profileKey, project, chat });
const run = (title = 'Working') => ({ kind: 'run', source: 'chat', state: 'running', title });
const result = (state = 'succeeded', title = 'Turn finished') => ({ kind: 'outcome', source: 'chat', state, title });
const ask = (title = 'Answer a question') => ({ kind: 'decision', source: 'question', state: 'waiting', title });
const pick = ({ id, revision }) => ({ id, revision });
const only = (r, profile = 'default') => {
  const { rows } = r.snapshot(profile); assert.equal(rows.length, 1); return rows[0];
};

test('native turn transitions update one immutable item; reading never changes, calls or resolves it', () => {
  const changes = [];
  let time = 100;
  const r = createMissionControlRegistry({ now: () => time++, onChange: (...args) => changes.push(args) });
  const writer = {};
  assert.equal(r.attach(writer, meta()), true);
  assert.equal(r.attach(writer, meta()), true);
  assert.deepEqual(changes, []);
  assert.equal(r.upsert(writer, 'turn-1', run()), true);
  const first = only(r), selected = pick(first);
  assert.equal(first.updatedAt, 100);
  assert.deepEqual(r.lookup('default', selected), { ownerRef: writer, key: 'turn-1', row: first });
  for (let i = 0; i < 50; i++) assert.equal(r.upsert(writer, 'turn-1', run()), false);
  assert.equal(only(r), first);
  assert.throws(() => { first.canReveal = false; }, TypeError);
  r.snapshot('default').rows.length = 0; // mutating a returned array cannot alter the registry
  assert.equal(only(r), first);
  assert.equal(r.upsert(writer, 'turn-1', result()), true);
  const done = only(r);
  assert.deepEqual([done.id, done.revision, done.updatedAt, done.kind, done.state],
    [first.id, first.revision + 1, 101, 'outcome', 'succeeded']);
  assert.equal(r.lookup('default', selected), null);
  assert.equal(r.lookup('default', pick(done)).ownerRef, writer);
  for (const old of [run(), result('failed'), result('unknown')]) assert.equal(r.upsert(writer, 'turn-1', old), false);
  assert.deepEqual(changes, [['default', 1], ['default', 2]]);
});

test('same session labels, owner-local keys and simultaneous decisions stay distinct across views and profiles', () => {
  const r = createMissionControlRegistry(), a = {}, b = {}, other = {};
  r.attach(a, meta()); r.attach(b, meta()); r.attach(other, meta('private'));
  r.upsert(a, 'ask1', ask()); r.upsert(b, 'ask1', ask()); r.upsert(other, 'ask1', ask());
  const [aRow, bRow] = r.snapshot('default').rows;
  const otherRow = only(r, 'private');
  assert.equal(r.lookup('default', pick(aRow)).ownerRef, a);
  assert.equal(r.lookup('default', pick(bRow)).ownerRef, b);
  assert.equal(r.lookup('private', pick(aRow)), null);
  assert.equal(r.lookup('default', pick(otherRow)), null);
  assert.equal(r.attach(a, meta('private')), false, 'no scope rebinding with an old owner token');
  const before = r.snapshot('default');
  r.remove(other, 'ask1');
  assert.deepEqual(r.snapshot('default'), before, 'different profile events do not invalidate this snapshot');
  assert.equal(r.remove({}, 'ask1'), false);
  assert.equal(r.remove(a, 'ask1'), true);
  assert.equal(r.remove(a, 'ask1'), false);
  assert.equal(r.upsert(a, 'ask1', ask()), false, 'a late request must not resurrect a resolved decision');
  assert.equal(r.lookup('default', pick(aRow)), null);
  assert.equal(only(r).id, bRow.id);
});

test('owner retirement purges all rows; late callbacks cannot mutate a replacement or resurrect a stale action', () => {
  const r = createMissionControlRegistry({ makeId: () => 'fixed' }), a = {}, replacement = {};
  r.attach(a, meta()); r.upsert(a, 'ask', ask()); r.upsert(a, 'run1', result());
  const old = r.snapshot('default');
  assert.equal(r.retire(a), true);
  assert.equal(r.retire(a), false);
  assert.equal(r.snapshot('default').revision, old.revision + 1);
  assert.deepEqual(r.snapshot('default').rows, []);
  assert.equal(r.attach(a, meta()), false);
  assert.equal(r.upsert(a, 'ask', ask()), false);
  assert.equal(r.remove(a, 'ask'), false);
  assert.equal(r.attach(replacement, meta()), true);
  r.upsert(replacement, 'ask', ask());
  const active = only(r);
  for (const stale of old.rows) {
    assert.notEqual(active.id, stale.id);
    assert.equal(r.lookup('default', pick(stale)), null);
  }
});

test('derived DTO exposes only fixed fields, bounded safe text and no raw payloads or path', () => {
  const r = createMissionControlRegistry();
  const owner = { privateOwner: '/private/home' };
  r.attach(owner, meta('/private/profile', '/real/home/secret-project', 'Fixture\u001b[31m red\u001b[0m\nname\u202e'));
  r.upsert(owner, '/private/key/abc', { ...ask('Review C:\\secret\\task'), args: { secret: 'never-project' }, token: 'never-project' });
  const row = only(r, '/private/profile');
  assert.deepEqual(Object.keys(row).sort(),
    ['id', 'revision', 'kind', 'source', 'state', 'title', 'project', 'chat', 'updatedAt', 'canReveal'].sort());
  assert.equal(row.project, 'Workspace'); assert.equal(row.title, 'Input needed'); assert.equal(row.chat, 'Fixture red name');
  assert.doesNotMatch(JSON.stringify(r.snapshot('/private/profile')), /private|secret|never-project|\\u001b/);
  r.upsert(owner, 'other', run('a'.repeat(160)));
  assert.equal(r.snapshot('/private/profile').rows[1].title.length, 120);
});

test('malformed inputs and forged/obsolete selectors fail closed without mutating the registry', () => {
  const r = createMissionControlRegistry(), w = {};
  for (const value of [null, undefined, [], 'owner', 42]) assert.equal(r.attach(value, meta()), false);
  for (const key of ['', 'x'.repeat(8193), {}, undefined]) assert.equal(r.attach({}, meta(key === undefined ? null : key)), false);
  assert.equal(r.attach(w, meta()), true);
  for (const key of ['', 'x'.repeat(513), null]) assert.equal(r.upsert(w, key, run()), false);
  for (const row of [[], {}, null, { ...run(), kind: 'Action' }, { ...ask(), state: 'succeeded' },
    { ...result(), source: 'approval' }, { ...run(), source: 'shell' }, { ...run(), state: 'percent' }]) {
    assert.equal(r.upsert(w, 'row', row), false);
  }
  assert.deepEqual(r.snapshot('default'), { revision: 0, rows: [], limited: false });
  r.upsert(w, 'row', run());
  const row = only(r);
  for (const req of [null, [], { id: row.id }, { id: row.id, revision: 0 }, { id: row.id, revision: '1' },
    Object.create(pick(row)), { ...pick(row), sessionId: 'foreign' }, { ...pick(row), id: 'x'.repeat(129) }])
    assert.equal(r.lookup('default', req), null);
  assert.equal(r.upsert(w, 'row', ask()), false, 'a decision cannot inherit a run ID');
  assert.equal(only(r), row);
});

test('bounded history protects active decisions and refuses to fabricate outcomes under pressure', () => {
  const r = createMissionControlRegistry({ maxRows: 2 }), a = {}, b = {};
  r.attach(a, meta()); r.attach(b, meta('another'));
  r.upsert(a, 'old', result()); r.upsert(a, 'decision', ask());
  const [old, decision] = r.snapshot('default').rows;
  assert.equal(r.upsert(a, 'running', run()), true); // evict terminal receipt first
  assert.equal(r.lookup('default', pick(old)), null);
  assert.equal(r.upsert(a, 'old', run()), false, 'late progress from an evicted terminal receipt');
  assert.equal(r.lookup('default', pick(decision)).ownerRef, a);
  assert.equal(r.upsert(a, 'decision2', ask()), true); // incoming decision displaces a run
  const before = r.snapshot('default');
  assert.equal(before.limited, true);
  assert.equal(r.upsert(a, 'running', result()), false);
  assert.equal(r.upsert(a, 'decision3', ask()), false);
  assert.deepEqual(r.snapshot('default'), before);
  assert.equal(r.snapshot('another').limited, false);
  assert.equal(r.retire(a), true);
  assert.equal(r.snapshot('default').limited, false);
});

test('closed-key ledger remains bounded; saturation fails closed without losing active items', () => {
  const r = createMissionControlRegistry({ maxRows: 4, maxTombstones: 2 }), w = {};
  r.attach(w, meta());
  r.upsert(w, 'active', run()); r.upsert(w, 'pending', ask());
  for (const key of ['t1', 't2', 't3']) { r.upsert(w, key, result()); r.remove(w, key); }
  assert.equal(r.snapshot('default').limited, true);
  for (const key of ['t1', 't2', 't3', 'new']) assert.equal(r.upsert(w, key, run()), false);
  assert.equal(r.upsert(w, 'active', result('failed')), true);
  assert.equal(r.upsert(w, 'ask', ask()), false);
  assert.equal(r.remove(w, 'pending'), true);
  assert.equal(r.upsert(w, 'pending', ask()), false);
});

test('completed parent never implies a settled child, and unknown can only be clarified by native outcome', () => {
  const r = createMissionControlRegistry(), w = {};
  r.attach(w, meta()); r.upsert(w, 'r1', run()); r.upsert(w, 'child1', { ...run('Check output'), source: 'agent' });
  r.upsert(w, 'r1', result());
  assert.deepEqual(r.snapshot('default').rows.map(x => x.state), ['succeeded', 'running']);
  r.upsert(w, 'child1', { ...result('unknown'), source: 'agent' });
  assert.equal(r.upsert(w, 'child1', { ...run(), source: 'agent' }), false);
  assert.equal(r.upsert(w, 'child1', { ...result('cancelled'), source: 'agent' }), true);
  assert.equal(r.snapshot('default').rows[1].state, 'cancelled');
});

test('registry stays usable if view notification fails; empty profiles and owners do not accumulate unbounded history', () => {
  const r = createMissionControlRegistry({ maxOwners: 1, onChange() { throw new Error('window closed'); } });
  for (let i = 0; i < 64; i++) {
    const w = {}, profile = 'scope' + i;
    assert.equal(r.attach(w, meta(profile)), true);
    assert.equal(r.attach({}, meta('overflow')), false);
    assert.equal(r.upsert(w, 'r', run()), true);
    assert.equal(r.retire(w), true);
  }
  assert.deepEqual(r.snapshot('scope0'), { revision: 0, rows: [], limited: false });
  assert.deepEqual(r.snapshot('scope63'), { revision: 2, rows: [], limited: false });
});

test('out-of-order close-before-open and dropped terminal events cannot resurrect as action or work', () => {
  const r = createMissionControlRegistry({ maxRows: 1 }), w = {};
  r.attach(w, meta());
  assert.equal(r.remove(w, 'request-1'), false); // native resolution arrives first
  assert.equal(r.upsert(w, 'request-1', ask()), false);
  assert.deepEqual(r.snapshot('default'), { revision: 0, rows: [], limited: false });
  r.upsert(w, 'request-2', ask());
  assert.equal(r.upsert(w, 'run-paid', result()), false); // decision takes precedence over receipt
  r.remove(w, 'request-2');
  assert.equal(r.upsert(w, 'run-paid', run()), false);
  assert.deepEqual(r.snapshot('default').rows, []);
});
