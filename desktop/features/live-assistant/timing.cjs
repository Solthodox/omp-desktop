'use strict';

const STAGE = Object.freeze({ connectionStart: 1, connectionReady: 2, speechEnd: 3,
  outputLevel: 4, delegation: 5, admission: 6, observation: 7, helperReady: 8,
  dispatch: 9, returned: 10, inkAck: 11, settled: 12, stop: 13,
  approvalStart: 14, approvalEnd: 15, frameCapture: 16, frameOffer: 17,
  frameDrop: 18, firstAudio: 19, played: 20 });
const STAGES = new Set(Object.values(STAGE));

function createTiming(enabled, { now = () => performance.now(), emit = line => process.stderr.write(line) } = {}) {
  if (!enabled) return null;
  const origin = now();
  const records = new Array(256);
  let count = 0;
  return {
    mark(stage, duration) {
      if (!STAGES.has(stage)) return;
      const record = { stage, ms: now() - origin };
      if (Number.isFinite(duration) && duration >= 0) record.durationMs = duration;
      records[count++ % records.length] = record;
      emit(`${JSON.stringify(record)}\n`);
    },
    snapshot() {
      const start = Math.max(0, count - records.length);
      return Array.from({ length: count - start }, (_, i) => ({ ...records[(start + i) % records.length] }));
    },
  };
}

module.exports = { createTiming, STAGE };
