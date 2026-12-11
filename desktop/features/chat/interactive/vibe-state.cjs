'use strict';

const { displayText } = require('../../tools/tool-feed.cjs');

const VALID_CLI = new Set(['fast', 'good']);
const VALID_STATE = new Set(['starting', 'running', 'idle', 'dead']);
const PRIVATE_CHANNEL = /^(?:thinking|reasoning|analysis|environment|system|developer)$/iu;

function bounded(value, limit) {
  return typeof value === 'string' ? displayText(value.slice(0, limit)) : '';
}

function normalizeVibeWorker(screen) {
  if (!screen || typeof screen !== 'object') return null;
  const id = bounded(screen.id, 128).trim();
  if (!id) return null;
  const cli = VALID_CLI.has(screen.cli) ? screen.cli : 'fast';
  const state = VALID_STATE.has(screen.state) ? screen.state : 'idle';
  const trace = Array.isArray(screen.trace)
    ? screen.trace.map(line => bounded(line, 240)).filter(Boolean).slice(-16)
    : [];
  const outputTail = Array.isArray(screen.outputTail)
    ? screen.outputTail.map(line => bounded(line, 400)).filter(Boolean).slice(-20)
    : [];
  return {
    id,
    cli,
    state,
    killed: screen.killed === true,
    model: bounded(screen.model, 160),
    turns: Number.isSafeInteger(screen.turns) && screen.turns >= 0 ? screen.turns : 0,
    queued: Number.isSafeInteger(screen.queued) && screen.queued >= 0 ? screen.queued : 0,
    ...(Number.isFinite(screen.turnStartedAt) && screen.turnStartedAt > 0 ? { turnStartedAt: screen.turnStartedAt } : {}),
    turnMessage: bounded(screen.turnMessage, 400),
    currentTool: bounded(screen.currentTool, 80),
    currentToolArgs: bounded(screen.currentToolArgs, 200),
    lastIntent: bounded(screen.lastIntent, 240),
    trace,
    outputTail,
    lastActivity: bounded(screen.lastActivity, 240),
    lastActivityAt: Number.isFinite(screen.lastActivityAt) && screen.lastActivityAt > 0 ? screen.lastActivityAt : 0,
  };
}

function normalizeVibeWorkers(screens) {
  if (!Array.isArray(screens)) return [];
  const seen = new Set();
  const result = [];
  for (const raw of screens) {
    const worker = normalizeVibeWorker(raw);
    if (!worker || seen.has(worker.id)) continue;
    seen.add(worker.id);
    result.push(worker);
    if (result.length >= 64) break;
  }
  return result;
}

function projectWorkerTranscript(messages, limit = 80) {
  if (!Array.isArray(messages)) return [];
  const entries = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object' || message.synthetic === true) continue;
    const role = message.role;
    if (role !== 'user' && role !== 'assistant') continue;
    if (PRIVATE_CHANNEL.test(message.channel || '')) continue;
    const texts = [];
    const tools = [];
    if (typeof message.content === 'string') {
      const clean = displayText(message.content.slice(0, 24000)).trim();
      if (clean) texts.push(clean);
    } else if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          const clean = displayText(block.text.slice(0, 24000)).trim();
          if (clean) texts.push(clean);
        } else if (block.type === 'toolCall' && typeof block.name === 'string') {
          tools.push(bounded(block.name, 80));
        }
      }
    }
    const text = texts.join('\n\n').slice(0, 24000);
    if (!text && !tools.length) continue;
    entries.push({
      role,
      text,
      ...(tools.length ? { tools: tools.slice(0, 24) } : {}),
      ...(Number.isFinite(message.timestamp) ? { at: message.timestamp } : {}),
    });
  }
  return entries.slice(-Math.max(1, limit));
}

function sanitizeWorkerMessage(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/\r\n?/gu, '\n').trim().slice(0, 16000);
}

module.exports = {
  normalizeVibeWorker,
  normalizeVibeWorkers,
  projectWorkerTranscript,
  sanitizeWorkerMessage,
};
