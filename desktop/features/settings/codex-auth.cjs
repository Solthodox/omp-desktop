'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const AUTH_MESSAGES = Object.freeze({
  missing: 'Codex Desktop is not signed in on this machine. Sign in with Codex Desktop or run `codex login`, then Recheck.',
  expired: 'Codex sign-in has expired. Open Codex Desktop or run `codex login` to refresh it, then Recheck.',
  unsupported: 'The Codex sign-in on this machine does not contain a ChatGPT account token this connector can use.',
  error: 'Could not read the Codex sign-in. Check Codex Desktop login and try again.',
});

const safeToken = value => typeof value === 'string' && value.length > 0 && value.length <= 20000 &&
  /^[A-Za-z0-9._~+/=-]+$/.test(value);
const safeAccount = value => typeof value === 'string' && value.length > 0 && value.length <= 200 &&
  /^[A-Za-z0-9._:-]+$/.test(value);

function decodeJwt(token) {
  if (!safeToken(token)) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const value = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function claimsFor(token) {
  const payload = decodeJwt(token);
  if (!payload) return null;
  const auth = payload['https://api.openai.com/auth'];
  return { payload, auth: auth && typeof auth === 'object' && !Array.isArray(auth) ? auth : {} };
}

function unavailable(reason) {
  return { available: false, reason, message: AUTH_MESSAGES[reason] || AUTH_MESSAGES.error };
}

async function readCodexAuth({ env = process.env, now = Date.now(), authPath } = {}) {
  let accessToken = typeof env.CODEX_ACCESS_TOKEN === 'string' && env.CODEX_ACCESS_TOKEN.trim()
    ? env.CODEX_ACCESS_TOKEN.trim()
    : '';
  let accountId = '';
  if (!accessToken) {
    const home = typeof env.HOME === 'string' && env.HOME ? env.HOME : os.homedir();
    const file = authPath || path.join(
      typeof env.CODEX_HOME === 'string' && env.CODEX_HOME ? env.CODEX_HOME : path.join(home, '.codex'),
      'auth.json',
    );
    let stat;
    try {
      stat = await fs.stat(file);
    } catch (error) {
      return unavailable(error?.code === 'ENOENT' ? 'missing' : 'error');
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > 1024 * 1024) return unavailable('error');
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
      return unavailable('error');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return unavailable('unsupported');
    const tokens = raw.tokens;
    if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) {
      return unavailable(raw.OPENAI_API_KEY ? 'unsupported' : 'missing');
    }
    if (typeof tokens.access_token !== 'string' || !tokens.access_token) return unavailable('unsupported');
    accessToken = tokens.access_token;
    if (typeof tokens.account_id === 'string') accountId = tokens.account_id;
  }
  if (!safeToken(accessToken)) return unavailable('unsupported');
  const decoded = claimsFor(accessToken);
  if (!decoded) return unavailable('unsupported');
  const { payload, auth } = decoded;
  if (!accountId && typeof auth.chatgpt_account_id === 'string') accountId = auth.chatgpt_account_id;
  if (!safeAccount(accountId)) return unavailable('unsupported');
  const exp = typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  if (exp !== null && exp <= now + 30_000) return unavailable('expired');
  const planType = typeof auth.chatgpt_plan_type === 'string' && auth.chatgpt_plan_type.length <= 64
    ? auth.chatgpt_plan_type
    : null;
  return {
    available: true,
    accessToken,
    accountId,
    planType,
    isFedramp: auth.chatgpt_account_is_fedramp === true,
    expiresAt: exp,
  };
}

module.exports = { readCodexAuth, decodeJwt, AUTH_MESSAGES, safeToken, safeAccount };
