'use strict';

const http = require('node:http');
const { randomBytes, timingSafeEqual } = require('node:crypto');

const MAX_BODY = 64 * 1024;
const READ_ONLY_ACTIONS = new Set(['snapshot', 'screenshot']);
const ALLOWED_ACTIONS = new Set([...READ_ONLY_ACTIONS, 'navigate', 'click', 'press', 'type', 'scroll', 'back', 'forward', 'reload']);

function tokenMatches(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function createBrowserBridge({ dispatch }) {
  if (typeof dispatch !== 'function') throw new TypeError('dispatch is required');
  const sessions = new Map();
  let server;
  let baseUrl;
  let starting;

  function findSession(authHeader) {
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return null;
    const candidate = authHeader.slice(7).trim();
    if (!candidate) return null;
    for (const [token, entry] of sessions) {
      if (tokenMatches(candidate, token)) return entry;
    }
    return null;
  }

  async function ensureStarted() {
    if (baseUrl) return baseUrl;
    if (starting) return starting;
    starting = new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/action') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not found' }));
          return;
        }
        const entry = findSession(req.headers.authorization);
        if (!entry) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        const chunks = [];
        let size = 0;
        let overflow = false;
        req.on('data', chunk => {
          size += chunk.length;
          if (size > MAX_BODY) {
            overflow = true;
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', async () => {
          if (overflow) {
            if (!res.headersSent) {
              res.writeHead(413, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'Request too large' }));
            }
            return;
          }
          let payload;
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
            return;
          }
          if (!payload || typeof payload !== 'object' || !ALLOWED_ACTIONS.has(payload.action)) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'Unsupported browser action' }));
            return;
          }
          if (findSession(req.headers.authorization) !== entry) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'Unauthorized' }));
            return;
          }
          let readOnly;
          try {
            readOnly = typeof entry.readOnly === 'function' ? Boolean(entry.readOnly()) : entry.readOnly === true;
          } catch {
            readOnly = true;
          }
          if (readOnly && !READ_ONLY_ACTIONS.has(payload.action)) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'Plan browser access is read-only. Use snapshot or screenshot.' }));
            return;
          }
          try {
            const workspaceKey = entry.getWorkspaceKey();
            const isAssistant = typeof entry.assistant === 'function' ? Boolean(entry.assistant()) : entry.assistant === true;
            const result = await dispatch(workspaceKey, payload, readOnly, {
              assistant: isAssistant,
              ...(isAssistant && { current: entry.assistantCurrent, onNavigationAsk: entry.onAssistantNavigationAsk }),
            });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(result ?? { status: 'ok' }));
          } catch (error) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: error?.message || 'Browser action failed' }));
          }
        });
      });
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        server = srv;
        const { port } = srv.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve(baseUrl);
      });
    });
    return starting;
  }

  return {
    async issueSession(getWorkspaceKey, { readOnly = false, assistant = false, assistantCurrent, onAssistantNavigationAsk } = {}) {
      const url = await ensureStarted();
      const token = randomBytes(32).toString('hex');
      sessions.set(token, { getWorkspaceKey, readOnly, assistant, assistantCurrent, onAssistantNavigationAsk });
      return {
        url,
        token,
        revoke() { sessions.delete(token); },
      };
    },
    revokeAll() {
      sessions.clear();
    },
    async close() {
      sessions.clear();
      if (!server) return;
      const current = server;
      server = undefined;
      baseUrl = undefined;
      starting = undefined;
      await new Promise(resolve => current.close(() => resolve()));
    },
  };
}

module.exports = { createBrowserBridge };
