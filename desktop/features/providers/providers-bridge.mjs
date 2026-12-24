import fs from 'node:fs';
import readline from 'node:readline';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { ModelRegistry } from '@oh-my-pi/pi-coding-agent/config/model-registry';
import { discoverSessionAuthStorage as discoverAuthStorage } from '@oh-my-pi/pi-coding-agent/session/auth-broker-config';
import { loadSessionExtensions } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/session-discovery';
import { EventBus } from '@oh-my-pi/pi-coding-agent/utils/event-bus';
import { getOAuthProviders, isLoginListed, getOAuthCredentialProvider } from '@oh-my-pi/pi-ai/oauth';
import { LoginCancelledError } from '@oh-my-pi/pi-ai/error';
import { authPolicyFor, providerLoginWarning, providerLoginNotice, providerConnectedName, providerManageUrl } from '@oh-my-pi/pi-catalog/compat/auth';
import { toLogoutAccounts, logoutCredential } from '@oh-my-pi/pi-coding-agent/slash-commands/helpers/logout';

const MAX_FRAME = 1_048_576;
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_PROVIDERS = 300;
const MAX_ACCOUNTS = 16;
const MAX_LOGIN_ID = 128;
const MAX_ANSWER_BYTES = 16_384;
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const ANSWER_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

const clean = (value, limit) => {
  if (typeof value !== 'string') return null;
  const text = value.replace(ANSI, '').replace(CONTROL, '').trim();
  if (!text) return null;
  return text.slice(0, limit);
};
const cleanPromptText = (value, limit) => {
  if (typeof value !== 'string') return null;
  return value.replace(ANSI, '').replace(CONTROL, '').slice(0, limit);
};
const cleanUrl = (value, limit = 2048) => {
  if (typeof value !== 'string' || !value || value.length > limit || value !== value.trim() || /\p{C}/u.test(value)) return null;
  return value;
};
const cleanIdentity = identity => {
  if (!identity || typeof identity !== 'object') return null;
  const shaped = { type: identity.type === 'api_key' ? 'api_key' : 'oauth' };
  for (const key of ['email', 'accountId', 'orgId', 'orgName']) {
    const value = clean(identity[key], key === 'email' ? 320 : 200);
    if (value) shaped[key] = value;
  }
  if (identity.accessOff === true) shaped.accessOff = true;
  return shaped;
};

