'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const runFile = promisify(execFile);

const VALID_SCOPES = new Set(['all', 'files', 'git', 'chat', 'mcp', 'models']);
const NAMESPACE_TO_SCOPE = Object.freeze({
  git: 'git',
  chat: 'chat',
  mcp: 'mcp',
  m: 'models',
});
const SHORTCUT_DEFS = Object.freeze([
  { scope: 'git', token: '@git:', label: 'Git refs & diffs', detail: 'Branches, commits, tags, uncommitted diff', badge: 'GIT' },
  { scope: 'chat', token: '@chat:', label: 'Saved chats', detail: 'Reference a previous conversation', badge: 'CHAT' },
  { scope: 'mcp', token: '@mcp:', label: 'MCP servers', detail: 'Connected MCP tools & resources', badge: 'MCP' },
  { scope: 'models', token: '@m:', label: 'Models', detail: 'Delegate with ^provider/model', badge: 'MODEL' },
]);

function parseMentionQuery(rawQuery = '', explicitScope = 'all') {
  const raw = typeof rawQuery === 'string' ? rawQuery.slice(0, 120) : '';
  const baseScope = VALID_SCOPES.has(explicitScope) ? explicitScope : 'all';
  const colon = raw.indexOf(':');
  if (colon > 0) {
    const ns = raw.slice(0, colon).toLowerCase();
    if (Object.hasOwn(NAMESPACE_TO_SCOPE, ns)) {
      return {
        scope: NAMESPACE_TO_SCOPE[ns],
        query: raw.slice(colon + 1),
        namespace: ns,
      };
    }
  }
  return { scope: baseScope, query: raw, namespace: null };
}

function scoreMatch(needle, primary, secondary = '') {
  if (!needle) return 3;
  const p = String(primary || '').toLowerCase();
  const s = String(secondary || '').toLowerCase();
  if (p.startsWith(needle)) return 3;
  if (p.includes(needle)) return 2;
  if (s.includes(needle)) return 1;
  return 0;
}

function formatFileInsert(relative) {
  const quote = relative.includes('"') ? "'" : '"';
  return `@${quote}./${relative}${quote}`;
}

function parseGitStatusCounts(porcelain) {
  let staged = 0;
  let unstaged = 0;
  if (typeof porcelain !== 'string') return { staged, unstaged };
  for (const line of porcelain.split(/\r?\n/)) {
    if (line.length < 3 || line.startsWith('??') || line.startsWith('!!')) continue;
    if (line[0] && line[0] !== ' ') staged++;
    if (line[1] && line[1] !== ' ') unstaged++;
  }
  return { staged, unstaged };
}

async function listGitMentions(cwd, query = '', { run = runFile } = {}) {
  if (typeof cwd !== 'string' || !cwd) return [];
  const opts = { cwd, shell: false, timeout: 1500, maxBuffer: 256 * 1024, windowsHide: true };
  const safeGit = async args => {
    try {
      const { stdout } = await run('git', args, opts);
      return stdout || '';
    } catch {
      return null;
    }
  };
  const [porcelain, branchesOut, logOut, tagsOut] = await Promise.all([
    safeGit(['status', '--porcelain']),
    safeGit(['branch', '--format=%(HEAD)\t%(refname:short)']),
    safeGit(['log', '-n', '12', '--format=%h\t%s']),
    safeGit(['tag', '--sort=-creatordate']),
  ]);
  if (porcelain === null && branchesOut === null && logOut === null) return [];

  const items = [];
  const { staged, unstaged } = parseGitStatusCounts(porcelain || '');
  if (staged + unstaged > 0) {
    items.push({
      id: 'git:diff:uncommitted',
      category: 'git',
      label: 'Uncommitted changes',
      detail: `${staged + unstaged} modified file${staged + unstaged === 1 ? '' : 's'}`,
      badge: 'DIFF',
      insertText: 'git://diff',
    });
  }
  if (staged > 0) {
    items.push({
      id: 'git:diff:staged',
      category: 'git',
      label: 'Staged changes',
      detail: `${staged} staged file${staged === 1 ? '' : 's'}`,
      badge: 'DIFF',
      insertText: 'git://diff/staged',
    });
  }
  if (branchesOut) {
    for (const line of branchesOut.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [head, name] = line.split('\t');
      if (!name) continue;
      items.push({
        id: `git:branch:${name}`,
        category: 'git',
        label: name,
        detail: head === '*' ? 'current branch' : 'branch',
        badge: 'BRANCH',
        insertText: `git://branch/${name}`,
      });
    }
  }
  if (logOut) {
    for (const line of logOut.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const tab = line.indexOf('\t');
      if (tab <= 0) continue;
      const sha = line.slice(0, tab).trim();
      const subject = line.slice(tab + 1).trim();
      if (!sha) continue;
      items.push({
        id: `git:commit:${sha}`,
        category: 'git',
        label: subject || sha,
        detail: sha,
        badge: 'COMMIT',
        insertText: `git://commit/${sha}`,
      });
    }
  }
  if (tagsOut) {
    for (const tag of tagsOut.split(/\r?\n/).filter(Boolean).slice(0, 10)) {
      items.push({
        id: `git:tag:${tag}`,
        category: 'git',
        label: tag,
        detail: 'tag',
        badge: 'TAG',
        insertText: `git://tag/${tag}`,
      });
    }
  }
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return items.slice(0, 20);
  return items
    .map(item => ({ item, score: scoreMatch(needle, item.label, `${item.detail} ${item.insertText}`) }))
    .filter(row => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 20)
    .map(row => row.item);
}

