'use strict';

const crypto = require('node:crypto');
const { isUtf8 } = require('node:buffer');

const mappingVersion = 1;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const keyOf = (...parts) => hash(JSON.stringify(parts));
// Restrict agreement to checks with a matching *claim*, not just a similar family.
const classes = new Map([
  ['slither:unused-state', 'unused-state-variable'],
  ['aderyn:unused-state-variable', 'unused-state-variable'],
]);
function cleanRel(p) {
  return typeof p === 'string' && p.length < 1024 && !/[:\\\x00-\x1f]/.test(p)
    && !p.split('/').some(s => !s || s === '.' || s === '..');
}
function observation(item, manifest, sourceRevision) {
  if (!cleanRel(item.file)) return null;
  const unit = manifest.get(item.file);
  if (!unit) return null;
  const b = unit.bytes;
  const { start, length, line } = item;
  if (![start,length,line].every(Number.isSafeInteger) || start < 0 || length < 1 || start + length > b.length) return null;
  const before = b.subarray(0,start), span = b.subarray(start,start+length);
  if (!isUtf8(before) || !isUtf8(span) || line !== before.toString('utf8').split('\n').length) return null;
  if (item.chars != null && item.chars !== [...before.toString('utf8')].length + ':' + [...span.toString('utf8')].length) return null;
  const nativeRule = item.rule;
  const label = item.engine+':'+nativeRule;
  const claim = classes.get(label) || null;
  const discriminator = item.discriminator || nativeRule;
  const id = keyOf(mappingVersion,item.engine,nativeRule,sourceRevision,item.file,unit.sha256,start,length,discriminator);
  return { id, engine:item.engine, nativeRule, nativeSeverity:item.severity, nativeConfidence:item.confidence ?? null,
    file:item.file,fileDigest:unit.sha256,start,length,line,sourceRevision,discriminator,mappingVersion,
    vulnClass:claim || label,claim,title:item.title.slice(0,240) };
}
function sameClaim(a,b) {
  return a.engine !== b.engine && a.claim != null && a.claim === b.claim &&
    a.sourceRevision === b.sourceRevision && a.scopeRevision === b.scopeRevision &&
    a.file === b.file && a.fileDigest === b.fileDigest && a.start === b.start && a.length === b.length;
}
module.exports = { hash,keyOf,cleanRel,observation,sameClaim,mappingVersion };
