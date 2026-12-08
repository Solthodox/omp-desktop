'use strict';

const { randomUUID } = require('node:crypto');
const { displayText, subagentHandle } = require('../tools/tool-feed.cjs');
const terminal = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled', 'stopped']);
const bounded = (value, size = 2048) => typeof value === 'string' ? value.slice(0, size) : '';

function childProjection(child, token) {
  if (!child || typeof child.id !== 'string' || !child.id || child.id.length > 256) return null;
  const status = bounded(child.status, 64).toLowerCase() || 'unknown';
  const progress = child.progress && typeof child.progress === 'object' ? {
    text: bounded(child.progress.text ?? child.progress.message, 1000),
    ...(Number.isFinite(child.progress.completed) && { completed: child.progress.completed }),
    ...(Number.isFinite(child.progress.total) && { total: child.progress.total }),
  } : null;
  const capabilities = child.capabilities && typeof child.capabilities === 'object' ? child.capabilities : {};
  const finalOutput = terminal.has(status) && Array.isArray(child.progress?.recentOutput) ?
    child.progress.recentOutput.at(-1) : '';
  return {
    token,
    key: child.id,
    name: subagentHandle(child.id),
    task: bounded(child.task ?? child.description, 1000) || 'Background task',
    status,
    progress,
    result: child.parentResult?.matched === true ? bounded(child.parentResult.text, 4000) :
      bounded(displayText(finalOutput), 4000),
    transcriptAvailable: capabilities.transcript === true,
    canSteer: capabilities.steer === true && !terminal.has(status),
    canStop: capabilities.stop === true && !terminal.has(status),
  };
}

class SubagentRoster {
  #rows = new Map();
  #tokens = new Map();
  #listeners = new Set();
  #run = 0;

  beginRun() { this.#run++; this.#rows.clear(); this.#tokens.clear(); this.#publish(); return this.#run; }
  get run() { return this.#run; }
  subscribe(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  #publish() { const rows = this.list(); for (const listener of this.#listeners) listener(rows); }

  #upsert(id, value) {
    if (typeof id !== 'string' || !id || id.length > 256 || !value || typeof value !== 'object') return false;
    const prior = this.#rows.get(id);
    const status = bounded(value.status ?? value.state, 64).toLowerCase();
    if (prior && terminal.has(prior.status) && !terminal.has(status)) return false;
    const source = { ...prior?.source, ...value, id };
    const token = prior?.token ?? randomUUID();
    const projected = childProjection(source, token);
    if (!projected) return false;
    this.#rows.set(id, { source, token, status: projected.status, projected });
    this.#tokens.set(token, id);
    let terminalCount = 0;
    for (const row of this.#rows.values()) if (terminal.has(row.status)) terminalCount++;
    while (terminalCount > 64) {
      const oldest = [...this.#rows.entries()].find(([, row]) => terminal.has(row.status));
      if (!oldest) break;
      this.#rows.delete(oldest[0]);
      this.#tokens.delete(oldest[1].token);
      terminalCount--;
    }
    return true;
  }

  ingestSnapshot(children) {
    if (!Array.isArray(children)) return this.list();
    let changed = false;
    for (const child of children) {
      const value = child?.payload ?? child;
      changed = this.#upsert(value?.id, value) || changed;
    }
    if (changed) this.#publish();
    return this.list();
  }

  ingestEvent(event) {
    if (!event || typeof event !== 'object') return this.list();
    const payload = event.payload && typeof event.payload === 'object' ? event.payload : event;
    const id = payload.progress?.id ?? payload.id ?? event.progress?.id ?? event.id;
    if (!id) return this.list();
    const prior = this.#rows.get(id)?.source ?? { id };
    const value = { ...prior, ...payload };
    if (payload.progress) value.progress = payload.progress;
    if (/end|complete|fail|cancel|stop/.test(event.type)) value.status = payload.status ?? 'completed';
    if (/start/.test(event.type)) value.status = payload.status ?? 'running';
    if (this.#upsert(id, value)) this.#publish();
    return this.list();
  }

  attachParentResults(toolCallId, results) {
    if (typeof toolCallId !== 'string' || !toolCallId || !Array.isArray(results)) return;
    let changed = false;
    for (const result of results.slice(0, 64)) {
      if (typeof result?.id !== 'string' || typeof result.output !== 'string') continue;
      const row = this.#rows.get(result.id);
      if (!row || row.source.parentToolCallId !== toolCallId) continue;
      changed = this.#upsert(result.id, { ...row.source,
        parentResult: { matched: true, text: displayText(result.output.slice(0, 4000)) } }) || changed;
    }
    if (changed) this.#publish();
  }

  list() {
    return [...this.#rows.values()].map(row => row.projected)
      .sort((a, b) => Number(terminal.has(a.status)) - Number(terminal.has(b.status)) || a.task.localeCompare(b.task));
  }
  resolve(token) { const id = this.#tokens.get(token); return id ? this.#rows.get(id)?.source ?? null : null; }

  async read(token, read) {
    const source = this.resolve(token);
    if (!source || typeof read !== 'function') throw new Error('That background task is no longer available.');
    const run = this.#run;
    const result = await read(source);
    if (run !== this.#run || this.resolve(token) !== source) throw new Error('The background task changed while loading.');
    return result;
  }

  async mutate(token, capability, mutate) {
    const source = this.resolve(token);
    const row = this.#rows.get(source?.id);
    if (!source || !row || row.projected[capability] !== true || typeof mutate !== 'function') {
      throw new Error('This action is unavailable for the selected background task.');
    }
    const run = this.#run;
    const result = await mutate(source);
    if (run !== this.#run || this.resolve(token) !== source) throw new Error('The background task changed before OMP confirmed the action.');
    return result;
  }
}

function safeTranscript(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.slice(-64).flatMap(entry => {
    if (!entry || !['assistant', 'tool'].includes(entry.role) || entry.visibility === 'private' ||
        entry.reasoning === true || entry.type === 'reasoning' || typeof entry.text !== 'string') return [];
    return [{ role: entry.role, text: bounded(displayText(entry.text), 4000) }];
  });
}

module.exports = { SubagentRoster, childProjection, safeTranscript };
