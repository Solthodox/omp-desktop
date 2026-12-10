'use strict';

const MAX_URL_LENGTH = 8192;

function isAllowedProtocol(protocol) {
  return protocol === 'http:' || protocol === 'https:';
}

function normalizeBrowserUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || /[\r\n\0]/.test(trimmed)) return null;
  let candidate = trimmed;
  const isLocalHostPort = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$|\?|#)/i.test(candidate);
  if (isLocalHostPort) {
    candidate = `http://${candidate}`;
  } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    if (/\s/.test(candidate)) return null;
    candidate = `https://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (!isAllowedProtocol(parsed.protocol) || !parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

module.exports = { normalizeBrowserUrl, isAllowedProtocol, MAX_URL_LENGTH };
