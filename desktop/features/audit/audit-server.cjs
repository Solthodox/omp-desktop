'use strict';

const crypto = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');

const {
  auditPaths,
  resolveAuditDir,
  readRegularText,
  readScope,
  readFindings,
  postLead,
  normalizeRelPath,
} = require('./audit-schema.cjs');
const {getReconStatus} = require('./audit-recon.cjs');
const { startHunt, cancelHunt, getHuntStatus } = require('./audit-hunt.cjs');
const auditUi = require('./audit-ui-state.cjs');
const { buildPlaybookPrompt } = require('./audit-playbooks.js');
const {
  resolveInsideWorkspace,
  citeCheckFinding,
  extractEnclosingSymbol,
} = require('./solidity-verify.cjs');
const {
  detectWeb3Tools,
  runForgePoc,
} = require('./web3-tools.cjs');
const { exportBountyReport } = require('./bounty-report.cjs');

const designAssets = require('../workspace/design-assets.cjs');
const MAX_BODY_BYTES = 256 * 1024;
const MAX_ACTIVITY = 80;
const STATIC_ASSETS = {
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/warroom.css': { file: 'warroom.css', contentType: 'text/css; charset=utf-8' },
  '/static-analysis.js': {file:'static-analysis.js', contentType:'application/javascript; charset=utf-8'},
  '/warroom.js': { file: 'warroom.js', contentType: 'application/javascript; charset=utf-8' },
};

for (const name of designAssets) {
  STATIC_ASSETS[`/workspace/renderer/${name}`] = {
    file: `../../workspace/renderer/${name}`,
    contentType: name.endsWith('.otf') ? 'font/otf' : 'text/css; charset=utf-8',
  };
}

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

