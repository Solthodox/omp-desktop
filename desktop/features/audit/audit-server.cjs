'use strict';

const crypto = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');

const {
  auditPaths,
  readScope,
  writeScope,
  readFindings,
  postLead,
} = require('./audit-schema.cjs');
const {
  resolveInsideWorkspace,
  citeCheckFinding,
  extractEnclosingSymbol,
} = require('./solidity-verify.cjs');
const {
  detectWeb3Tools,
  runSlither,
  runForgePoc,
} = require('./web3-tools.cjs');
const { exportBountyReport } = require('./bounty-report.cjs');

const MAX_BODY_BYTES = 256 * 1024;
const MAX_ACTIVITY = 80;
const STATIC_ASSETS = {
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/warroom.css': { file: 'warroom.css', contentType: 'text/css; charset=utf-8' },
  '/warroom.js': { file: 'warroom.js', contentType: 'application/javascript; charset=utf-8' },
};

function warroomAssetDir() {
  return path.join(__dirname, 'warroom');
}

function safeTokenEquals(expected, received) {
  if (typeof expected !== 'string' || typeof received !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(received, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isAllowedHost(hostHeader, port) {
  if (typeof hostHeader !== 'string') return false;
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  );
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large.'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body.'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function listSavedReports(cwd) {
  const { reportsDir } = auditPaths(cwd);
  try {
    const entries = await fs.readdir(reportsDir, { withFileTypes: true });
    const reports = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const fullPath = path.join(reportsDir, entry.name);
      const stat = await fs.stat(fullPath).catch(() => null);
      reports.push({
        name: entry.name,
        relPath: `.omp-audit/reports/${entry.name}`,
        size: stat ? stat.size : 0,
        updatedAt: stat ? stat.mtime.toISOString() : null,
      });
    }
    reports.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    return reports;
  } catch {
    return [];
  }
}

async function readSourceSnippet(cwd, relFile, lineNumber, radius = 35) {
  let target;
  try {
    target = resolveInsideWorkspace(cwd, relFile);
  } catch (err) {
    return { ok: false, error: err?.message || 'Invalid file path.' };
  }
  let realWorkspace;
  let realFile;
  try {
    [realWorkspace, realFile] = await Promise.all([fs.realpath(cwd), fs.realpath(target.resolved)]);
  } catch {
    return { ok: false, error: 'Source file not found.' };
  }
  const realRel = path.relative(realWorkspace, realFile);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
    return { ok: false, error: 'Target file escapes workspace directory.' };
  }
  const content = await fs.readFile(realFile, 'utf8');
  const lines = content.split(/\r?\n/);
  const totalLines = lines.length;
  const targetLine = Math.max(1, Math.min(totalLines, Number.parseInt(lineNumber, 10) || 1));
  const startLine = Math.max(1, targetLine - radius);
  const endLine = Math.min(totalLines, targetLine + radius);
  const snippet = [];
  for (let i = startLine; i <= endLine; i++) {
    snippet.push({ line: i, text: lines[i - 1] });
  }
  const enclosing = extractEnclosingSymbol(content, targetLine);
  return {
    ok: true,
    file: target.rel,
    targetLine,
    startLine,
    endLine,
    totalLines,
    enclosing,
    lines: snippet,
  };
}

function buildPlaybookPrompt(kind, scope, finding) {
  const inScope = Array.isArray(scope?.include) && scope.include.length
    ? scope.include.join(', ')
    : 'src/, contracts/';

  if (kind === 'recon') {
    return [
      'Run Stage 1 (Recon & Invariants) for this Web3 audit:',
      '1. Call `audit_situation_report` first.',
      `2. Inspect the in-scope contracts (${inScope}) and map actors, privileges, external calls, token flows, and core value-conservation invariants.`,
      '3. Post any initial architectural leads via `audit_post_lead` with `provenance: "source-anchored"`.',
    ].join('\n');
  }
  if (kind === 'vibe-hunt') {
    return [
      'Run Stage 2 (Multi-Lane Parallel Hunt) using Vibe mode if available:',
      '1. Every lane MUST call `audit_situation_report` first so we do not duplicate existing leads or re-investigate refuted dead-ends.',
      `2. Split in-scope contracts (${inScope}) into parallel audit lanes: (a) Access Control & Privileges, (b) Accounting, Shares & Rounding, (c) Oracles, Price Manipulation & Flash Loans, (d) Reentrancy & Cross-Contract State Machine.`,
      '3. Post every concrete lead via `audit_post_lead` (exact file + line + vulnClass + summary + impact).',
    ].join('\n');
  }
  if (kind === 'refute') {
    return [
      'Run Stage 3 (Adversarial Refutation & Deterministic Cite-Check):',
      '1. Call `audit_situation_report` to list all active non-proven leads.',
      '2. For each lead, actively try to disprove it. Use `audit_cite_check` to verify every claimed guard or modifier against executable Solidity code (never trust comments).',
      '3. Update disproven leads with `audit_post_lead` setting `provenance: "refuted"` and `refutationReason`. Promote surviving leads to `provenance: "survived"`.',
    ].join('\n');
  }
  if (kind === 'poc' && finding) {
    const loc = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}` : finding.id;
    return [
      `Build a minimal, fork-only Foundry PoC for finding ${finding.id} ("${finding.title}" at ${loc}):`,
      '1. Write a clean Foundry test under `test/` demonstrating concrete exploit impact.',
      `2. Run \`audit_run_poc\` with \`findingId: "${finding.id}"\`, \`testPath\`, and \`testName\` (strictly local/fork-only; never broadcast).`,
      '3. If the test fails because the bug is actually guarded, mark the finding `provenance: "refuted"` with `audit_post_lead`.',
    ].join('\n');
  }
  return '';
}

