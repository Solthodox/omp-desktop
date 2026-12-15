import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import errors from '../chat/error-text.cjs';
import { Database } from 'bun:sqlite';
import { getAutoresearchDbPath, getAutoresearchProjectDir, setProfile } from '@oh-my-pi/pi-utils';

const LIMIT = 192 * 1024;
const git = (cwd, args) => execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
  encoding: 'utf8', timeout: 5000, maxBuffer: LIMIT, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
}).trimEnd();
function safeFile(root, target) {
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Artifact outside experiment');
  const directories = [];
  let fd;
  try {
    let directory = fs.openSync(path.parse(root).root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    directories.push(directory);
    const parts = [...path.resolve(root).slice(1).split(path.sep), ...relative.split(path.sep)];
    for (const part of parts.slice(0, -1)) {
      directory = fs.openSync(`/proc/self/fd/${directory}/${part}`, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      directories.push(directory);
    }
    fd = fs.openSync(`/proc/self/fd/${directory}/${parts.at(-1)}`, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } finally { for (const directory of directories.reverse()) fs.closeSync(directory); }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('Not a file');
    const buffer = Buffer.alloc(Math.min(stat.size, 65536));
    const count = fs.readSync(fd, buffer);
    return { text: buffer.toString('utf8', 0, count), truncated: stat.size > count };
  } finally { fs.closeSync(fd); }
}
export default async function readBridge() {
  let answer;
  let db;
  try {
    const { scope, payload = {} } = JSON.parse(fs.readFileSync(3, 'utf8'));
    for (const key of Object.keys(process.env)) if (/^(PI_|OMP_|XDG_)/.test(key)) delete process.env[key];
    for (const [key, value] of Object.entries(scope.env || {})) if (/^(PI_|OMP_|XDG_)/.test(key)) process.env[key] = value;
    setProfile(scope.profile?.mode === 'named' ? scope.profile.name : undefined);
    let root = scope.cwd, branch = null;
    try { root = git(scope.cwd, ['rev-parse', '--show-toplevel']); branch = git(scope.cwd, ['branch', '--show-current']) || null; } catch {}
    const encoded = `--${root.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
    const override = process.env.OMP_AUTORESEARCH_DB_DIR;
    const dbPath = override ? path.resolve(scope.cwd, override, encoded + '.db') : getAutoresearchDbPath(encoded);
    const artifactRoot = override ? path.resolve(scope.cwd, override, encoded) : getAutoresearchProjectDir(encoded);
    if (!fs.existsSync(dbPath)) answer = { status: 'ok', experiments: [], branch, runs: [] };
    else {
      if (fs.realpathSync(dbPath) !== path.resolve(dbPath)) throw new Error('Unsafe database');
      db = new Database(dbPath, { readonly: true, create: false });
      db.run('PRAGMA query_only = ON');
      if (db.query('PRAGMA user_version').get().user_version !== 1) throw new Error('Unsupported autoresearch schema');
      const offset = Number.isSafeInteger(payload.offset) && payload.offset >= 0 ? payload.offset : 0;
      const experiments = db.query('SELECT id,name,goal,branch,primary_metric,metric_unit,direction,current_segment,max_iterations,notes,closed_at,baseline_commit FROM sessions ORDER BY id DESC LIMIT 101 OFFSET ?').all(payload.experimentOffset || 0);
      const selectedId = payload.experimentId ?? db.query('SELECT id FROM sessions WHERE branch IS ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(branch)?.id ?? experiments[0]?.id;
      const experiment = selectedId === undefined ? null : db.query('SELECT * FROM sessions WHERE id = ?').get(selectedId);
      const runs = experiment ? db.query('SELECT id,session_id,segment,started_at,completed_at,duration_ms,exit_code,timed_out,status,description,metric,parsed_primary,commit_hash,flagged,flagged_reason,abandoned_at FROM runs WHERE session_id = ? ORDER BY id LIMIT 101 OFFSET ?').all(experiment.id, offset) : [];
      const segmentMetrics = experiment ? db.query(`SELECT segment, MIN(COALESCE(metric, parsed_primary)) AS minimum, MAX(COALESCE(metric, parsed_primary)) AS maximum, (SELECT COALESCE(b.metric,b.parsed_primary) FROM runs b WHERE b.session_id = r.session_id AND b.segment = r.segment AND b.status = 'keep' AND b.flagged = 0 ORDER BY b.id LIMIT 1) AS baseline FROM runs r WHERE session_id = ? AND status = 'keep' AND flagged = 0 GROUP BY segment LIMIT 1000`).all(experiment.id) : [];
      const latestRun = experiment ? db.query('SELECT id,segment,metric,parsed_primary,status,flagged FROM runs WHERE session_id = ? ORDER BY id DESC LIMIT 1').get(experiment.id) : null;
      answer = { status: 'ok', branch, segmentMetrics, latestRun, experiments: experiments.slice(0, 100), nextExperimentOffset: experiments.length > 100 ? (payload.experimentOffset || 0) + 100 : null,
        experiment, runs: runs.slice(0, 100), nextOffset: runs.length > 100 ? offset + 100 : null };
      if (payload.runId && experiment) {
        const run = db.query('SELECT * FROM runs WHERE session_id = ? AND id = ?').get(experiment.id, payload.runId);
        if (!run) throw new Error('Iteration unavailable');
        answer.detail = run;
        delete run.log_path;
        const stored = db.query('SELECT log_path FROM runs WHERE id = ?').get(run.id);
        try { answer.log = safeFile(artifactRoot, stored.log_path); } catch { answer.log = { unavailable: true }; }
        if (typeof run.commit_hash === 'string' && /^[a-f0-9]{40,64}$/.test(run.commit_hash)) {
          try {
            if (git(root, ['cat-file', '-t', run.commit_hash]) !== 'commit') throw new Error('Missing commit');
            answer.patch = git(root, ['show', '--format=', '--no-ext-diff', '--no-textconv', '--unified=3', run.commit_hash, '--', path.relative(root, scope.cwd) || '.']); }
          catch { answer.patchUnavailable = true; }
        } else answer.patchUnavailable = true;
      }
    }
  } catch { answer = { status: 'unavailable', message: 'Autoresearch history could not be read safely with this OMP version. Retry after the experiment settles.' }; }
  finally { db?.close(); }
  const sanitize = value => typeof value === 'string' ? errors.sanitizeTurnError(value, 65536) : Array.isArray(value) ? value.map(sanitize) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item)])) : value;
  answer = sanitize(answer);
  let frame = JSON.stringify({ status: answer.status, result: answer });
  if (Buffer.byteLength(frame) > LIMIT) frame = JSON.stringify({ status: 'too-large', result: { status: 'too-large', message: 'This autoresearch record exceeds the preview limit.' } });
  fs.writeSync(4, frame + '\n');
  process.exit(0);
}
