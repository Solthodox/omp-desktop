const assert = require('node:assert/strict');
const { test } = require('node:test');
const { projectAsk, projectDialog, RpcDialogs } = require('./rpc-dialogs.cjs');

const CANCEL = { cancelled: true };
const DENY = { value: 'Deny' };
const frame = (id, method, fields) => ({ type: 'extension_ui_request', id, method, ...fields });
const approval = (id, options = ['Approve', 'Deny']) => frame(id, 'select', {
  title: 'Allow tool: write\nPath: approved.txt', options, toolCallId: 'same-tool-call',
});
const wire = (id, response) => ({ type: 'extension_ui_response', id, ...response });

// A controllable *pending* native window for revocation/queue tests, never
// evidence of UI acceptance. The positive button mappings below are tested as
// pure protocol projections; actual Linux approval and file I/O run in Electron.
function harness(overrides) {
  const boxes = [], responses = [], waiting = [], limitations = [];
  const dialogs = new RpcDialogs({ isOwner: () => true, mayApprove: () => true,
    send: r => responses.push(r), onWaiting: w => waiting.push(w), onLimitation: l => limitations.push(l),
    showDialog: options => {
      const { promise, resolve, reject } = Promise.withResolvers();
      boxes.push({ options, answer: response => resolve({ response }), reject });
      return promise;
    }, ...overrides });
  return { dialogs, boxes, responses, waiting, limitations };
}

const askQuestions = [{
  id: 'reason', question: 'Why should OMP continue?', header: 'Decision',
  options: [{ label: 'Continue', description: 'Proceed with the proposed work.' },
    { label: 'Decline', preview: 'Stop and explain why.' }],
  recommended: 1, multi: false,
}];

test('pinned ask questions are projected as plain text and reject malformed or unsafe questions', () => {
  assert.deepEqual(projectAsk(askQuestions), [{
    id: 'reason', question: 'Why should OMP continue?', header: 'Decision',
    options: [{ label: 'Continue', description: 'Proceed with the proposed work.' },
      { label: 'Decline', preview: 'Stop and explain why.' }],
    multi: false, recommended: 1,
  }]);
  assert.deepEqual(projectDialog(frame('ask', 'ask', { questions: askQuestions, html: '<img src=x>' })),
    { ask: projectAsk(askQuestions) });
  assert.doesNotMatch(JSON.stringify(projectDialog(frame('ask', 'ask', { questions: askQuestions, html: '<img src=x>' }))), /<img/);
  assert.deepEqual(projectDialog(frame('secret-ask', 'ask', { questions: askQuestions, secret: true })).reply, CANCEL);
  for (const questions of [
    [], [{ ...askQuestions[0], question: 'Hidden\u202e prompt' }],
    [{ ...askQuestions[0], id: 'same' }, { ...askQuestions[0], id: 'same' }],
    [{ ...askQuestions[0], options: ['same', 'same'] }],
    [{ ...askQuestions[0], recommended: 3 }],
  ]) assert.equal(projectAsk(questions), null);
});

