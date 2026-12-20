'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const options = { windowsHide: true, shell: false, timeout: 12000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' };
const base = ['--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'diff.autoRefreshIndex=false'];

function parseStatus(output) {
  const entries = output.split('\0');
  const files = [];
  for (let i = 0; i < entries.length - 1; i++) {
    const entry = entries[i];
    if (entry.length < 4 || entry[2] !== ' ') throw new Error('Invalid Git status');
    const index = entry[0];
    const worktree = entry[1];
    const file = { path: entry.slice(3), index, worktree };
    if (index === 'R' || index === 'C' || worktree === 'R' || worktree === 'C') {
      file.previousPath = entries[++i];
      if (!file.previousPath) throw new Error('Invalid Git status');
    }
    files.push(file);
  }
  return files;
}

function parseNumstat(output) {
  const rows = output.split('\0');
  const counts = new Map();
  for (let i = 0; i < rows.length - 1; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t/.exec(rows[i]);
    if (!match) return new Map();
    let file = rows[i].slice(match[0].length);
    if (!file) {
      // Git encodes a rename as an empty field followed by the old and new paths.
      i += 2;
      file = rows[i];
    }
    if (!file || match[1] === '-' || match[2] === '-') continue;
    const additions = Number(match[1]), deletions = Number(match[2]);
    if (Number.isSafeInteger(additions) && Number.isSafeInteger(deletions)) counts.set(file, { additions, deletions });
  }
  return counts;
}

async function inspectGit(selection, { run = exec, env = process.env } = {}) {
  try {
    if (typeof selection?.cwd !== 'string' || !path.isAbsolute(selection.cwd)) {
      return { status: 'error', message: 'Choose an existing project directory.' };
    }
    const cwd = await fs.realpath(selection.cwd);
    if (!(await fs.stat(cwd)).isDirectory()) throw new Error('Invalid directory');
    const gitEnv = { ...env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX',
      'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete gitEnv[key];
    const git = async (dir, ...args) => (await run('git', [...base, '--literal-pathspecs', ...args],
      { ...options, cwd: dir, env: gitEnv })).stdout;
    let root;
    try { root = (await git(cwd, 'rev-parse', '--show-toplevel')).replace(/\n$/, ''); }
    catch (error) {
      if (error.code === 128 && /not a git repository/i.test(error.stderr || '')) {
        return { status: 'not-repository', cwd };
      }
      throw error;
    }
    if (!path.isAbsolute(root)) throw new Error('Invalid worktree root');
    const flags = ['--no-ext-diff', '--no-textconv', '--no-color', '--find-renames'];
    const [statusOutput, branchOutput, numstat] = await Promise.all([
      git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'),
      git(root, 'symbolic-ref', '--quiet', '--short', 'HEAD').catch(() => null),
      git(root, 'diff', ...flags, '--numstat', '-z', 'HEAD', '--').catch(() => null),
    ]);
    const counts = parseNumstat(numstat || '');
    const totals = numstat === null ? {} : { additions: 0, deletions: 0 };
    for (const count of counts.values()) {
      totals.additions += count.additions;
      totals.deletions += count.deletions;
    }
    const files = parseStatus(statusOutput).map(file => selection.review ? { ...file, ...counts.get(file.path) } : file);
    const selected = selection.file;
    const entry = typeof selected === 'string' && files.find(item => item.path === selected);
    if (selected !== undefined && !entry) {
      return { status: 'error', message: 'This file is no longer in the Git changes. Refresh the list.' };
    }
    let staged = '', unstaged = '', projectRelative, oversized;
    const boundedPatch = async (...args) => {
      try { return await git(root, ...args); }
      catch (error) {
        if (!selection.review || error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
        return null;
      }
    };
    if (selected !== undefined) {
      const paths = status => status === 'R' || status === 'C' ? [entry.previousPath, selected] : [selected];
      [staged, unstaged] = await Promise.all([
        boundedPatch('diff', '--cached', ...flags, '--', ...paths(entry.index)),
        boundedPatch('diff', ...flags, '--', ...paths(entry.worktree)),
      ]);
      if (selection.review) {
        oversized = { staged: staged === null, unstaged: unstaged === null };
        const relative = path.relative(cwd, path.resolve(root, selected));
        if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) &&
            entry.worktree !== 'D' && !(entry.index === 'D' && entry.worktree === ' ')) projectRelative = relative;
      }
    }
    return { status: 'ready', cwd, root, files, staged, unstaged,
      ...(selection.review && { projectRelative, oversized }),
      summary: { project: path.basename(root), branch: branchOutput?.trim() || 'Detached HEAD', changedFiles: files.length, ...totals } };
  } catch {
    return { status: 'error', message: 'Could not read Git changes. Check the project path and Git installation.' };
  }
}

module.exports = { inspectGit, parseStatus };
