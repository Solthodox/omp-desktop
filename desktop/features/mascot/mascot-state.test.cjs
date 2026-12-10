'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  resolveAtlasCell,
  createSpritePlayer,
  normalizeNotificationPayload,
  clampMascotPosition,
} = require('./mascot-state.cjs');

const MANIFEST = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'assets', 'animation.json'), 'utf8'),
);

test('resolveAtlasCell maps idle and hover sprite frames to atlas coordinates', () => {
  assert.deepEqual(resolveAtlasCell('frames/idle/00-neutral.png'), { row: 0, col: 0 });
  assert.deepEqual(resolveAtlasCell('frames/idle/07-happy.png'), { row: 0, col: 7 });
  assert.deepEqual(resolveAtlasCell('frames/hover/04-wave.png'), { row: 1, col: 4 });
  assert.deepEqual(resolveAtlasCell('unknown.png'), { row: 0, col: 0 });
});

test('createSpritePlayer loops idle, plays hover jump once without restarting mid-jump, and resets on stop', () => {
  let pending = null;
  const clock = {
    setTimeout(fn, ms) {
      pending = { fn, ms };
      return pending;
    },
    clearTimeout(handle) {
      if (pending === handle) pending = null;
    },
  };
  const frames = [];
  const player = createSpritePlayer(MANIFEST, (file, mode, index, cell) => {
    frames.push({ file, mode, index, cell });
  }, clock);

  player.start();
  assert.equal(frames[0].mode, 'idle');
  assert.equal(frames[0].file, 'frames/idle/00-neutral.png');
  assert.deepEqual(frames[0].cell, { row: 0, col: 0 });

  assert.equal(player.jump(), true);
  assert.equal(player.getMode(), 'hover');
  assert.equal(player.jump(), false); // must not restart mid-jump

  // Step through all 8 hover frames
  for (let i = 0; i < MANIFEST.animations.hover.steps.length; i += 1) {
    assert.ok(pending);
    pending.fn();
  }
  assert.equal(player.getMode(), 'idle');
  assert.equal(frames.at(-1).file, 'frames/idle/00-neutral.png');

  player.stop();
  assert.equal(pending, null);
  assert.equal(frames.at(-1).file, MANIFEST.defaultFrame);
});

test('normalizeNotificationPayload truncates long responses and provides safe defaults', () => {
  const longText = 'A'.repeat(700);
  const note = normalizeNotificationPayload({
    sessionId: 'sess-1',
    chatTitle: 'Relay follow-up',
    workspaceName: 'omp-desktop',
    text: longText,
    kind: 'done',
    timestamp: 123456,
  });
  assert.equal(note.sessionId, 'sess-1');
  assert.equal(note.chatTitle, 'Relay follow-up');
  assert.equal(note.workspaceName, 'omp-desktop');
  assert.equal(note.kind, 'done');
  assert.equal(note.text.length, 600);
  assert.ok(note.text.endsWith('…'));

  const fallback = normalizeNotificationPayload({ kind: 'error', text: '   ' });
  assert.equal(fallback.kind, 'error');
  assert.equal(fallback.text, 'Turn ended with an error.');
  assert.equal(normalizeNotificationPayload(null), null);
});

test('clampMascotPosition keeps Pip within display workArea bounds', () => {
  const area = { x: 0, y: 28, width: 1920, height: 1052 };
  assert.deepEqual(clampMascotPosition(2500, 1500, 340, 300, area), { x: 1580, y: 780 });
  assert.deepEqual(clampMascotPosition(-100, -50, 340, 300, area), { x: 0, y: 28 });
  assert.deepEqual(clampMascotPosition(400, 500, 340, 300, area), { x: 400, y: 500 });
});