function buildMentionPalette({
  query = '',
  scope = 'all',
  files = [],
  git = [],
  chats = [],
  mcp = [],
  models = [],
} = {}) {
  const parsed = parseMentionQuery(query, scope);
  const needle = parsed.query.trim().toLowerCase();

  const fileItems = (Array.isArray(files) ? files : []).map(entry => {
    const relative = typeof entry === 'string' ? entry : entry?.relative || '';
    if (!relative) return null;
    const slash = relative.lastIndexOf('/');
    const base = slash >= 0 ? relative.slice(slash + 1) : relative;
    const dir = slash >= 0 ? relative.slice(0, slash) : '';
    return {
      id: `file:${relative}`,
      category: 'files',
      label: relative,
      detail: dir || '',
      shortLabel: base,
      badge: 'FILE',
      insertText: formatFileInsert(relative),
    };
  }).filter(Boolean);

  const chatItems = (Array.isArray(chats) ? chats : []).map(row => {
    if (!row?.id || row.unavailableReason) return null;
    const title = String(row.title || 'Untitled chat').replace(/\s+/g, ' ').trim();
    return {
      id: `chat:${row.id}`,
      category: 'chat',
      label: title,
      detail: row.cwd ? row.cwd.split(/[\\/]/).filter(Boolean).pop() || row.id.slice(0, 8) : row.id.slice(0, 8),
      badge: 'CHAT',
      insertText: `session://${row.id}`,
    };
  }).filter(Boolean);

  const mcpItems = (Array.isArray(mcp) ? mcp : []).map(server => {
    const name = typeof server === 'string' ? server : server?.name || '';
    if (!name) return null;
    const state = server?.status || (server?.connected ? 'connected' : 'configured');
    const toolCount = Number.isFinite(server?.toolCount) ? `${server.toolCount} tools` : '';
    const detail = [state, toolCount].filter(Boolean).join(' · ');
    return {
      id: `mcp:${name}`,
      category: 'mcp',
      label: name,
      detail,
      badge: 'MCP',
      insertText: `mcp://${name}`,
    };
  }).filter(Boolean);

  const modelItems = (Array.isArray(models) ? models : []).map(model => {
    if (!model?.provider || !model?.id) return null;
    const selector = `${model.provider}/${model.id}`;
    return {
      id: `model:${selector}`,
      category: 'models',
      label: model.name && model.name !== model.id ? model.name : model.id,
      detail: model.provider,
      badge: 'MODEL',
      insertText: `^${selector}`,
    };
  }).filter(Boolean);

  const gitItems = Array.isArray(git) ? git : [];

  const filterList = (list, limit) => {
    if (!needle) return list.slice(0, limit);
    return list
      .map(item => ({ item, score: scoreMatch(needle, item.label, `${item.detail || ''} ${item.insertText || ''}`) }))
      .filter(row => row.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(row => row.item);
  };

  const counts = {
    files: fileItems.length,
    git: gitItems.length,
    chat: chatItems.length,
    mcp: mcpItems.length,
    models: modelItems.length,
  };

  if (parsed.scope !== 'all') {
    const map = { files: fileItems, git: gitItems, chat: chatItems, mcp: mcpItems, models: modelItems };
    return {
      scope: parsed.scope,
      query: parsed.query,
      counts,
      items: filterList(map[parsed.scope] || [], 24),
    };
  }

  const items = [];
  if (!needle) {
    // Show files first, then namespace jump shortcuts for non-empty categories.
    items.push(...fileItems.slice(0, 8));
    for (const def of SHORTCUT_DEFS) {
      if (counts[def.scope] > 0) {
        items.push({
          id: `shortcut:${def.scope}`,
          category: def.scope,
          label: `${def.token}  ${def.label}`,
          detail: `${counts[def.scope]} available`,
          badge: def.badge,
          insertText: def.token,
          isShortcut: true,
        });
      }
    }
    return { scope: 'all', query: parsed.query, counts, items };
  }

  // When typing a query under `all`, surface matching namespace shortcuts + ranked items across scopes.
  for (const def of SHORTCUT_DEFS) {
    const ns = def.token.slice(1, -1);
    if (counts[def.scope] > 0 && (ns.startsWith(needle) || def.label.toLowerCase().startsWith(needle))) {
      items.push({
        id: `shortcut:${def.scope}`,
        category: def.scope,
        label: `${def.token}  ${def.label}`,
        detail: `${counts[def.scope]} available`,
        badge: def.badge,
        insertText: def.token,
        isShortcut: true,
      });
    }
  }
  items.push(
    ...filterList(fileItems, 10),
    ...filterList(gitItems, 4),
    ...filterList(chatItems, 4),
    ...filterList(mcpItems, 4),
    ...filterList(modelItems, 4),
  );
  return { scope: 'all', query: parsed.query, counts, items: items.slice(0, 24) };
}

module.exports = {
  VALID_SCOPES,
  parseMentionQuery,
  parseGitStatusCounts,
  listGitMentions,
  buildMentionPalette,
};
