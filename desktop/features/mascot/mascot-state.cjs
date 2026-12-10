'use strict';

const IDLE_FILE_TO_COL = Object.freeze({
  'frames/idle/00-neutral.png': 0,
  'frames/idle/01-inhale.png': 1,
  'frames/idle/02-look-left.png': 2,
  'frames/idle/03-half-blink.png': 3,
  'frames/idle/04-blink.png': 4,
  'frames/idle/05-reopen.png': 5,
  'frames/idle/06-look-right.png': 6,
  'frames/idle/07-happy.png': 7,
});

const HOVER_FILE_TO_COL = Object.freeze({
  'frames/hover/00-neutral.png': 0,
  'frames/hover/01-crouch.png': 1,
  'frames/hover/02-takeoff.png': 2,
  'frames/hover/03-apex.png': 3,
  'frames/hover/04-wave.png': 4,
  'frames/hover/05-descent.png': 5,
  'frames/hover/06-landing.png': 6,
  'frames/hover/07-recover.png': 7,
});

function resolveAtlasCell(file) {
  if (typeof file === 'string' && Object.prototype.hasOwnProperty.call(HOVER_FILE_TO_COL, file)) {
    return { row: 1, col: HOVER_FILE_TO_COL[file] };
  }
  if (typeof file === 'string' && Object.prototype.hasOwnProperty.call(IDLE_FILE_TO_COL, file)) {
    return { row: 0, col: IDLE_FILE_TO_COL[file] };
  }
  return { row: 0, col: 0 };
}

function createSpritePlayer(manifest, render, clock = globalThis) {
  let timer = null;
  let running = false;
  let mode = 'idle';
  let index = 0;

  function draw() {
    const animation = manifest.animations[mode];
    const step = animation.steps[index];
    render(step.file, mode, index, resolveAtlasCell(step.file));
    timer = clock.setTimeout(() => {
      index += 1;
      if (index === animation.steps.length) {
        index = 0;
        if (!animation.loop) mode = 'idle';
      }
      draw();
    }, step.durationMs);
  }

  return {
    start() {
      if (running) return;
      running = true;
      draw();
    },
    jump() {
      if (!running || mode === 'hover') return false;
      clock.clearTimeout(timer);
      mode = 'hover';
      index = 0;
      draw();
      return true;
    },
    stop() {
      clock.clearTimeout(timer);
      timer = null;
      running = false;
      mode = 'idle';
      index = 0;
      render(manifest.defaultFrame, mode, index, resolveAtlasCell(manifest.defaultFrame));
    },
    getMode() {
      return mode;
    },
  };
}

function normalizeNotificationPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawText = typeof raw.text === 'string' ? raw.text.trim() : '';
  const compact = rawText.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  const maxChars = 600;
  const text = compact.length > maxChars ? `${compact.slice(0, maxChars - 1).trimEnd()}…` : compact;
  const kind = raw.kind === 'error' ? 'error' : 'done';
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim().slice(0, 128) : '';
  const chatTitle = typeof raw.chatTitle === 'string' && raw.chatTitle.trim()
    ? raw.chatTitle.trim().slice(0, 80)
    : 'OMP chat';
  const workspaceName = typeof raw.workspaceName === 'string' ? raw.workspaceName.trim().slice(0, 60) : '';
  const timestamp = Number.isFinite(raw.timestamp) ? raw.timestamp : Date.now();
  return {
    sessionId,
    chatTitle,
    workspaceName,
    text: text || (kind === 'error' ? 'Turn ended with an error.' : 'Work finished.'),
    kind,
    timestamp,
  };
}

function clampMascotPosition(x, y, winW, winH, workArea) {
  const area = workArea || { x: 0, y: 0, width: 1280, height: 720 };
  const minX = area.x;
  const maxX = Math.max(area.x, area.x + area.width - winW);
  const minY = area.y;
  const maxY = Math.max(area.y, area.y + area.height - winH);
  return {
    x: Math.round(Math.min(maxX, Math.max(minX, Number.isFinite(x) ? x : maxX))),
    y: Math.round(Math.min(maxY, Math.max(minY, Number.isFinite(y) ? y : maxY))),
  };
}

module.exports = {
  resolveAtlasCell,
  createSpritePlayer,
  normalizeNotificationPayload,
  clampMascotPosition,
};
