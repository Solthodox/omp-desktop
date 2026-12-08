'use strict';

const manifest = require('./settings-manifest.json');
const PINNED_VERSION = '19.4.7';

function idsFrom(value, label) {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  return value.map(item => typeof item === 'string' ? item : item?.id).filter(id => typeof id === 'string');
}

function checkSettingsCoverage({ version, orderedSettings, registry } = {}) {
  if (version !== PINNED_VERSION) return { ok: false, reason: 'unsupported-version', expected: PINNED_VERSION, actual: version };
  if (!Array.isArray(manifest) || manifest.length === 0) return { ok: false, reason: 'missing-manifest' };
  const manifestIds = manifest.map(row => row?.id);
  if (manifestIds.some(id => typeof id !== 'string') || new Set(manifestIds).size !== manifestIds.length) return { ok: false, reason: 'invalid-manifest-ids' };
  for (const row of manifest) {
    if (!row.consumer || !row.consumerModule || !String(row.sourceAnchor).startsWith('packages/coding-agent/src/') || !/:[0-9]+$/.test(row.sourceAnchor) ||
        row.sourceRevision !== 'b9b6b55799bc495990d761c4c5f9cd8043e12f9d' || !row.control || !row.applicability) return { ok: false, reason: 'unclassified-setting', id: row.id };
    if (!['settings', 'models', 'terminal-only'].includes(row.surface)) return { ok: false, reason: 'invalid-surface', id: row.id };
    if (row.surface === 'terminal-only' && !row.omissionReason) return { ok: false, reason: 'unjustified-omission', id: row.id };
  }
  const orderedIds = idsFrom(orderedSettings, 'orderedSettings');
  const registryIds = idsFrom(registry, 'registry');
  if (orderedIds.length !== manifestIds.length || orderedIds.some((id, index) => id !== manifestIds[index])) return { ok: false, reason: 'ordered-inventory-mismatch', expected: manifestIds.length, actual: orderedIds.length };
  const manifestSet = new Set(manifestIds);
  if (registryIds.length !== manifestIds.length || registryIds.some(id => !manifestSet.has(id)) || new Set(registryIds).size !== registryIds.length) return { ok: false, reason: 'registry-inventory-mismatch', expected: manifestIds.length, actual: registryIds.length };
  return { ok: true, version: PINNED_VERSION, count: manifestIds.length };
}

function visibleSettingIds(section = 'all') {
  return manifest.filter(row => row.surface !== 'terminal-only' && (section === 'all' || row.surface === section)).map(row => row.id);
}

module.exports = { PINNED_VERSION, checkSettingsCoverage, visibleSettingIds, manifest };