function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > limit) {
        reject(Object.assign(new Error('Request body too large.'), { statusCode: 413 }));
        chunks.length = 0;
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
  try {
    const dir = await resolveAuditDir(cwd, { create: false });
    if (!dir) return [];
    const reportsDir = path.join(dir, 'reports');
    const reportsDirStat = await fs.lstat(reportsDir);
    if (reportsDirStat.isSymbolicLink() || !reportsDirStat.isDirectory()) return [];
    const entries = await fs.readdir(reportsDir, { withFileTypes: true });
    const reports = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.md')) continue;
      const fullPath = path.join(reportsDir, entry.name);
      const stat = await fs.lstat(fullPath).catch(() => null);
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
  const staticRuns = auditUi.createStaticRunGroup();
  const activity = [];
  let server = null;
  let port = null;
  let url = '';
  let running = false;
  let rootWatcher = null;
  let auditWatcher = null;
  let debounceTimer = null;
  let generationTimer = null;
  let readingGeneration = false;
  let lastPushedMarker = null;
  let generationError = false;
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
    if (eventName === 'state') lastPushedMarker = data.refreshMarker;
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
    const [view, reports] = await Promise.all([auditUi.readState(cwd), listSavedReports(cwd)]);
    return {
      status: 'ready',
      cwd,
      projectName: path.basename(cwd),
      profile,
      url,
      port,
      tools: cachedTools,
      ...view,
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
    // Scope proposals and canonical source/dependency inputs can change without
    // a DB commit. Check the same freshness digest as Recon before pushing state.
    generationTimer = setInterval(async () => {
      if (!running || !sseClients.size || readingGeneration) return;
      readingGeneration = true;
      try {
        const marker = await auditUi.readRefreshMarker(cwd);
        if (running && (marker.refreshMarker !== lastPushedMarker || generationError)) {
          const view = await buildStateSnapshot();
          if (running) broadcast('state', view);
        }
        generationError = false;
      } catch {
        if (running && !generationError) broadcast('state-error', {message:'Audit state is unavailable. Refresh before acting.'});
        generationError = true;
      } finally { readingGeneration = false; }
    }, 1500);
    generationTimer.unref?.();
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
    clearInterval(generationTimer); generationTimer = null;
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
        const content = await fs.readFile(path.join(warroomAssetDir(), asset.file));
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
        // A newly joined client must not consume a generation update on behalf of existing subscribers.
        if (sseClients.size === 1) lastPushedMarker = snapshot.refreshMarker;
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
      try {
        const dir = await resolveAuditDir(cwd, { create: false });
        if (!dir) {
          sendJson(res, 404, { ok: false, error: 'Report not found.' });
          return;
        }
        const reportsDir = path.join(dir, 'reports');
        const reportsDirStat = await fs.lstat(reportsDir);
        if (reportsDirStat.isSymbolicLink() || !reportsDirStat.isDirectory()) {
          sendJson(res, 404, { ok: false, error: 'Report not found.' });
          return;
        }
        const fullPath = path.join(reportsDir, name);
        const markdown = await readRegularText(fullPath);
        sendJson(res, 200, { ok: true, name, relPath: `.omp-audit/reports/${name}`, markdown });
      } catch {
        sendJson(res, 404, { ok: false, error: 'Report not found.' });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/scope') {
      const body = await readJsonBody(req);
      const saved = await auditUi.approveScope(cwd, body.scope || body, 'warroom-human', body.expectedScopeRevision);
      attachAuditWatcher();
      pushActivity('scope', 'Updated .omp-audit/scope.json');
      const snapshot = await buildStateSnapshot();
      broadcast('state', snapshot);
      sendJson(res, 200, {
        ok: true,
        ...saved,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/slither') {
      const result = await staticRuns.run(signal => auditUi.runLegacySlither(cwd, {}, {signal}));
      const snapshot = await buildStateSnapshot();
      pushActivity('slither', 'Slither: ' + result.status);
      broadcast('state', snapshot);
      sendJson(res, result.ok ? 200 : 400, {...result, findings:snapshot.findings});
      return;
    }
    if (req.method === 'POST' && pathname === '/api/static/artifacts') {
      const body = await readJsonBody(req, 4 * 1024 * 1024);
      const result = await auditUi.registerReport(cwd, body);
      sendJson(res, 201, {ok:true, result});
      return;
    }
    if (req.method === 'POST' && pathname === '/api/static/run') {
      const body = await readJsonBody(req);
      const result = await staticRuns.run(signal => auditUi.startStatic(cwd, body, {signal}));
      pushActivity('static', 'Static batch: ' + result.status);
      broadcast('state', await buildStateSnapshot());
      sendJson(res, 200, {ok:true, result});
      return;
    }

    if (req.method === 'POST' && pathname === '/api/cite-check') {
      const body = await readJsonBody(req);
      const result = await citeCheckFinding(cwd, {
        file: body.file,
        line: body.line,
        claimedGuard: body.claimedGuard || '',
      });
      let locationMismatch = false;
      let expectedLocation = null;
      if (body.findingId) {
        const { findings } = await readFindings(cwd);
        const existing = findings.find(f => f.id === body.findingId);
        if (existing) {
          const reqFile = normalizeRelPath(body.file, cwd);
          const storedFile = normalizeRelPath(existing.file || '', cwd);
          const reqLine = Math.max(0, Math.floor(Number(body.line) || 0));
          const storedLine = Math.max(0, Math.floor(Number(existing.line) || 0));
          const fileMatches = Boolean(storedFile) && reqFile === storedFile;
          const lineMatches = storedLine > 0 && reqLine === storedLine;
          if (!fileMatches || !lineMatches) {
            locationMismatch = true;
            expectedLocation = `${storedFile}${storedLine ? `:${storedLine}` : ''}`;
          } else {
            await postLead(cwd, {
              id: existing.id, expectedRowVersion: body.expectedRowVersion ?? existing.rowVersion,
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
      }
      const payload = locationMismatch
        ? { ...result, locationMismatch: true, findingNotUpdated: true, expectedLocation }
        : result;
      pushActivity(
        'cite-check',
        `Cite-check ${result.file || body.file}:${result.line || body.line} → ${result.verified ? 'VERIFIED' : 'NOT VERIFIED'}${locationMismatch ? ` (mismatch; expected ${expectedLocation})` : ''}`,
      );
      const snapshot = await buildStateSnapshot();
      broadcast('state', snapshot);
      sendJson(res, 200, { ok: true, result: payload, findings: snapshot.findings });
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
            internalEvidence: true,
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
      const provenance = body.provenance || existing.provenance;
      const reason = typeof body.reopenReason === 'string' ? body.reopenReason.trim() : '';
      const evidence = typeof body.reopenEvidence === 'string' ? body.reopenEvidence.trim() : '';
      const reopening = existing.provenance === 'refuted' && provenance !== 'refuted';
      if (reopening && (!reason || !evidence || reason.length > 1000 || evidence.length > 1000)) {
        sendJson(res, 400, { ok:false, error:'Reopening requires a reason and a new evidence reference (1–1000 characters each).' });
        return;
      }
      let updated;
      try {
        updated = await postLead(cwd, {
          id: existing.id, expectedRowVersion: body.expectedRowVersion ?? existing.rowVersion ?? 0,
          title: existing.title,
          file: existing.file,
          line: existing.line,
          vulnClass: existing.vulnClass,
          provenance,
          refutationReason: reopening ? null : (body.refutationReason !== undefined ? body.refutationReason : existing.refutationReason),
          ...(reopening ? {reopenReason:reason,reopenEvidence:evidence} : {}),
          note: body.note || '',
          lane: 'human-triage',
          incrementSmoke: false,
        });
      } catch (error) {
        if (error.code !== 'STALE_FINDING') throw error;
        sendJson(res,409,{ok:false,error:error.message});
        return;
      }
      if (reopening && updated.finding.provenance === 'refuted') {
        sendJson(res,409,{ok:false,error:'Finding remains refuted. Refresh and review the current evidence.'});
        return;
      }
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

    if (req.method === 'POST' && pathname === '/api/hunt/start') {
      await readJsonBody(req);
      try {
        const started = await startHunt(cwd, { approvedBy: 'warroom-human', surface: 'warroom' });
        const status = await getHuntStatus(cwd);
        const result = { ...status, prompt: started.prompt, reused: started.reused, huntStatus: status.state };
        pushActivity('hunt', `Hunt ${result.runId || ''} ${started.reused ? 'reused' : 'started'} (${status.state})`);
        broadcast('state', await buildStateSnapshot());
        sendJson(res, 200, { ok: true, result });
      } catch (error) {
        sendJson(res, 409, { ok: false, error: error?.message || 'Could not start Stage 2 hunt.' });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/hunt/cancel') {
      await readJsonBody(req);
      try {
        const status = await cancelHunt(cwd, { approvedBy: 'warroom-human', surface: 'warroom' });
        pushActivity('hunt', `Hunt ${status.runId || ''} cancelled`);
        broadcast('state', await buildStateSnapshot());
        sendJson(res, 200, { ok: true, result: status });
      } catch (error) {
        sendJson(res, 409, { ok: false, error: error?.message || 'Could not cancel Stage 2 hunt.' });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/prompt') {
      const body = await readJsonBody(req);
      const [scopeRes, reconStatus] = await Promise.all([readScope(cwd), getReconStatus(cwd)]);
      if (body.kind === 'vibe-hunt' && reconStatus.state !== 'ready') {
        const errMsg = `Stage 2 Vibe Hunt requires a ready Recon snapshot (current state: "${reconStatus.state}"). Publish Stage 1 Recon first.`;
        pushActivity('prompt', `Blocked "vibe-hunt" dispatch: ${errMsg}`);
        sendJson(res, 409, { ok: false, error: errMsg, reconState: reconStatus.state, reasons: reconStatus.reasons });
        return;
      }
      if (typeof onDispatchPrompt !== 'function') {
        sendJson(res, 503, { ok: false, error: 'OMP chat dispatch is unavailable.' });
        return;
      }
      let huntDispatch = null;
      if (body.kind === 'vibe-hunt') {
        try {
          const started = await startHunt(cwd, { approvedBy: 'warroom-human', surface: 'warroom' });
          const huntStatus = await getHuntStatus(cwd);
          huntDispatch = {
            huntRunId: started.hunt.runId,
            reused: started.reused,
            huntStatus: huntStatus.state,
            prompt: started.prompt,
          };
        } catch (error) {
          sendJson(res, 409, { ok: false, error: error?.message || 'Could not start Stage 2 hunt.' });
          return;
        }
      }
      let finding = null;
      if (body.findingId) {
        const { findings } = await readFindings(cwd);
        finding = findings.find(f => f.id === body.findingId) || null;
      }
      const prompt = huntDispatch
        ? huntDispatch.prompt
        : (typeof body.prompt === 'string' && body.prompt.trim()
          ? body.prompt.trim()
          : buildPlaybookPrompt(body.kind, {
              scope: scopeRes.scope,
              scopeStatus: scopeRes.status,
              reconStatus,
              finding,
            }));
      if (!prompt) {
        sendJson(res, 400, { ok: false, error: 'Unknown playbook kind or empty prompt.' });
        return;
      }
      onDispatchPrompt({
        kind: body.kind || 'custom',
        prompt,
        findingId: finding?.id || null,
        ...(huntDispatch ? {
          huntRunId: huntDispatch.huntRunId,
          reused: huntDispatch.reused,
          huntStatus: huntDispatch.huntStatus,
        } : {}),
      });
      if (huntDispatch) {
        pushActivity('hunt', `Hunt ${huntDispatch.huntRunId} ${huntDispatch.reused ? 'reused' : 'started'} (${huntDispatch.huntStatus}); dispatched Vibe director prompt`);
        broadcast('state', await buildStateSnapshot());
      } else {
        pushActivity('prompt', `Dispatched "${body.kind || 'custom'}" playbook to active OMP chat`);
      }
      sendJson(res, 200, { ok: true, dispatched: true, ...(huntDispatch ? {
        huntRunId: huntDispatch.huntRunId, reused: huntDispatch.reused, huntStatus: huntDispatch.huntStatus,
      } : {}) });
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
    const cancelling = staticRuns.abort();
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
    await cancelling;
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