function createAuditWarroomServer({
  cwd,
  profile = 'security',
  env = process.env,
  onDispatchPrompt = null,
  onOpenExternal = null,
  onRequestStop = null,
} = {}) {
  if (!cwd || typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    throw new Error('Audit War Room server requires an absolute workspace cwd.');
  }

  const token = crypto.randomBytes(24).toString('hex');
  const sseClients = new Set();
  const activity = [];
  let server = null;
  let port = null;
  let url = '';
  let running = false;
  let rootWatcher = null;
  let auditWatcher = null;
  let debounceTimer = null;
  let cachedTools = null;

  function pushActivity(kind, message, meta = null) {
    const entry = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      at: new Date().toISOString(),
      kind,
      message,
      ...(meta ? { meta } : {}),
    };
    activity.unshift(entry);
    if (activity.length > MAX_ACTIVITY) activity.length = MAX_ACTIVITY;
    broadcast('activity', entry);
    return entry;
  }

  function broadcast(eventName, data) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  async function buildStateSnapshot({ refreshTools = false } = {}) {
    if (!cachedTools || refreshTools) {
      const list = await detectWeb3Tools(env);
      cachedTools = Object.fromEntries(
        (Array.isArray(list) ? list : []).map(item => [item.name, item]),
      );
    }
    const [{ scope }, { findings }, reports] = await Promise.all([
      readScope(cwd),
      readFindings(cwd),
      listSavedReports(cwd),
    ]);
    return {
      status: 'ready',
      cwd,
      projectName: path.basename(cwd),
      profile,
      url,
      port,
      tools: cachedTools,
      scope,
      findings,
      reports,
      activity: activity.slice(0, 40),
      updatedAt: new Date().toISOString(),
    };
  }

  function scheduleStateBroadcast(reason = 'Workspace audit state updated') {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      debounceTimer = null;
      if (!running) return;
      try {
        const snapshot = await buildStateSnapshot();
        broadcast('state', snapshot);
        if (reason) {
          pushActivity('fs', reason);
        }
      } catch {
        // Ignore transient read errors while files are being replaced
      }
    }, 150);
  }

  function attachAuditWatcher() {
    if (auditWatcher || !running) return;
    const { dir: auditDir } = auditPaths(cwd);
    try {
      if (!auditDir || !fsSync.existsSync(auditDir)) return;
      auditWatcher = fsSync.watch(auditDir, { persistent: false }, (_eventType, filename) => {
        const label = filename ? `.omp-audit/${filename} changed` : '.omp-audit updated';
        scheduleStateBroadcast(label);
      });
      auditWatcher.on('error', () => {
        try { auditWatcher?.close(); } catch {}
        auditWatcher = null;
      });
    } catch {
      auditWatcher = null;
    }
  }

  function startWatchers() {
    attachAuditWatcher();
    try {
      rootWatcher = fsSync.watch(cwd, { persistent: false }, (_eventType, filename) => {
        if (filename === '.omp-audit') {
          attachAuditWatcher();
          scheduleStateBroadcast('.omp-audit initialized');
        }
      });
      rootWatcher.on('error', () => {
        try { rootWatcher?.close(); } catch {}
        rootWatcher = null;
      });
    } catch {
      rootWatcher = null;
    }
  }

  function stopWatchers() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (auditWatcher) {
      try { auditWatcher.close(); } catch {}
      auditWatcher = null;
    }
    if (rootWatcher) {
      try { rootWatcher.close(); } catch {}
      rootWatcher = null;
    }
  }

  async function handleRequest(req, res) {
    if (!isAllowedHost(req.headers.host, port)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden host.' });
      return;
    }

    const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const pathname = parsedUrl.pathname;

    // Serve static clean-room frontend assets (token required on GET / to prevent casual cross-tab probing)
    if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(STATIC_ASSETS, pathname)) {
      if (pathname === '/' || pathname === '/index.html') {
        const queryToken = parsedUrl.searchParams.get('token') || '';
        const headerToken = String(req.headers['x-audit-token'] || '');
        if (!safeTokenEquals(token, queryToken) && !safeTokenEquals(token, headerToken)) {
          sendJson(res, 403, { ok: false, error: 'Missing or invalid session token.' });
          return;
        }
      }
      const asset = STATIC_ASSETS[pathname];
      try {
        const content = await fs.readFile(path.join(warroomAssetDir(), asset.file), 'utf8');
        res.writeHead(200, {
          'Content-Type': asset.contentType,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(content);
      } catch {
        sendJson(res, 500, { ok: false, error: 'Could not load War Room UI asset.' });
      }
      return;
    }

    // All API routes require the per-session token
    const providedToken = String(req.headers['x-audit-token'] || parsedUrl.searchParams.get('token') || '');
    if (!safeTokenEquals(token, providedToken)) {
      sendJson(res, 403, { ok: false, error: 'Unauthorized: invalid audit session token.' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      try {
        const snapshot = await buildStateSnapshot();
        res.write(`event: state\ndata: ${JSON.stringify(snapshot)}\n\n`);
      } catch {
        // Initial push failed; client can still call /api/state
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      const refreshTools = parsedUrl.searchParams.get('refreshTools') === '1';
      const snapshot = await buildStateSnapshot({ refreshTools });
      sendJson(res, 200, snapshot);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/source') {
      const file = parsedUrl.searchParams.get('file') || '';
      const line = parsedUrl.searchParams.get('line') || '1';
      const result = await readSourceSnippet(cwd, file, line);
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/report') {
      const name = parsedUrl.searchParams.get('name') || '';
      if (!name || name.includes('/') || name.includes('\\') || name.includes('..') || !name.endsWith('.md')) {
        sendJson(res, 400, { ok: false, error: 'Invalid report name.' });
        return;
      }
      const { reportsDir } = auditPaths(cwd);
      const fullPath = path.join(reportsDir, name);
      try {
        const markdown = await fs.readFile(fullPath, 'utf8');
        sendJson(res, 200, { ok: true, name, relPath: `.omp-audit/reports/${name}`, markdown });
      } catch {
        sendJson(res, 404, { ok: false, error: 'Report not found.' });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/scope') {
      const body = await readJsonBody(req);
      const saved = await writeScope(cwd, body);
      attachAuditWatcher();
      pushActivity('scope', 'Updated .omp-audit/scope.json');
      const snapshot = await buildStateSnapshot();
      broadcast('state', snapshot);
      sendJson(res, 200, { ok: true, scope: saved.scope });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/slither') {
      pushActivity('slither', 'Running Slither static analysis…');
      const { scope } = await readScope(cwd);
      const result = await runSlither(cwd, scope, { env });
      if (!result.ok) {
        pushActivity('slither', `Slither failed: ${result.error}`);
        sendJson(res, 400, { ok: false, error: result.error || 'Slither run failed.' });
        return;
      }
      let created = 0;
      let updated = 0;
      for (const lead of result.leads) {
        const resLead = await postLead(cwd, lead);
        if (resLead.action === 'created') created++;
        else updated++;
      }
      attachAuditWatcher();
      pushActivity('slither', `Slither finished: ${result.leads.length} in-scope (${created} new, ${updated} corroborated)`);
      const snapshot = await buildStateSnapshot();
      broadcast('state', snapshot);
      sendJson(res, 200, {
        ok: true,
        totalDetectors: result.totalDetectors,
        inScopeLeads: result.leads.length,
        created,
        updated,
        findings: snapshot.findings,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/cite-check') {
      const body = await readJsonBody(req);
      const result = await citeCheckFinding(cwd, {
        file: body.file,
        line: body.line,
        claimedGuard: body.claimedGuard || '',
      });
      if (body.findingId) {
        const { findings } = await readFindings(cwd);
        const existing = findings.find(f => f.id === body.findingId);
        if (existing) {
          await postLead(cwd, {
            id: existing.id,
            title: existing.title,
            file: existing.file,
            line: existing.line,
            vulnClass: existing.vulnClass,
            enclosing: result.enclosing,
            citeCheck: result,
            provenance: result.verified && existing.provenance === 'hypothesis' ? 'source-anchored' : existing.provenance,
            incrementSmoke: false,
          });
        }
      }
      pushActivity(
        'cite-check',
        `Cite-check ${result.file || body.file}:${result.line || body.line} → ${result.verified ? 'VERIFIED' : 'NOT VERIFIED'}`,
      );
      const snapshot = await buildStateSnapshot();
      broadcast('state', snapshot);
      sendJson(res, 200, { ok: true, result, findings: snapshot.findings });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/run-poc') {
      const body = await readJsonBody(req);
      const { scope } = await readScope(cwd);
      pushActivity('poc', `Running fork-only forge test (${body.testName || body.testPath || 'PoC'})…`);
      const result = await runForgePoc(
        cwd,
        {
          testPath: body.testPath,
          testName: body.testName,
          forkUrl: body.forkUrl || scope.forkUrl || '',
          forkBlock: body.forkBlock ?? scope.forkBlock ?? null,
          extraArgs: Array.isArray(body.extraArgs) ? body.extraArgs : [],
        },
        { env },
      );
      if (body.findingId) {
        const { findings } = await readFindings(cwd);
        const existing = findings.find(f => f.id === body.findingId);
        if (existing) {
          await postLead(cwd, {
            id: existing.id,
            title: existing.title,
            file: existing.file,
            line: existing.line,
            vulnClass: existing.vulnClass,
            provenance: result.passed ? 'poc-proven' : (result.compiled ? 'poc-compiled' : existing.provenance),
            poc: {
              testPath: body.testPath || null,
              testName: body.testName || null,
              passed: result.passed,
              compiled: result.compiled,
              exitCode: result.exitCode,
              command: result.command,
              ranAt: new Date().toISOString(),
            },
            incrementSmoke: false,
          });
        }
      }
      pushActivity(
        'poc',
        result.passed
          ? `PoC PASSED (${body.testName || body.testPath}) — promoted to poc-proven`
          : `PoC did not pass: ${result.error || `exit ${result.exitCode}`}`,
      );
      const snapshot = await buildStateSnapshot();
      broadcast('state', snapshot);
      sendJson(res, 200, { ok: result.ok, result, findings: snapshot.findings });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/finding/status') {
      const body = await readJsonBody(req);
      if (!body.id) {
        sendJson(res, 400, { ok: false, error: 'Finding id is required.' });
        return;
      }
      const { findings } = await readFindings(cwd);
      const existing = findings.find(f => f.id === body.id);
      if (!existing) {
        sendJson(res, 404, { ok: false, error: 'Finding not found.' });
        return;
      }
      const updated = await postLead(cwd, {
        id: existing.id,
        title: existing.title,
        file: existing.file,
        line: existing.line,
        vulnClass: existing.vulnClass,
        provenance: body.provenance || existing.provenance,
        refutationReason: body.refutationReason !== undefined ? body.refutationReason : existing.refutationReason,
        note: body.note || '',
        lane: 'human-triage',
        incrementSmoke: false,
      });
      pushActivity('triage', `Updated ${existing.id} → ${updated.finding.provenance}`);
      const snapshot = await buildStateSnapshot();
      broadcast('state', snapshot);
      sendJson(res, 200, { ok: true, finding: updated.finding, findings: snapshot.findings });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/export') {
      const body = await readJsonBody(req);
      const { scope } = await readScope(cwd);
      const { findings } = await readFindings(cwd);
      const finding = findings.find(f => f.id === body.findingId);
      if (!finding) {
        sendJson(res, 404, { ok: false, error: 'Finding not found.' });
        return;
      }
      const exported = await exportBountyReport(cwd, finding, scope, body.format || 'immunefi');
      pushActivity('export', `Exported ${exported.relPath} (${exported.format})`);
      const snapshot = await buildStateSnapshot();
      broadcast('state', snapshot);
      sendJson(res, 200, { ok: true, ...exported, reports: snapshot.reports });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/prompt') {
      const body = await readJsonBody(req);
      const { scope } = await readScope(cwd);
      let finding = null;
      if (body.findingId) {
        const { findings } = await readFindings(cwd);
        finding = findings.find(f => f.id === body.findingId) || null;
      }
      const prompt = typeof body.prompt === 'string' && body.prompt.trim()
        ? body.prompt.trim()
        : buildPlaybookPrompt(body.kind, scope, finding);
      if (!prompt) {
        sendJson(res, 400, { ok: false, error: 'Unknown playbook kind or empty prompt.' });
        return;
      }
      if (typeof onDispatchPrompt !== 'function') {
        sendJson(res, 503, { ok: false, error: 'OMP chat dispatch is unavailable.' });
        return;
      }
      onDispatchPrompt({ kind: body.kind || 'custom', prompt, findingId: finding?.id || null });
      pushActivity('prompt', `Dispatched "${body.kind || 'custom'}" playbook to active OMP chat`);
      sendJson(res, 200, { ok: true, dispatched: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/open-external') {
      if (typeof onOpenExternal === 'function' && url) {
        onOpenExternal(url);
        sendJson(res, 200, { ok: true });
      } else {
        sendJson(res, 503, { ok: false, error: 'External browser open unavailable.' });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/stop') {
      sendJson(res, 200, { ok: true, stopping: true });
      setImmediate(() => {
        if (typeof onRequestStop === 'function') onRequestStop();
        else void stop();
      });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found.' });
  }

  async function start() {
    if (running) return { url, port, token, cwd };
    server = http.createServer((req, res) => {
      Promise.resolve(handleRequest(req, res)).catch(err => {
        if (!res.headersSent) {
          sendJson(res, err?.statusCode || 500, { ok: false, error: err?.message || 'Internal server error.' });
        }
      });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    port = address.port;
    url = `http://127.0.0.1:${port}/?token=${token}`;
    running = true;
    startWatchers();
    pushActivity('server', `War Room started for ${path.basename(cwd)} on 127.0.0.1:${port}`);
    return { url, port, token, cwd };
  }

  async function stop() {
    if (!running && !server) return;
    running = false;
    stopWatchers();
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
    const active = server;
    server = null;
    port = null;
    url = '';
    if (active) {
      await new Promise(resolve => {
        active.close(() => resolve());
        if (typeof active.closeAllConnections === 'function') {
          active.closeAllConnections();
        }
      });
    }
  }

  return {
    start,
    stop,
    getState: () => ({ running, url, port, cwd, profile }),
    broadcastRefresh: reason => scheduleStateBroadcast(reason),
  };
}

module.exports = {
  createAuditWarroomServer,
  buildPlaybookPrompt,
  readSourceSnippet,
};
