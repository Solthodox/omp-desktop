'use strict';

const { displayText } = require('../tools/tool-feed.cjs');

const VALID_STATUS = new Set(['pending', 'in_progress', 'completed', 'abandoned']);
const bounded = (value, limit) => typeof value === 'string' ? displayText(value.slice(0, limit)).trim() : '';

function normalizeTodoPhases(rawPhases) {
  if (!Array.isArray(rawPhases)) return [];
  const phases = [];
  for (const rawPhase of rawPhases) {
    if (!rawPhase || typeof rawPhase !== 'object') continue;
    const name = bounded(rawPhase.name, 160) || `Phase ${phases.length + 1}`;
    const rawTasks = Array.isArray(rawPhase.tasks) ? rawPhase.tasks : [];
    const tasks = [];
    for (const rawTask of rawTasks) {
      if (!rawTask || typeof rawTask !== 'object') continue;
      const content = bounded(rawTask.content, 400);
      if (!content) continue;
      const status = VALID_STATUS.has(rawTask.status) ? rawTask.status : 'pending';
      const details = bounded(rawTask.details, 600);
      const notes = Array.isArray(rawTask.notes)
        ? rawTask.notes.map(n => bounded(n, 300)).filter(Boolean).slice(0, 16)
        : [];
      tasks.push({
        content,
        status,
        ...(details ? { details } : {}),
        ...(notes.length ? { notes } : {}),
      });
      if (tasks.length >= 64) break;
    }
    if (tasks.length) phases.push({ name, tasks });
    if (phases.length >= 24) break;
  }
  return phases;
}

function extractTodoPhasesFromToolEnd(frame) {
  if (!frame || frame.type !== 'tool_execution_end' || frame.toolName !== 'todo') return null;
  const details = frame.result?.details;
  if (!details || !Array.isArray(details.phases)) return null;
  if (details.uncommitted) return null;
  return normalizeTodoPhases(details.phases);
}

module.exports = { normalizeTodoPhases, extractTodoPhasesFromToolEnd };
