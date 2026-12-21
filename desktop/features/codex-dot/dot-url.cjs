'use strict';

const PRODUCTION_DOT_URL = 'https://chatgpt.com/dots';
const MAX_URL_LENGTH = 8192;

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

function parseSafeUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH || /[\r\n\0]/.test(raw)) {
    return null;
  }
  try {
    return new URL(raw.trim());
  } catch {
    return null;
  }
}

// Allow overriding the Dot home URL only for loopback endpoints used by synthetic
// tests or local verification. Never redirect a real user session to an arbitrary remote host.
function resolveDotHomeUrl(env = process.env) {
  const override = typeof env?.OMP_DESKTOP_CODEX_DOT_URL === 'string'
    ? env.OMP_DESKTOP_CODEX_DOT_URL.trim()
    : '';
  if (!override) return PRODUCTION_DOT_URL;
  const parsed = parseSafeUrl(override);
  if (!parsed || parsed.username || parsed.password || parsed.hash) return PRODUCTION_DOT_URL;
  if (!['http:', 'https:'].includes(parsed.protocol)) return PRODUCTION_DOT_URL;
  if (parsed.href === PRODUCTION_DOT_URL) return PRODUCTION_DOT_URL;
  if (!isLoopbackHost(parsed.hostname)) return PRODUCTION_DOT_URL;
  return parsed.toString();
}

function dotTestOrigin(env = process.env) {
  const resolved = resolveDotHomeUrl(env);
  if (resolved === PRODUCTION_DOT_URL) return null;
  try {
    const parsed = new URL(resolved);
    return isLoopbackHost(parsed.hostname) ? parsed.origin : null;
  } catch {
    return null;
  }
}

function isTrustedDotOrigin(rawOriginOrUrl, env = process.env) {
  const parsed = parseSafeUrl(rawOriginOrUrl);
  if (!parsed) return false;
  const testOrigin = dotTestOrigin(env);
  if (testOrigin && parsed.origin === testOrigin) return true;
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'chatgpt.com' ||
    host.endsWith('.chatgpt.com') ||
    host === 'openai.com' ||
    host.endsWith('.openai.com');
}

function isAllowedNavigationUrl(rawUrl, env = process.env) {
  const parsed = parseSafeUrl(rawUrl);
  if (!parsed) return false;
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol === 'http:') {
    const testOrigin = dotTestOrigin(env);
    return Boolean(testOrigin && parsed.origin === testOrigin);
  }
  return false;
}

function isAllowedPopupUrl(rawUrl, env = process.env) {
  if (typeof rawUrl !== 'string' || rawUrl.length > MAX_URL_LENGTH || /[\r\n\0]/.test(rawUrl)) {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.toLowerCase() === 'about:blank') return true;
  return isAllowedNavigationUrl(trimmed, env);
}

function isSafeExternalUrl(rawUrl) {
  const parsed = parseSafeUrl(rawUrl);
  if (!parsed) return false;
  return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
}

function chromeCompatibleUserAgent(rawUa) {
  if (typeof rawUa !== 'string' || !rawUa.trim()) return '';
  return rawUa
    .replace(/\s+Electron\/[^\s]+/gi, '')
    .replace(/\s+omp-desktop\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

module.exports = {
  PRODUCTION_DOT_URL,
  MAX_URL_LENGTH,
  isLoopbackHost,
  resolveDotHomeUrl,
  dotTestOrigin,
  isTrustedDotOrigin,
  isAllowedNavigationUrl,
  isAllowedPopupUrl,
  isSafeExternalUrl,
  chromeCompatibleUserAgent,
};