test('ask submits verbatim typed answers and explicit option refusals, while dismissal cancels', async () => {
  let answer;
  const responses = [];
  const dialogs = new RpcDialogs({
    isOwner: () => true, send: value => responses.push(value),
    onWaiting: () => {}, onLimitation: () => {},
    showAsk: ({ questions, signal }) => new Promise(resolve => {
      answer = resolve;
      assert.deepEqual(questions, projectAsk(askQuestions));
      assert.equal(signal.aborted, false);
    }),
  });
  dialogs.handle(frame('ask-1', 'ask', { questions: askQuestions }));
  answer({ answers: [{ id: 'reason', selectedOptions: [], customInput: '  I decline—keep the precise text.  ' }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(responses, [wire('ask-1', {
    answers: [{ id: 'reason', selectedOptions: [], customInput: '  I decline—keep the precise text.  ' }],
  })]);

  const denied = new RpcDialogs({
    isOwner: () => true, send: value => responses.push(value),
    onWaiting: () => {}, onLimitation: () => {},
    showAsk: () => Promise.resolve({ answers: [{
      id: 'reason', selectedOptions: ['Decline'], customInput: '',
    }] }),
  });
  denied.handle(frame('ask-2', 'ask', { questions: askQuestions }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(responses[1], wire('ask-2', {
    answers: [{ id: 'reason', selectedOptions: ['Decline'] }],
  }));

  const cancelled = new RpcDialogs({
    isOwner: () => true, send: value => responses.push(value),
    onWaiting: () => {}, onLimitation: () => {},
    showAsk: () => Promise.resolve({ cancelled: true }),
  });
  cancelled.handle(frame('ask-3', 'ask', { questions: askQuestions }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(responses[2], wire('ask-3', CANCEL));
});

test('only the verbatim one-call choice is presentable, and Deny is the native default and escape', () => {
  for (const [offered, once, label = once] of [
    [['Deny', 'Approve'], 'Approve'],
    [['Approve', 'Approve write for this session', 'Deny'], 'Approve', 'Approve this write once'],
    [['Approve', 'Always Approve', 'Approve Directory: private', 'Approve Once', 'Approve write for this session', 'Deny'], 'Approve Once'],
  ]) {
    const request = approval('dialog-wire-id', offered);
    const { options, replies } = projectDialog(request).page();
    assert.deepEqual(options.buttons, ['Deny', label]);
    assert.equal(options.detail, request.title);
    assert.deepEqual(replies[options.defaultId], DENY);
    assert.deepEqual(replies[options.cancelId], DENY);
    assert.deepEqual(replies[1], { value: once });
  }
  for (const options of [
    ['Approve', 'Approve read for this session', 'Deny'], ['Approve File', 'Approve', 'Deny'],
    ['Approve write for this session', 'Approve', 'Deny'],
    ['approve once', 'Deny'], ['Approve Once ', 'Deny'], ['Approve Once', 'Approve Once', 'Deny'],
    ['Approve Once', null, 'Deny'], ['Deny'],
  ]) assert.deepEqual(projectDialog(approval('d', options)).reply, DENY);
  assert.deepEqual(projectDialog(approval('d', ['Approve Once'])).reply, CANCEL);
  assert.deepEqual(projectDialog({ ...approval('d'), title: 'Allow tool: write\u0000hidden' }).reply, DENY);
  assert.deepEqual(projectDialog({ ...approval('d'), title: 'Allow tool:' }).reply, DENY);
  assert.deepEqual(projectDialog({ ...approval('d', ['Always Approve', 'Deny']), title: 'Other title' }).reply, DENY);
});

test('ordinary confirmation and multi-page selections preserve exact wire types and an explicit cancel', () => {
  const confirm = projectDialog(frame('d', 'confirm', { title: 'Continue?', message: 'This will discard your input.' })).page();
  assert.deepEqual(confirm.replies, [CANCEL, { confirmed: false }, { confirmed: true }]);
  assert.deepEqual(confirm.replies[confirm.options.cancelId], CANCEL);
  assert.deepEqual(confirm.replies[confirm.options.defaultId], CANCEL);
  const labels = ['Keep', 'Cancel', 'Delete', 'Privé', '  Last  '];
  const select = projectDialog(frame('d', 'select', { title: 'Choose a response', options: labels,
    selectionMarker: 'checkbox', checkedIndices: [1], markableCount: 2, initialIndex: 1 }));
  const first = select.page();
  assert.match(first.options.detail, /1\. \[unchecked\] Keep\n2\. \[checked\] Cancel\n3\. Delete/);
  assert.deepEqual(first.replies[first.options.cancelId], CANCEL);
  assert.deepEqual(first.replies[2], { value: 'Cancel' }); // The option is not the host's cancel button.
  assert.deepEqual(first.replies[4], { value: 'Privé' });
  const last = select.page(first.replies[first.options.buttons.indexOf('Next')]);
  assert.deepEqual(last.replies[1], { value: '  Last  ' });
  assert.equal(last.replies[last.options.buttons.indexOf('Previous')], 0);
});

test('concurrent dialogs serialize; cancel uses targetId and stale or replayed decisions cannot grant', async () => {
  const h = harness();
  const a = approval('dialog a'), b = approval('dialog b'), c = approval('dialog c');
  h.dialogs.handle(a); h.dialogs.handle(b); h.dialogs.handle(c);
  h.dialogs.handle(a); // A duplicate cannot open a second box.
  h.dialogs.handle(frame('cancel-wrong', 'cancel', { targetId: a.toolCallId }));
  h.dialogs.handle(frame('cancel-b', 'cancel', { targetId: b.id }));
  assert.deepEqual(h.waiting, [true]);
  assert.equal(h.boxes.length, 1);
  assert.equal(h.boxes[0].options.signal.aborted, false);
  h.dialogs.handle(frame('cancel-a', 'cancel', { targetId: a.id }));
  assert.equal(h.boxes[0].options.signal.aborted, true);
  assert.deepEqual(h.waiting, [true, false]);
  h.dialogs.handle(a); h.dialogs.handle(b);
  h.boxes[0].answer(1); // Late native completion, not an accepted approval.
  await Promise.resolve();
  assert.deepEqual(h.responses, []);
  assert.deepEqual(h.waiting, [true, false, true]);
  assert.equal(h.boxes.length, 2);
  h.dialogs.handle(frame('cancel-a', 'cancel', { targetId: c.id })); // A replayed cancel ID is not a new request.
  assert.equal(h.boxes[1].options.signal.aborted, false);
  h.boxes[1].answer(h.boxes[1].options.cancelId);
  await Promise.resolve();
  h.dialogs.handle(c);
  assert.deepEqual(h.responses, [wire(c.id, DENY)]);
  assert.deepEqual(h.waiting, [true, false, true, false]);
  assert.equal(h.boxes.length, 2);
});

test('abort cancels every pending ID exactly once; shutdown discards replies before native completion', async () => {
  const h = harness();
  h.dialogs.handle(approval('1')); h.dialogs.handle(approval('2'));
  h.dialogs.cancelAll(); h.dialogs.cancelAll();
  assert.equal(h.boxes[0].options.signal.aborted, true);
  assert.deepEqual(h.responses, [wire('1', CANCEL), wire('2', CANCEL)]);
  h.dialogs.handle(approval('1')); h.dialogs.handle(approval('3')); // New work queues behind the closing box.
  assert.equal(h.boxes.length, 1);
  h.boxes[0].answer(1);
  await Promise.resolve();
  assert.equal(h.boxes.length, 2);
  h.dialogs.handle(approval('4'));
  h.dialogs.close(); h.dialogs.handle(approval('5')); h.dialogs.cancelAll();
  assert.equal(h.boxes[1].options.signal.aborted, true);
  h.boxes[1].answer(1);
  await Promise.resolve();
  assert.equal(h.boxes.length, 2);
  assert.deepEqual(h.waiting, [true, false, true, false]);
  assert.deepEqual(h.responses, [wire('1', CANCEL), wire('2', CANCEL)]);
});

test('owner and framing/mode eligibility are rechecked after native completion and before showing queued prompts', async () => {
  let owner = true, allowed = false;
  const h = harness({ isOwner: () => owner, mayApprove: () => allowed });
  h.dialogs.handle(approval('not-v2'));
  assert.deepEqual(h.responses, [wire('not-v2', DENY)]);
  assert.deepEqual(h.waiting, []);
  allowed = true;
  h.dialogs.handle(approval('current')); h.dialogs.handle(approval('queued'));
  allowed = false;
  h.boxes[0].answer(1);
  await Promise.resolve();
  assert.deepEqual(h.responses.slice(1), [wire('current', DENY), wire('queued', DENY)]);
  assert.equal(h.boxes.length, 1);
  allowed = true;
  h.dialogs.handle(approval('lost-owner')); h.dialogs.handle(approval('lost-queued'));
  owner = false;
  h.boxes[1].answer(1);
  await Promise.resolve();
  assert.deepEqual(h.responses.map(r => r.id), ['not-v2', 'current', 'queued']);
  assert.equal(h.boxes.length, 2);
});

test('unsupported blocking methods cancel without timeout, and presentation/metadata never reach native UI', () => {
  const h = harness();
  const sentinel = '<button>PRIVATE_FORM_SECRET</button>';
  const fields = { title: sentinel, html: sentinel, prefill: sentinel, questions: [sentinel], placeholder: sentinel, url: sentinel };
  const requests = ['form', 'ask', 'editor', 'input', 'custom'].map(method => frame(method, method, fields));
  requests.push(frame('secret', 'input', { ...fields, secret: true }),
    frame('bad', 'select', { title: 'Use this option?', options: [null] }),
    frame('bad-confirm', 'confirm', { title: 'Continue?', message: false }));
  for (const request of requests) { h.dialogs.handle(request); h.dialogs.handle(request); }
  for (const method of ['notify', 'setWidget', 'setStatus', 'setTitle', 'set_editor_text', 'open_url']) {
    h.dialogs.handle(frame(`notice-${method}`, method, fields));
  }
  assert.deepEqual(h.responses, requests.map(r => wire(r.id, CANCEL)));
  assert.equal(h.limitations.length, requests.length);
  assert.doesNotMatch(JSON.stringify(h.limitations), /PRIVATE_FORM_SECRET/);
  assert.deepEqual(h.waiting, []);
  assert.deepEqual(h.boxes, []);
  assert.throws(() => h.dialogs.handle(frame(null, 'form', fields)), /invalid dialog request/);
  assert.throws(() => h.dialogs.handle(frame('bad-cancel', 'cancel', { targetId: {} })), /invalid dialog request/);
  const ordinary = projectDialog(frame('d', 'select', { ...fields, title: 'Choose', options: ['A'], metadata: fields }));
  assert.doesNotMatch(JSON.stringify(ordinary.page()), /PRIVATE_FORM_SECRET/);
});

test('unavailable native UI cannot suspend response deadlines or leak a native error', async () => {
  const request = approval('request');
  for (const showDialog of [undefined, () => { throw new Error('PRIVATE_NATIVE_DETAILS'); }]) {
    const h = harness({ showDialog });
    h.dialogs.handle(request);
    assert.deepEqual(h.responses, [wire(request.id, CANCEL)]);
    assert.deepEqual(h.waiting, []);
    assert.doesNotMatch(h.limitations[0], /PRIVATE_NATIVE_DETAILS/);
  }
  const h = harness();
  h.dialogs.handle(request);
  h.boxes[0].reject(new Error('PRIVATE_NATIVE_DETAILS'));
  await Promise.resolve();
  assert.deepEqual(h.waiting, [true, false]);
  assert.deepEqual(h.responses, [wire(request.id, CANCEL)]);
  assert.doesNotMatch(h.limitations[0], /PRIVATE_NATIVE_DETAILS/);
});
