'use strict';

const ANSI_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const CONTROL_AND_BIDI = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
const CREDENTIAL_KV = /\b((?:authorization|password|passwd|secret|cookie|credential|api[-_]?key|private[-_]?key|access[-_]?key|token)[\w-]{0,40}["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const AUTH_SCHEME = /\b((?:bearer|basic)\s+)[\w+/=.-]+/gi;
const URL_CREDENTIALS = /(:\/\/)[^/\s@]+@/g;

function sanitizeTurnError(raw, limit = 600) {
  if (typeof raw !== 'string') return '';
  let text = raw
    .replace(ANSI_ESCAPE, '')
    .replace(CONTROL_AND_BIDI, '')
    .replace(AUTH_SCHEME, '$1[redacted]')
    .replace(CREDENTIAL_KV, '$1[redacted]')
    .replace(URL_CREDENTIALS, '$1[redacted]@')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return '';
  if (text.length > limit) text = `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
  return text;
}

module.exports = { sanitizeTurnError };
