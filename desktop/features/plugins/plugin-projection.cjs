'use strict';

const { createHash } = require('node:crypto');
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const NPM = /^(?:@[a-z0-9._-]{1,128}\/)?[a-z0-9][a-z0-9._-]{0,127}$/i;
const clean = (value, max = 300) => typeof value === 'string' ?
  value.replace(/[\p{C}]/gu, '').trim().slice(0, max) : '';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validName = value => typeof value === 'string' && NAME.test(value);
const validId = value => typeof value === 'string' && value.split('@').length === 2 && value.split('@').every(validName);
const validSource = value => {
  if (typeof value !== 'string' || value.length > 1024 || value !== value.trim() || /[\p{C}]/u.test(value)) return false;
  if (/^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(value)) return !value.split('/').some(s=>s==='.'||s==='..');
  if (value.startsWith('/') && !value.startsWith('//')) return true;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash; }
  catch { return false; }
};
// Source descriptors are data, never renderer links, commands or raw metadata.
// Existing catalogs may use private Git sources; redact the entire URI if it
// could include credentials, query secrets or workspace-sensitive endpoints.
function sourceLabel(raw) {
  if (typeof raw === 'string') {
    if (/^\.\/[a-z0-9._/-]+$/i.test(raw) && !raw.split('/').slice(1).includes('..')) return clean(raw, 150);
    if (/^[a-z0-9._-]+(?:\/[a-z0-9._-]+)?$/i.test(raw)) return clean(raw,150);
    if (raw.startsWith('/')) return 'Local directory';
    try {
      const url = new URL(raw);
      if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash)
        return clean(url.hostname + url.pathname, 150);
    } catch {}
    return 'Configured source (details hidden)';
  }
  if (raw && typeof raw === 'object') {
    if (raw.source === 'github') return 'GitHub · ' + sourceLabel(raw.repo);
    if (raw.source === 'npm') return 'npm · ' + (NPM.test(raw.package || '') ? clean(raw.package,150) : 'Package');
    if (raw.source === 'url' || raw.source === 'git-subdir') return 'Git · ' + sourceLabel(raw.url);
  }
  return 'Catalog entry';
}
// Native catalogs expose author/category/tags, not a standardized trusted image.
// Keep only bounded display fields; do not load external icon/homepage URLs.
function displayMetadata(plugin) {
  return {
    publisher:clean(typeof plugin?.author==='string'?plugin.author:plugin?.author?.name,100),
    license:clean(plugin?.license,80),
    category:clean(plugin?.category,80),
    tags:Array.isArray(plugin?.tags)?plugin.tags.slice(0,12).map(x=>clean(x,45)).filter(Boolean):[],
    homepage:plugin?.homepage?sourceLabel(plugin.homepage):''
  };
}
function projectInventory(npm, installed, catalogs) {
  if (![npm,installed,catalogs].every(Array.isArray)) throw new Error('Invalid native inventory');
  const installedRows = [];
  for (const row of npm.slice(0,2000)) {
    if (typeof row?.name !== 'string' || !NPM.test(row.name)) continue;
    installedRows.push({ id:row.name, name:row.name, version:clean(row.version,80), scope:'user', kind:'package',
      enabled:row.enabled === true ? true : row.enabled === false ? false : null,
      description:clean(row.manifest?.description,1500), ...displayMetadata(row.manifest), source:'OMP package / local link',
      features:Array.isArray(row.enabledFeatures) ? row.enabledFeatures.filter(validName).slice(0,30) : [] });
  }
  for (const row of installed.slice(0,2000)) {
    if (!validId(row?.id) || !['user','project'].includes(row.scope) || !Array.isArray(row.entries)) continue;
    for (const entry of row.entries.slice(0,10)) {
      installedRows.push({ id:row.id, name:row.id.split('@')[0], version:clean(entry?.version,80), scope:row.scope,
        kind:'marketplace', enabled:entry?.enabled !== false, shadowed:row.shadowedBy === 'project', source:row.id.split('@')[1] });
    }
  }
  const marketplaces = [];
  for (const { entry, plugins, error } of catalogs.slice(0,100)) {
    if (!validName(entry?.name)) continue;
    const items = [];
    for (const plugin of (Array.isArray(plugins) ? plugins.slice(0,500) : [])) {
      if (!validName(plugin?.name)) continue;
      items.push({ id:plugin.name+'@'+entry.name, name:plugin.name, catalog:entry.name,
        version:clean(plugin.version,80), description:clean(plugin.description,1500), ...displayMetadata(plugin),
        source:sourceLabel(plugin.source), fingerprint:hash([entry.name,entry.sourceType,entry.sourceUri,plugin]),
        pinned: Boolean(plugin.source && typeof plugin.source === 'object' &&
           typeof plugin.source.sha === 'string' && /^[a-f0-9]{40,64}$/i.test(plugin.source.sha)) });
    }
    marketplaces.push({ name:entry.name, source:sourceLabel(entry.sourceUri), unavailable:error === true,
      truncated:Array.isArray(plugins)&&plugins.length>500, plugins:items });
  }
  return { status:'ready', installed:installedRows, marketplaces, truncated:npm.length>2000||installed.length>2000||catalogs.length>100 };
}
module.exports = { validName, validId, validSource, projectInventory, sourceLabel, hash };
