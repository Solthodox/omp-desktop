'use strict';

const { displayText } = require('../../tools/tool-feed.cjs');
const terminal = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled', 'stopped']);
const bounded = (value, limit) => typeof value === 'string' ? displayText(value.slice(0, limit)) : '';

function progressOf(job) {
  const value = job.progress;
  const text = bounded(typeof value === 'string' ? value : value?.text ?? value?.message ?? job.progressText, 1000);
  const progress = {};
  if (text) progress.text = text;
  for (const key of ['completed', 'total'])
    if (Number.isFinite(value?.[key])) progress[key] = value[key];
  return Object.keys(progress).length ? progress : null;
}

function asyncJobRows(ctx, snapshot) {
  const sessionId = ctx.sessionManager?.getSessionId?.();
  const ownerId = ctx.agent?.id;
  if (ctx.agent?.kind !== 'main' || typeof ownerId !== 'string' || !ownerId ||
      typeof sessionId !== 'string' || !sessionId) return null;
  const items = Array.isArray(snapshot) ? snapshot :
    [...(Array.isArray(snapshot?.running) ? snapshot.running : []),
      ...(Array.isArray(snapshot?.recent) ? snapshot.recent : [])];
  const seen = new Set(), children = [];
  for (const job of items) {
    if (job?.type !== 'task' || typeof job.id !== 'string' || !job.id || job.id.length > 256 ||
        job.ownerId !== ownerId || seen.has(job.id)) continue;
    seen.add(job.id);
    const agentId = typeof job.agentId === 'string' && job.agentId.length <= 256 ? job.agentId : job.id;
    const status = bounded(job.status, 64).toLowerCase() || 'unknown';
    const name = bounded(job.label || agentId || 'Subagent', 120);
    const task = bounded(job.intent || job.label, 1000) || 'Background task';
    const progress = progressOf(job);
    const output = typeof job.result === 'string' ? job.result : typeof job.output === 'string' ? job.output :
      terminal.has(status) && Array.isArray(job.progress?.recentOutput) ? job.progress.recentOutput.at(-1) : '';
    children.push({
      token: `plan:${agentId}`, key: agentId, name, task, status, progress,
      result: terminal.has(status) ? bounded(output, 4000) : '',
      transcriptAvailable: false, canSteer: false, canStop: false,
    });
  }
  return { sessionId, children: children.slice(0, 64) };
}

module.exports = { asyncJobRows };
