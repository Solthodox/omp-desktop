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
    const git = async (...args) => (await run('git', [...base, ...args], { ...options, cwd, env: gitEnv })).stdout;
    let root;
    try { root = (await git('rev-parse', '--show-toplevel')).trim(); }
    catch (error) {
      if (error.code === 128 && /not a git repository/i.test(error.stderr || '')) {
        return { status: 'not-repository', cwd };
      }
      throw error;
    }
    const files = parseStatus(await git('status', '--porcelain=v1', '-z', '--untracked-files=all'));
    const selected = selection.file;
    if (selected !== undefined && (typeof selected !== 'string' || !files.some(item => item.path === selected))) {
      return { status: 'error', message: 'This file is no longer in the Git changes. Refresh the list.' };
    }
    let staged = '';
    let unstaged = '';
    if (selected !== undefined) {
      const flags = ['--no-ext-diff', '--no-textconv', '--no-color', '--find-renames'];
      staged = await git('diff', '--cached', ...flags, '--', selected);
      unstaged = await git('diff', ...flags, '--', selected);
    }
    return { status: 'ready', cwd, root, files, staged, unstaged };
  } catch {
    return { status: 'error', message: 'Could not read Git changes. Check the project path and Git installation.' };
  }
}

module.exports = { inspectGit, parseStatus };
