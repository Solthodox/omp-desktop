#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {
  CASES_DIR,
  loadCase,
  listCases,
  scaffoldCase,
  scoreFindings,
  compareReports,
} = require('../desktop/features/audit/audit-benchmark.cjs');
const { readAuditView } = require('../desktop/features/audit/audit-store.cjs');

const USAGE = [
  'Usage:',
  '  node scripts/audit-benchmark.cjs list',
  '  node scripts/audit-benchmark.cjs scaffold <caseId> <dest>',
  '  node scripts/audit-benchmark.cjs score --case <caseDir> --cwd <projectDir>',
  '  node scripts/audit-benchmark.cjs compare <baseline.json> <candidate.json>',
].join('\n');

class UsageError extends Error {}

async function requireDirectory(target, label) {
  const resolved = path.resolve(target);
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch (err) {
    throw new Error(`Invalid ${label} directory: ${target} (${err.message})`);
  }
  if (!stat.isDirectory()) throw new Error(`Invalid ${label} directory (not a directory): ${target}`);
  return resolved;
}

async function findCaseDir(caseId) {
  const cases = await listCases();
  if (!cases.some(entry => entry.id === caseId)) throw new Error(`Unknown case: ${caseId}`);
  let entries;
  try {
    entries = await fs.readdir(CASES_DIR, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Cannot read cases directory: ${err.message}`);
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(CASES_DIR, entry.name);
    try {
      const manifest = await loadCase(dir);
      if (manifest.id === caseId) return dir;
    } catch {
      // Ignore incomplete directories when resolving a known case id.
    }
  }
  throw new Error(`Unknown case: ${caseId}`);
}

function parseScoreArgs(args) {
  let caseDir = null;
  let cwd = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--case' || arg === '--cwd') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`Missing value for ${arg}.`);
      if (arg === '--case') caseDir = value;
      else cwd = value;
      i += 1;
    } else {
      throw new UsageError(`Unknown argument: ${arg}`);
    }
  }
  if (!caseDir || !cwd) throw new UsageError('score requires --case <caseDir> and --cwd <projectDir>.');
  return { caseDir, cwd };
}

async function run(argv) {
  const [command, ...args] = argv;
  if (!command) throw new UsageError('Missing command.');

  if (command === 'list') {
    if (args.length > 0) throw new UsageError('list takes no arguments.');
    const cases = await listCases();
    process.stdout.write(`${JSON.stringify(cases)}\n`);
    return 0;
  }

  if (command === 'scaffold') {
    if (args.length !== 2 || !args[0] || !args[1]) {
      throw new UsageError('scaffold requires <caseId> <dest>.');
    }
    const caseDir = await findCaseDir(args[0]);
    const destination = await scaffoldCase(caseDir, args[1]);
    process.stdout.write(`${destination}\n`);
    return 0;
  }

  if (command === 'score') {
    const { caseDir, cwd } = parseScoreArgs(args);
    const resolvedCaseDir = await requireDirectory(caseDir, 'case');
    const resolvedCwd = await requireDirectory(cwd, 'project');
    const caseData = await loadCase(resolvedCaseDir);
    const result = await readAuditView(resolvedCwd, async (generation, state) => {
      const findings = Array.isArray(state.findings?.findings) ? state.findings.findings : [];
      const runId = typeof state.hunt?.runId === 'string' ? state.hunt.runId : null;
      const scored = scoreFindings(findings, caseData, { huntRunId: runId });
      return {
        caseId: caseData.id,
        kind: caseData.kind,
        cwd: resolvedCwd,
        generation,
        runId,
        raw: scored.raw,
        validation: scored.validation,
        cleanPass: scored.raw.cleanPass,
      };
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  }

  if (command === 'compare') {
    if (args.length !== 2 || !args[0] || !args[1]) {
      throw new UsageError('compare requires <baseline.json> <candidate.json>.');
    }
    let baseline;
    let candidate;
    try {
      baseline = JSON.parse(await fs.readFile(path.resolve(args[0]), 'utf8'));
    } catch (err) {
      throw new Error(`Cannot read baseline report: ${err.message}`);
    }
    try {
      candidate = JSON.parse(await fs.readFile(path.resolve(args[1]), 'utf8'));
    } catch (err) {
      throw new Error(`Cannot read candidate report: ${err.message}`);
    }
    process.stdout.write(`${JSON.stringify(compareReports(baseline, candidate))}\n`);
    return 0;
  }

  throw new UsageError(`Unknown command: ${command}`);
}

async function main(argv = process.argv.slice(2)) {
  try {
    return await run(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`${err.message}\n${USAGE}\n`);
      return 2;
    }
    process.stderr.write(`${err.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  main().then(code => {
    if (code !== 0) process.exitCode = code;
  });
}

module.exports = { main };
