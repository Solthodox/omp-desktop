'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { normalizeRelPath } = require('./audit-schema.cjs');

const FORBIDDEN_FORGE_FLAGS = [
  '--broadcast',
  '--private-key',
  '--mnemonic',
  '--mnemonics',
  '--mnemonic-indexes',
  '--mnemonic-derivation-paths',
  '--keystore',
  '--password',
  '--password-file',
  '--ledger',
  '--trezor',
  '--aws',
  '--gcp',
  '--unlocked',
  '--sender',
  '--raw',
  '--verify',
  '--etherscan-api-key',
];

const TOOL_NAMES = ['forge', 'slither', 'echidna', 'medusa'];

function buildToolEnv(baseEnv = process.env) {
  const home = baseEnv.HOME || os.homedir();
  const extraDirs = [
    path.join(home, '.foundry', 'bin'),
    path.join(home, '.local', 'bin'),
  ];
  const currentPath = baseEnv.PATH || '';
  const parts = currentPath.split(path.delimiter).filter(Boolean);
  for (const dir of extraDirs) {
    if (!parts.includes(dir)) parts.push(dir);
  }
  return { ...baseEnv, PATH: parts.join(path.delimiter) };
}

function findBinary(name, env) {
  const pathVal = env.PATH || '';
  for (const dir of pathVal.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // keep searching
    }
  }
  return null;
}

function spawnCapture(cmd, args, { cwd, env, timeoutMs = 10000 } = {}) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
    }, timeoutMs);

    child.stdout.on('data', chunk => {
      if (stdout.length < 2_000_000) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 500_000) stderr += chunk.toString('utf8');
    });

    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr || err.message, timedOut, error: err.message });
    });

    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: typeof code === 'number' ? code : -1, stdout, stderr, timedOut, error: null });
    });
  });
}

async function detectWeb3Tools(baseEnv = process.env) {
  const env = buildToolEnv(baseEnv);
  const results = [];
  for (const name of TOOL_NAMES) {
    const binPath = findBinary(name, env);
    if (!binPath) {
      results.push({ name, available: false, path: null, version: null });
      continue;
    }
    const verArgs = name === 'echidna' ? ['--version'] : ['--version'];
    const res = await spawnCapture(binPath, verArgs, { env, timeoutMs: 4000 });
    const firstLine = (res.stdout || res.stderr || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
    results.push({
      name,
      available: true,
      path: binPath,
      version: firstLine.slice(0, 120),
    });
  }
  return results;
}

function redactRpcUrl(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/(https?:\/\/[^\s/]+\/(?:v2|v3|rpc)\/)([A-Za-z0-9_-]{8,})/gi, '$1[REDACTED]')
    .replace(/([?&](?:api[_-]?key|key|token)=)([^&\s]+)/gi, '$1[REDACTED]');
}

function validateForgePocOptions(opts = {}) {
  if (!opts || typeof opts !== 'object') {
    throw new Error('Forge PoC options must be an object.');
  }
  const testPath = typeof opts.testPath === 'string' ? opts.testPath.trim() : '';
  const testName = typeof opts.testName === 'string' ? opts.testName.trim() : '';
  const forkUrl = typeof opts.forkUrl === 'string' ? opts.forkUrl.trim() : '';
  const forkBlock = opts.forkBlock === null || opts.forkBlock === undefined || opts.forkBlock === ''
    ? null
    : Number(opts.forkBlock);

  const inspectFields = [testPath, testName, forkUrl, ...(Array.isArray(opts.extraArgs) ? opts.extraArgs : [])];
  for (const raw of inspectFields) {
    const str = String(raw || '');
    const lower = str.toLowerCase();
    for (const forbidden of FORBIDDEN_FORGE_FLAGS) {
      if (lower === forbidden || lower.startsWith(`${forbidden}=`) || lower.includes(` ${forbidden}`)) {
        throw new Error(`Refused unsafe Foundry flag "${forbidden}". Only local/fork-only forge test execution is allowed.`);
      }
    }
  }

  if (testPath && (testPath.startsWith('-') || testPath.includes('..') || /[\0\r\n]/.test(testPath))) {
    throw new Error('Invalid testPath for forge test.');
  }
  if (testName && (testName.startsWith('-') || /[\0\r\n]/.test(testName))) {
    throw new Error('Invalid testName for forge test.');
  }
  if (forkUrl && !/^https?:\/\//i.test(forkUrl)) {
    throw new Error('forkUrl must start with http:// or https://.');
  }
  if (forkBlock !== null && (!Number.isInteger(forkBlock) || forkBlock <= 0)) {
    throw new Error('forkBlock must be a positive integer.');
  }

  const args = ['test', '-vvv'];
  if (testPath) args.push('--match-path', testPath);
  if (testName) args.push('--match-test', testName);
  if (forkUrl) args.push('--fork-url', forkUrl);
  if (forkBlock !== null) args.push('--fork-block-number', String(forkBlock));

  return { args, testPath, testName, forkUrl, forkBlock };
}