export default function providersBridge() {
  let initPromise;
  let activeLogin = null;
  let promptSeq = 0;
  let writes = Promise.resolve();

  const writeFrame = frame => {
    writes = writes.then(() => {
      const buffer = Buffer.from(JSON.stringify(frame) + '\n');
      for (let offset = 0; offset < buffer.length;) {
        const written = fs.writeSync(4, buffer, offset, buffer.length - offset);
        if (!written) break;
        offset += written;
      }
    }).catch(() => {});
    return writes;
  };
  const emit = event => writeFrame(event);
  const reply = (id, result) => writeFrame({ id, result });

  const init = () => {
    if (!initPromise) {
      initPromise = (async () => {
        const settings = await Settings.init({ cwd: process.cwd() });
        const authStorage = await discoverAuthStorage(undefined, { settings });
        const modelRegistry = new ModelRegistry(authStorage);
        // Mirrors the SDK's loadCliExtensionProviders using resolvable module paths.
        const eventBus = new EventBus();
        const extensions = await loadSessionExtensions({}, process.cwd(), settings, eventBus);
        const activeSources = extensions.extensions.map(extension => extension.path);
        modelRegistry.syncExtensionSources(activeSources);
        modelRegistry.clearSourceRegistrations(new Set(activeSources));
        for (const { name, config, sourceId } of extensions.runtime.pendingProviderRegistrations) {
          modelRegistry.registerProvider(name, config, sourceId);
        }
        extensions.runtime.pendingProviderRegistrations = [];
        await modelRegistry.refreshRuntimeProviders();
        return { settings, authStorage, modelRegistry };
      })();
      initPromise.catch(() => { initPromise = undefined; });
    }
    return initPromise;
  };

  const listProviders = async () => {
    let ctx;
    try { ctx = await init(); }
    catch { return { status: 'unavailable', message: 'OMP providers could not be loaded.' }; }
    const { authStorage } = ctx;
    await authStorage.credentials.reload();
    const providers = [];
    for (const provider of getOAuthProviders()) {
      if (providers.length >= MAX_PROVIDERS) break;
      if (!isLoginListed(provider, authStorage.credentials)) continue;
      const policy = authPolicyFor(provider.id);
      const credentialProvider = getOAuthCredentialProvider(provider.id);
      const storedAs = provider.storeCredentialsAs ?? credentialProvider;
      const source = authStorage.keys.source(storedAs);
      const origin = source ? { kind: String(source.kind), ...(typeof source.envVar === 'string' ? { envVar: clean(source.envVar, 128) } : {}) } : null;
      let rows = [];
      try { rows = authStorage.credentials.list(credentialProvider) || []; } catch { rows = []; }
      const shaped = toLogoutAccounts(credentialProvider, rows, {
        loginProvider: provider.id,
        activeApiKey: source?.kind === 'api_key',
      });
      const accounts = [];
      for (const account of shaped) {
        if (accounts.length >= MAX_ACCOUNTS) break;
        if (!account || !Number.isSafeInteger(account.credentialId) || account.credentialId <= 0) continue;
        const entry = {
          credentialId: account.credentialId,
          label: clean(account.label, 200) || 'Account',
          detail: clean(account.detail, 400) || '',
          type: account.type === 'api_key' ? 'api_key' : 'oauth',
          active: account.active === true,
        };
        if (account.connection) {
          const disconnectLabel = clean(account.connection.disconnectLabel, 100);
          if (disconnectLabel) {
            entry.connection = { disconnectLabel };
            const url = cleanUrl(account.connection.manage?.url);
            if (url) entry.connection.manage = { label: clean(account.connection.manage.label, 100) || 'Manage access', url };
          }
        }
        accounts.push(entry);
      }
      const login = policy?.login;
      const kind = policy?.login?.kind ?? 'custom';
      const loginGroup = provider.loginGroup && typeof provider.loginGroup === 'object'
        ? { title: clean(provider.loginGroup.title, 120) || '', label: clean(provider.loginGroup.label, 200) || '',
          order: Number.isFinite(provider.loginGroup.order) ? provider.loginGroup.order : 0 }
        : null;
      const manageUrl = cleanUrl(providerManageUrl(provider.id) ?? policy?.manageUrl);
      const manage = manageUrl ? { label: clean(policy?.manageLabel, 100) || 'Manage access', url: manageUrl } : null;
      providers.push({
        id: provider.id,
        name: clean(provider.name, 200) || provider.id,
        available: provider.available !== false,
        stored: authStorage.credentials.has(storedAs) === true || accounts.length > 0,
        origin,
        storeCredentialsAs: provider.storeCredentialsAs ?? null,
        loginKind: ['oauth-code', 'device-code', 'api-key', 'custom'].includes(kind) ? kind : 'custom',
        loginGroup,
        connectedName: clean(providerConnectedName(provider.id), 200),
        warning: clean(providerLoginWarning(provider.id), 1000),
        notice: clean(providerLoginNotice(provider.id), 1000),
        manage,
        keyPageUrl: login?.kind === 'api-key' ? cleanUrl(login.authUrl) : null,
        instructions: login?.kind === 'api-key' ? clean(login.instructions, 4000) : null,
        accounts,
      });
    }
    return { status: 'ok', providers };
  };

  const startLogin = async ({ loginId, providerId }) => {
    if (typeof loginId !== 'string' || !loginId || loginId.length > MAX_LOGIN_ID || typeof providerId !== 'string' || !PROVIDER_ID.test(providerId))
      return { status: 'invalid' };
    if (activeLogin) return { status: 'busy' };
    const state = { loginId, providerId, controller: new AbortController(), prompt: null, promptSeq: 0 };
    activeLogin = state;
    let ctx;
    try {
      try { ctx = await init(); }
      catch { return { status: 'unavailable', message: 'OMP providers could not be loaded.' }; }
      const provider = getOAuthProviders().find(item => item.id === providerId);
      if (!provider) return { status: 'unknown' };
      if (state.controller.signal.aborted) return { status: 'cancelled' };
      const { authStorage, modelRegistry } = ctx;
      await authStorage.credentials.reload();
      const { signal } = state.controller;
      const controller = {
        signal,
        onAuth: info => {
          if (state.controller.signal.aborted) return;
          const event = { event: 'login', loginId, type: 'auth' };
          const url = cleanUrl(info?.url, 4096);
          const launchUrl = cleanUrl(info?.launchUrl, 4096);
          const instructions = cleanPromptText(info?.instructions, 4000);
          if (url) event.url = url;
          if (launchUrl) event.launchUrl = launchUrl;
          if (instructions) event.instructions = instructions;
          void emit(event);
        },
        onProgress: message => {
          if (state.controller.signal.aborted) return;
          const text = cleanPromptText(message, 500);
          if (text) void emit({ event: 'login', loginId, type: 'progress', message: text });
        },
        onPrompt: prompt => new Promise((resolve, reject) => {
          if (state.controller.signal.aborted) { reject(new LoginCancelledError()); return; }
          const promptId = 'p' + (++promptSeq);
          let settled = false;
          const clear = () => {
            signal.removeEventListener('abort', onAbort);
            if (state.prompt && state.prompt.promptId === promptId) state.prompt = null;
          };
          const onAbort = () => {
            if (settled) return;
            settled = true;
            clear();
            reject(new LoginCancelledError());
          };
          signal.addEventListener('abort', onAbort, { once: true });
          state.prompt = {
            promptId,
            resolve: value => {
              if (settled) return;
              settled = true;
              clear();
              resolve(value);
            },
            reject: error => {
              if (settled) return;
              settled = true;
              clear();
              reject(error);
            },
          };
          const event = {
            event: 'login', loginId, type: 'prompt', promptId,
            message: cleanPromptText(prompt?.message, 4000) || '',
            secret: prompt?.secret === true,
            allowEmpty: prompt?.allowEmpty === true,
            riskAcknowledgement: prompt?.riskAcknowledgement === true,
          };
          const placeholder = cleanPromptText(prompt?.placeholder, 200);
          if (placeholder) event.placeholder = placeholder;
          void emit(event);
        }),
      };
      let identity;
      try {
        identity = await authStorage.oauth.login(providerId, controller);
      } catch (error) {
        if (state.controller.signal.aborted || error instanceof LoginCancelledError) return { status: 'cancelled' };
        const message = cleanTextError(error) || 'Sign-in failed.';
        return { status: 'error', message };
      }
      if (state.controller.signal.aborted) return { status: 'cancelled' };
      try {
        await modelRegistry.refreshProvider(getOAuthCredentialProvider(providerId), 'online');
      } catch { /* The credential is stored; a model refresh failure must not fail sign-in. */ }
      await authStorage.credentials.reload();
      return { status: 'ok', identity: cleanIdentity(identity) };
    } finally {
      if (activeLogin === state) activeLogin = null;
    }
  };

  const answerLogin = ({ loginId, promptId, value }) => {
    if (!activeLogin || activeLogin.loginId !== loginId || !activeLogin.prompt || activeLogin.prompt.promptId !== promptId)
      return { status: 'stale' };
    if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_ANSWER_BYTES || ANSWER_CONTROL.test(value))
      return { status: 'invalid' };
    const prompt = activeLogin.prompt;
    prompt.resolve(value);
    return { status: 'ok' };
  };

  const cancelLogin = ({ loginId }) => {
    if (!activeLogin || activeLogin.loginId !== loginId) return { status: 'stale' };
    const state = activeLogin;
    state.controller.abort();
    try { state.prompt?.reject(new LoginCancelledError()); } catch { /* ignore */ }
    return { status: 'ok' };
  };

  const logout = async ({ providerId, credentialId, action }) => {
    if (typeof providerId !== 'string' || !PROVIDER_ID.test(providerId) || !Number.isSafeInteger(credentialId) || credentialId <= 0 ||
        (action !== 'disconnect' && action !== 'sign-out-local')) return { status: 'invalid' };
    if (activeLogin) return { status: 'busy' };
    let ctx;
    try { ctx = await init(); }
    catch { return { status: 'unavailable', message: 'OMP providers could not be loaded.' }; }
    const { authStorage, modelRegistry } = ctx;
    await authStorage.credentials.reload();
    try {
      const session = { sessionId: 'desktop-providers', refreshScopedModels: async () => {}, modelRegistry };
      const result = await logoutCredential(session, providerId, credentialId, action);
      if (!result?.removed) return { status: 'missing' };
      const remainingSource = clean(result.remainingSource, 400);
      const signOutError = clean(result.signOutError, 1000);
      return { status: 'ok', ...(remainingSource ? { remainingSource } : {}), ...(signOutError ? { signOutError } : {}) };
    } catch {
      return { status: 'unavailable', message: 'OMP could not remove this credential.' };
    }
  };

  const cleanTextError = error => clean(error instanceof Error ? error.message : String(error ?? ''), 2000);

  const handle = async request => {
    if (typeof request?.id !== 'string' || !request.id || request.id.length > MAX_LOGIN_ID) return;
    const payload = request.payload && typeof request.payload === 'object' && !Array.isArray(request.payload) ? request.payload : {};
    let result;
    try {
      if (request.operation === 'list') result = await listProviders();
      else if (request.operation === 'login.start') result = await startLogin({ loginId: payload.loginId, providerId: payload.providerId });
      else if (request.operation === 'login.answer') result = answerLogin({ loginId: payload.loginId, promptId: payload.promptId, value: payload.value });
      else if (request.operation === 'login.cancel') result = cancelLogin({ loginId: payload.loginId });
      else if (request.operation === 'logout') result = await logout({ providerId: payload.providerId, credentialId: payload.credentialId, action: payload.action });
      else result = { status: 'unsupported' };
    } catch {
      result = { status: 'unavailable' };
    }
    reply(request.id, result);
  };

  const input = fs.createReadStream(null, { fd: 3, autoClose: false });
  input.on('error', () => {});
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  lines.on('line', line => {
    if (Buffer.byteLength(line) > MAX_FRAME) return;
    let request;
    try { request = JSON.parse(line); } catch { return; }
    void handle(request);
  });
}
