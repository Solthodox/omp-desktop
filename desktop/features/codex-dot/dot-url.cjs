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
  const chromeMatch = rawUa.match(/Chrome\/([0-9]+(?:\.[0-9]+)*)/i);
  const safariMatch = rawUa.match(/Safari\/([0-9]+(?:\.[0-9]+)*)/i);
  const geckoIdx = rawUa.indexOf('(KHTML, like Gecko)');
  if (chromeMatch && geckoIdx >= 0) {
    const prefix = rawUa.slice(0, geckoIdx + '(KHTML, like Gecko)'.length).trim();
    const safari = safariMatch ? ` Safari/${safariMatch[1]}` : ' Safari/537.36';
    return `${prefix} Chrome/${chromeMatch[1]}${safari}`;
  }
  return rawUa
    .replace(/\s+Electron\/[^\s]+/gi, '')
    .replace(/\s+(?:omp-desktop|OMPDesktop|OMP\s+Desktop)\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function chromeMajorVersion(rawUa) {
  const match = String(rawUa || '').match(/Chrome\/([0-9]+)/i);
  return match ? match[1] : '136';
}

function platformClientHint(platform = process.platform) {
  if (platform === 'darwin') return '"macOS"';
  if (platform === 'win32') return '"Windows"';
  return '"Linux"';
}

function isGoogleAuthUrl(rawUrl) {
  const parsed = parseSafeUrl(rawUrl);
  if (!parsed || parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'accounts.google.com' ||
    host.endsWith('.accounts.google.com') ||
    host === 'accounts.youtube.com';
}

function sanitizeDotRequestHeaders(url, headers, { userAgent, chromeMajor, platform = process.platform } = {}) {
  const next = { ...(headers || {}) };
  if (userAgent) {
    for (const key of Object.keys(next)) {
      if (key.toLowerCase() === 'user-agent') delete next[key];
    }
    next['User-Agent'] = userAgent;
  }
  if (isGoogleAuthUrl(url)) {
    for (const key of Object.keys(next)) {
      if (key.toLowerCase().startsWith('sec-ch-ua')) delete next[key];
    }
    const major = chromeMajor || chromeMajorVersion(userAgent);
    next['Sec-CH-UA'] = `"Google Chrome";v="${major}", "Chromium";v="${major}", "Not_A Brand";v="24"`;
    next['Sec-CH-UA-Mobile'] = '?0';
    next['Sec-CH-UA-Platform'] = platformClientHint(platform);
  }
  return next;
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
  chromeMajorVersion,
  isGoogleAuthUrl,
  sanitizeDotRequestHeaders,
};