async function runForgePoc(cwd, opts = {}, { env: baseEnv = process.env, timeoutMs = 180000 } = {}) {
  const validated = validateForgePocOptions(opts);
  const env = buildToolEnv(baseEnv);
  const forgeBin = findBinary('forge', env);
  if (!forgeBin) {
    return {
      ok: false,
      passed: false,
      error: 'Foundry `forge` binary was not found on PATH.',
      command: `forge ${validated.args.join(' ')}`,
      output: '',
    };
  }

  const res = await spawnCapture(forgeBin, validated.args, { cwd, env, timeoutMs });
  const combined = redactRpcUrl([res.stdout, res.stderr].filter(Boolean).join('\n'));
  const passMatches = combined.match(/\[PASS\]/g) || [];
  const failMatches = combined.match(/\[FAIL/g) || [];
  const passed = !res.timedOut && res.code === 0 && passMatches.length > 0 && failMatches.length === 0;

  return {
    ok: !res.error && !res.timedOut,
    passed,
    exitCode: res.code,
    timedOut: res.timedOut,
    passCount: passMatches.length,
    failCount: failMatches.length,
    command: redactRpcUrl(`forge ${validated.args.join(' ')}`),
    output: combined.slice(-6000),
    error: res.timedOut ? 'forge test timed out' : (res.error || null),
    ranAt: new Date().toISOString(),
  };
}

function matchesScope(relPath, scope) {
  if (!relPath) return false;
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const excludes = Array.isArray(scope?.exclude) ? scope.exclude : [];
  for (const ex of excludes) {
    const clean = ex.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\*+$/, '');
    if (clean && (norm === clean || norm.startsWith(clean.endsWith('/') ? clean : `${clean}/`))) {
      return false;
    }
  }
  const includes = Array.isArray(scope?.include) ? scope.include : [];
  if (!includes.length) return false;
  for (const inc of includes) {
    const clean = inc.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\*+$/, '');
    if (clean && (norm === clean || norm.startsWith(clean.endsWith('/') ? clean : `${clean}/`))) {
      return true;
    }
  }
  return false;
}

function mapSlitherImpact(impact) {
  const v = String(impact || '').toLowerCase();
  if (v === 'high') return 'high';
  if (v === 'medium') return 'medium';
  if (v === 'low') return 'low';
  return 'info';
}

function parseSlitherJson(rawJson, cwd, scope) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, leads: [], error: 'Could not parse Slither JSON output.' };
  }
  const detectors = Array.isArray(parsed?.results?.detectors) ? parsed.results.detectors : [];
  const leads = [];

  for (const det of detectors) {
    const elements = Array.isArray(det.elements) ? det.elements : [];
    const primary = elements.find(e => e?.source_mapping?.filename_relative || e?.source_mapping?.filename_absolute);
    const rawFile = primary?.source_mapping?.filename_relative || primary?.source_mapping?.filename_absolute || '';
    const file = normalizeRelPath(rawFile, cwd);
    if (file && scope && !matchesScope(file, scope)) continue;

    const lines = Array.isArray(primary?.source_mapping?.lines) ? primary.source_mapping.lines : [];
    const line = lines.length ? Number(lines[0]) || 0 : 0;
    const check = det.check || 'slither-detector';
    const impact = mapSlitherImpact(det.impact);
    const confidence = det.confidence || 'Unknown';
    const desc = typeof det.description === 'string' ? det.description.trim() : '';

    leads.push({
      title: `Slither: ${check}`,
      file,
      line,
      vulnClass: check,
      severity: impact,
      provenance: file && line > 0 ? 'source-anchored' : 'hypothesis',
      summary: desc.slice(0, 500),
      lane: 'slither',
      source: 'scanner',
      note: `Slither detector "${check}" (impact=${det.impact || 'Unknown'}, confidence=${confidence})`,
    });
  }

  return { ok: true, leads, totalDetectors: detectors.length };
}

async function runSlither(cwd, scope, { env: baseEnv = process.env, timeoutMs = 120000 } = {}) {
  const env = buildToolEnv(baseEnv);
  const slitherBin = findBinary('slither', env);
  if (!slitherBin) {
    return {
      ok: false,
      status: 'skipped',
      slitherVersion: null,
      leads: [],
      totalDetectors: 0,
      error: '`slither` binary was not found on PATH.',
    };
  }
  const verRes = await spawnCapture(slitherBin, ['--version'], { cwd, env, timeoutMs: 4000 });
  const slitherVersion = (verRes.stdout || verRes.stderr || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-slither-'));
  const jsonFile = path.join(tmpDir, 'slither.json');
  try {
    const res = await spawnCapture(slitherBin, ['.', '--json', jsonFile], { cwd, env, timeoutMs });
    if (res.timedOut) {
      return {
        ok: false,
        status: 'failed',
        slitherVersion,
        leads: [],
        totalDetectors: 0,
        error: 'Slither timed out.',
      };
    }
    let rawJson = '';
    try {
      rawJson = fs.readFileSync(jsonFile, 'utf8');
    } catch {
      rawJson = '';
    }
    if (!rawJson.trim()) {
      return {
        ok: false,
        status: 'failed',
        slitherVersion,
        leads: [],
        totalDetectors: 0,
        error: (res.stderr || res.stdout || 'Slither returned no JSON output.').trim().slice(0, 800),
      };
    }
    const parsed = parseSlitherJson(rawJson, cwd, scope);
    if (!parsed.ok) {
      return {
        ...parsed,
        status: 'failed',
        slitherVersion,
        totalDetectors: 0,
        exitCode: res.code,
        stderr: (res.stderr || '').slice(-1500),
      };
    }
    const stderrText = (res.stderr || '').slice(-1500);
    return {
      ...parsed,
      status: res.code === 0 ? 'success' : 'partial',
      slitherVersion,
      exitCode: res.code,
      stderr: stderrText,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = {
  FORBIDDEN_FORGE_FLAGS,
  TOOL_NAMES,
  buildToolEnv,
  findBinary,
  detectWeb3Tools,
  redactRpcUrl,
  validateForgePocOptions,
  runForgePoc,
  matchesScope,
  parseSlitherJson,
  runSlither,
};
