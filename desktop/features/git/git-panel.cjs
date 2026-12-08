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
    const [statusOutput, branchOutput] = await Promise.all([
      git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'),
      git(root, 'symbolic-ref', '--quiet', '--short', 'HEAD').catch(() => null),
    ]);
    const files = parseStatus(statusOutput);
    const selected = selection.file;
    const entry = typeof selected === 'string' && files.find(item => item.path === selected);
    if (selected !== undefined && !entry) {
      return { status: 'error', message: 'This file is no longer in the Git changes. Refresh the list.' };
    }
    let staged = '';
    let unstaged = '';
    if (selected !== undefined) {
      const flags = ['--no-ext-diff', '--no-textconv', '--no-color', '--find-renames'];
      const paths = status => status === 'R' || status === 'C' ? [entry.previousPath, selected] : [selected];
      [staged, unstaged] = await Promise.all([
        git(root, 'diff', '--cached', ...flags, '--', ...paths(entry.index)),
        git(root, 'diff', ...flags, '--', ...paths(entry.worktree)),
      ]);
    }
    return { status: 'ready', cwd, root, files, staged, unstaged,
      summary: { project: path.basename(root), branch: branchOutput?.trim() || 'Detached HEAD', changedFiles: files.length } };
  } catch {
    return { status: 'error', message: 'Could not read Git changes. Check the project path and Git installation.' };
  }
}

module.exports = { inspectGit, parseStatus };
