const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { safeReview } = require('../chat/interactive/interactive-owner.cjs');
const { projectBridgeEvent } = require('../chat/interactive/event-projection.cjs');
const { createPlanProvider } = require('../chat/interactive/plan-provider.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { createInteractiveOwner } = require('../chat/interactive/interactive-owner.cjs');
const { SessionCatalog } = require('../sessions/session-catalog.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
function reviewEvent(events, afterId) {
  return new Promise((resolve, reject) => {
    const after = afterId ? events.history.findLastIndex(event =>
      event.type === 'plan_review_requested' && event.review.reviewId === afterId) : -1;
    const existing = events.history.slice(after + 1).findLast(event =>
      event.type === 'plan_review_requested' && event.review.reviewId !== afterId);
    if (existing) return resolve(existing.review);
    const timer = setTimeout(() => { cleanup(); reject(new Error('OMP did not open the requested plan review.')); }, 45000);
    const listener = event => {
      if (event.type === 'plan_review_requested' && event.review.reviewId !== afterId) { cleanup(); resolve(event.review); }
    };
    function cleanup() { clearTimeout(timer); events.removeListener('event', listener); }
    events.on('event', listener);
  });
}
function receiptEvent(events, recordId) {
  return new Promise((resolve, reject) => {
    const existing = events.history.findLast(event =>
      event.type === 'plan_review_receipt' && event.receipt?.recordId === recordId);
    if (existing) return resolve(existing.receipt);
    const timer = setTimeout(() => { cleanup(); reject(new Error(`OMP did not persist plan receipt ${recordId}.`)); }, 15000);
    const listener = event => {
      if (event.type === 'plan_review_receipt' && event.receipt?.recordId === recordId) {
        cleanup(); resolve(event.receipt);
      }
    };
    function cleanup() { clearTimeout(timer); events.removeListener('event', listener); }
    events.on('event', listener);
  });
}
function journalEntries(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}
function planResponse(project) {
  let approved = false, approvedCalls = 0;
  const stages = new Map();
  return {
    setApproved() { approved = true; },
    get approvedCalls() { return approvedCalls; },
    respond(body, index) {
      const tools = (body.tools || []).map(item => item.function || item);
      const latestUser = (body.messages || []).findLast(message => message.role === 'user');
      if (JSON.stringify(latestUser?.content || '').includes('SEED-PLAN-ANCHOR'))
        return { message: { role: 'assistant', content: 'SEED-PLAN-ACK' } };
      if (approved) { approvedCalls++; return { message: { role: 'assistant', content: `PLAN-EXECUTED-${index}` } }; }
      const allText = JSON.stringify(body.messages || []);
      if (!allText.includes('Draft a safe plan and avoid editing the project.'))
        return { message: { role: 'assistant', content: 'Fixture auxiliary reply.' } };
      const revision = allText.includes('PLAN-FEEDBACK-TWO') ? 2 : allText.includes('PLAN-FEEDBACK-ONE') ? 1 : 0;
      let stage = stages.get(revision) || 0;
      const writeTool = tools.find(tool => tool.name === 'write');
      if (!writeTool) return { message: { role: 'assistant', content: 'Could not find the OMP plan write tool.' } };
      const schema = writeTool.parameters || writeTool.function?.parameters;
      const props = Object.keys(schema?.properties || {});
      const pathKey = props.find(name => /path|file/iu.test(name)) || 'path';
      const contentKey = props.find(name => /content|text/iu.test(name)) || 'content';
      let args;
      if (revision === 0 && stage === 0) {
        stages.set(revision, 1);
        args = { [pathKey]: path.join(project, 'must-not-change.txt'), [contentKey]: 'PLAN-WORKTREE-MUST-STAY-UNCHANGED' };
        return { message: { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'write', arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' };
      }
      if (stage < (revision === 0 ? 2 : 1)) {
        stages.set(revision, stage + 1);
        const content = `# Fixture Plan\n\nRevision ${revision}: ${revision === 0 ? 'original plan' : `PLAN-FEEDBACK-${revision === 1 ? 'ONE' : 'TWO'}`}\n`;
        args = { [pathKey]: 'local://fixture-plan.md', [contentKey]: content };
        return { message: { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'write', arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' };
      }
      stages.set(revision, stage + 1);
      const bash = tools.find(tool => tool.name === 'bash');
      if (!bash) return { message: { role: 'assistant', content: 'Could not find the OMP proposal command transport.' } };
      const bashSchema = bash.parameters || bash.function?.parameters;
      const commandKey = Object.keys(bashSchema?.properties || {}).find(name => /command|cmd/iu.test(name)) || 'command';
      const commandArgs = { [commandKey]: 'propose \"fixture\"' };
      return { message: { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'bash', arguments: JSON.stringify(commandArgs) } }] }, finish_reason: 'tool_calls' };
    },
  };
}

test('plan review projection preserves OMP choices and disabled reasons', () => {
  const review = safeReview({
    reviewId: 'review-1', title: 'Fixture plan', content: 'Keep this plan.',
    options: [
      { id: 'execute', label: 'Approve', enabled: true, roleTiers: ['plan'] },
      { id: 'compact', label: 'Compact', enabled: false, reason: 'Unavailable in this mode.' },
      { id: 'refine', label: 'refine', enabled: true },
    ], ignored: 'private extension data',
  });
  assert.deepEqual(review.options, [
    { id: 'execute', label: 'Approve', enabled: true, roleTiers: ['plan'] },
    { id: 'compact', label: 'Compact', enabled: false, reason: 'Unavailable in this mode.' },
    { id: 'refine', label: 'refine', enabled: true },
  ]);
  assert.equal(review.content, 'Keep this plan.');
  assert.equal(safeReview({ ...review, options: [{ id: 'execute', label: 'Approve' }] }), null);
});

test('interactive turn projection excludes private reasoning and keeps bounded tool arguments', () => {
  assert.equal(projectBridgeEvent({ type: 'message_update', agent: { kind: 'main' }, channel: 'reasoning', text: 'private' }), null);
  assert.deepEqual(projectBridgeEvent({
    type: 'message_end', agent: { kind: 'main' }, message: { role: 'assistant', content: [
      { type: 'text', text: 'Public response.' }, { type: 'thinking', thinking: 'Never expose.' },
    ] },
  }), { kind: 'message', messageId: 'interactive-message-1', text: 'Public response.' });
  const [phase, tool] = projectBridgeEvent({ type: 'tool_execution_start', agent: { kind: 'main' },
    toolCallId: 'call-1', toolName: 'write', args: { path: 'change.txt', content: 'token=secret' } });
  assert.deepEqual(phase, { kind: 'phase', phase: null });
  assert.equal(tool.kind, 'tool');
  assert.equal(tool.toolCallId, 'call-1');
  assert.equal(tool.name, 'write');
  assert.equal(tool.state, 'running');
  assert.equal(tool.argumentsText, 'path: change.txt\ncontent: token=secret');
  assert.equal(tool.primaryTarget, 'change.txt');
  assert.equal(JSON.stringify(tool).includes('Never expose.'), false);
});

for (const choice of ['execute', 'compact', 'keep']) {
  test(`real standalone OMP reviews, revises twice, then chooses ${choice}`,
  { skip: !omp, timeout: 300000 }, async () => {
    assert.ok(path.isAbsolute(omp));
    const fixture = await createResumeFixture(omp);
    const project = fixture.project('interactive-plan');
    const responder = planResponse(project);
    const provider = await createPlanProvider({ respond: responder.respond });
    const planAgent = writeModelFixture(fixture.root, Number(new URL(provider.baseUrl).port),
      { contextWindow: choice === 'keep' ? 262144 : 8192 });
    fs.appendFileSync(path.join(planAgent, 'config.yml'), 'setupVersion: 3\n');
    const events = new (require('node:events').EventEmitter)();
    events.history = [];
    let owner, terminalOutput = '', childExit;
    const turns = [];
    try {
      assert.ok(require('../installation/version-compat.cjs').supportsNativeDesktopFeatures(fixture.version));
      owner = createInteractiveOwner({
        executable: omp, selection: { cwd: project, profile: fixture.profile, mode: 'tools' },
        newSession: true, version: fixture.version, env: fixture.env,
        validateIdentity: async identity => identity.cwd === project && identity.sessionId && identity.sessionFile,
        onEvent: event => { events.history.push(event); events.emit('event', event); },
        onTurn: update => turns.push(update),
        onTerminal: bytes => { terminalOutput = (terminalOutput + bytes.toString('utf8')).slice(-8000); return true; },
        onClose: result => { childExit = result; },
      });
      let ready;
      try { ready = await owner.start(); }
      catch (error) { throw new Error(`${error.message}\\nchildExit=${JSON.stringify(childExit)}\\nevents=${JSON.stringify(events.history.map(({ type, status, sessionId }) => ({ type, status, sessionId })))}\\n${terminalOutput}`); }
      assert.equal(ready.status, 'ready');
      assert.ok(ready.sessionId && ready.sessionFile);
      assert.equal((await owner.send('SEED-PLAN-ANCHOR')).status, 'admitted');
      await new Promise((resolve, reject) => {
        const poll = setInterval(() => {
          if (!fs.existsSync(ready.sessionFile) ||
              !fs.readFileSync(ready.sessionFile, 'utf8').includes('SEED-PLAN-ANCHOR')) return;
          clearInterval(poll); clearTimeout(timer); resolve();
        }, 30);
        const timer = setTimeout(() => {
          clearInterval(poll);
          reject(new Error(`The CLI pre-plan turn did not materialize: ${JSON.stringify({
            journalTail: fs.existsSync(ready.sessionFile) ? fs.readFileSync(ready.sessionFile, 'utf8').slice(-1200) : '',
            events: events.history.slice(-8).map(event => ({ type: event.type, status: event.status })),
            file: fs.existsSync(ready.sessionFile), turns: turns.slice(-5),
            requests: provider.requests.slice(0, 4).map(request => ({ tools: request.tools?.length,
              last: (request.messages || []).findLast(message => message.role === 'user')?.content })),
            exit: childExit, terminal: terminalOutput.slice(-600),
          })}`));
        }, 15000);
      });
      assert.equal((await owner.enterPlan('Draft a safe plan and avoid editing the project.')).status, 'admitted');
      let review;
      try { review = await reviewEvent(events, undefined); }
      catch (error) {
        const observations = {
          sessionBasename: path.basename(ready.sessionFile),
          sessionDirectoryMatches: path.dirname(ready.sessionFile) === ready.identity.sessionDir,
          requests: provider.requests.map(request => ({
            tools: request.tools?.map(tool => tool.function?.name || tool.name) || [],
            calls: (request.messages || []).flatMap(message => message.tool_calls || [])
              .slice(-4).map(call => ({ name: call.function?.name, args: call.function?.arguments })),
            roles: (request.messages || []).slice(-4).map(message => message.role),
            toolTail: (request.messages || []).filter(message => message.role === 'tool').slice(-2).map(message => String(message.content).slice(0, 160)),
          })),
        };
        throw new Error(`${error.message}\\n${JSON.stringify(observations)}`);
      }
      assert.ok(review.content.includes('original plan'));
      assert.equal(fs.existsSync(path.join(project, 'must-not-change.txt')), false);
      const firstId = review.reviewId;
      const priorSessionFile = ready.sessionFile;
      const initialPreview = await receiptEvent(events, `omp-desktop-plan-review:${firstId}:preview`);
      assert.match(initialPreview.content, /^# Plan review:/u);
      assert.match(initialPreview.content, /original plan/u);
      assert.equal((await owner.answerPlan(firstId, 'refine', { feedback: '   ' })).status, 'refused');
      assert.equal(events.history.some(event => event.type === 'plan_review_receipt' &&
        event.receipt?.recordId === `omp-desktop-plan-review:${firstId}:decision:refine`), false,
      'a refused refinement must not be recorded as a user decision');
      assert.equal((await owner.answerPlan(firstId, 'save')).status, 'resolved');
      await receiptEvent(events, `omp-desktop-plan-review:${firstId}:decision:save`);
      assert.equal((await owner.pendingPlan()).reviewId, firstId);
      assert.equal((await owner.answerPlan(firstId, 'refine', { feedback: 'PLAN-FEEDBACK-ONE' })).status, 'resolved');
      review = await reviewEvent(events, firstId);
      assert.notEqual(review.reviewId, firstId);
      assert.ok(review.content.includes('PLAN-FEEDBACK-ONE'));
      const secondId = review.reviewId;
      await receiptEvent(events, `omp-desktop-plan-review:${secondId}:preview`);
      assert.equal((await owner.answerPlan(secondId, 'refine', { feedback: 'PLAN-FEEDBACK-TWO' })).status, 'resolved');
      review = await reviewEvent(events, secondId);
      assert.notEqual(review.reviewId, secondId);
      assert.ok(review.content.includes('PLAN-FEEDBACK-TWO'));
      const finalReviewId = review.reviewId;
      await receiptEvent(events, `omp-desktop-plan-review:${finalReviewId}:preview`);
      assert.equal(events.history.findLast(event => event.type === 'mode')?.mode, 'plan');
      responder.setApproved();
      assert.ok(review.options.some(option => option.id === choice && option.enabled), `${choice} must be offered by OMP`);
      const decision = await owner.answerPlan(review.reviewId, choice);
      assert.equal(decision.status, 'resolved');
      assert.equal(decision.reviewPending, false, `OMP must close the native ${choice} review`);
      await receiptEvent(events, `omp-desktop-plan-review:${finalReviewId}:decision:${choice}`);
      await new Promise((resolve, reject) => {
        const poll = setInterval(() => {
          if (!turns.some(turn => turn.kind === 'message' && turn.text.includes('PLAN-EXECUTED'))) return;
          clearInterval(poll); clearTimeout(timer); resolve();
        }, 30);
        const timer = setTimeout(() => {
          clearInterval(poll);
          const current = owner.currentSession;
          const fileEntries = current?.sessionFile && fs.existsSync(current.sessionFile) ?
            fs.readFileSync(current.sessionFile, 'utf8').split('\n').filter(Boolean)
              .map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean) : [];
          reject(new Error(`Approved plan did not complete: ${JSON.stringify({
            approvedCalls: responder.approvedCalls, requests: provider.requests.length,
            turns: turns.slice(-9), events: events.history.slice(-8).map(event => ({
              type: event.type, status: event.status, sessionId: event.sessionId,
            })),
            current: current?.sessionId, prior: ready.sessionId,
            header: fileEntries[0] && {
              id: fileEntries[0].id, parentSession: fileEntries[0].parentSession,
              continuationOf: fileEntries[0].continuationOf,
            },
            messages: fileEntries.filter(entry => entry.type === 'message').slice(-5).map(entry => ({
              role: entry.message?.role, text: JSON.stringify(entry.message?.content || '').slice(0, 180),
            })),
            purposes: fileEntries.filter(entry => entry.type === 'model_usage').slice(-5).map(entry => entry.purpose),
            journalTail: current?.sessionFile && fs.existsSync(current.sessionFile) ?
              fs.readFileSync(current.sessionFile, 'utf8').slice(-800) : null,
            terminal: terminalOutput.slice(-500),
          })}`));
        }, 15000);
      });
      const current = owner.currentSession;
      assert.equal(events.history.findLast(event => event.type === 'mode')?.mode, 'tools',
        `${choice} must report leaving Plan, not just dismissing its review`);
      if (choice === 'execute') {
        assert.notEqual(current.sessionId, ready.sessionId, 'Execute must start a fresh OMP context');
        assert.ok(events.history.some(event => event.type === 'session' && event.status === 'plan-fresh' &&
          event.previous?.sessionId === ready.sessionId && event.sessionId === current.sessionId));
      } else assert.equal(current.sessionId, ready.sessionId, `${choice} must preserve the OMP session identity`);
      await owner.close();
      const journal = fs.readFileSync(current.sessionFile, 'utf8');
      const priorReceipts = journalEntries(priorSessionFile).filter(entry =>
        entry.type === 'custom' && entry.customType === 'omp-desktop.plan-review');
      const receiptIds = priorReceipts.map(entry => entry.data?.recordId);
      for (const id of [firstId, secondId, finalReviewId])
        assert.equal(receiptIds.filter(recordId => recordId === `omp-desktop-plan-review:${id}:preview`).length, 1,
          `review ${id} must have one persisted preview`);
      for (const id of [
        `omp-desktop-plan-review:${firstId}:decision:save`,
        `omp-desktop-plan-review:${firstId}:decision:refine`,
        `omp-desktop-plan-review:${secondId}:decision:refine`,
        `omp-desktop-plan-review:${finalReviewId}:decision:${choice}`,
      ]) assert.equal(receiptIds.filter(recordId => recordId === id).length, 1, `decision ${id} must persist once`);
      assert.ok(priorReceipts.some(entry => entry.data?.content === 'Save this plan'));
      assert.ok(priorReceipts.some(entry => entry.data?.content.startsWith('Request changes') &&
        entry.data?.content.includes('PLAN-FEEDBACK-ONE')));
      assert.ok(priorReceipts.some(entry => entry.data?.kind === 'preview' &&
        entry.data?.content.startsWith('# Plan review:') && entry.data?.content.includes('original plan')));
      if (choice === 'execute') {
        const origin = journalEntries(current.sessionFile).filter(entry => entry.customType === 'omp-desktop.plan-origin');
        const checkpoint = priorReceipts.find(entry =>
          entry.data.recordId === `omp-desktop-plan-review:${finalReviewId}:decision:execute`);
        assert.deepEqual(origin.map(entry => entry.data), [{
          sourceId: ready.sessionId, decisionId: checkpoint.id, reviewId: finalReviewId,
        }], 'fresh execution records the reviewed checkpoint without copying the original conversation');
        const catalog = new SessionCatalog();
        const page = await catalog.list({ cwd: project, profile: fixture.profile, version: fixture.version, env: fixture.env });
        const row = page.sessions?.find(session => session.id === current.sessionId);
        assert.ok(row, page.message || 'The execution chat must be independently discoverable');
        const reopened = await catalog.preview(row.handle);
        assert.equal(reopened.status, 'ready', reopened.message);
        assert.ok(reopened.history.some(entry => entry.archived && entry.text === 'SEED-PLAN-ANCHOR'),
          'the linked preview must recover the pre-Plan conversation from the original journal');
        assert.equal(journal.includes('SEED-PLAN-ANCHOR'), false, 'fresh context must not copy prior conversation');
        assert.equal(journal.includes('PLAN-FEEDBACK-ONE'), false, 'the stale plan revision must not be executed');
        assert.equal(journalEntries(current.sessionFile).some(entry =>
          entry.type === 'custom' && entry.customType === 'omp-desktop.plan-review'), false,
        'review receipts belong to the reviewed session, not fresh execution context');
      }
      const toolCalls = provider.requests.flatMap(request => request.messages || [])
        .flatMap(message => message.tool_calls || []).map(call => ({ name: call.function?.name, args: call.function?.arguments || '' }));
      assert.ok(toolCalls.some(call => call.name === 'bash' && call.args.includes('propose')),
        'the installed OMP proposal command must run');
      assert.ok(toolCalls.some(call => call.name === 'write' && call.args.includes('must-not-change.txt')),
        'the provider must actually attempt a protected workspace write');
    } finally {
      await owner?.close();
      await provider.close();
      await fixture.close();
    }
  });
}
