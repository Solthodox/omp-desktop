'use strict';

window.createProvidersSettingsCard = function createProvidersSettingsCard({ api } = {}) {
  if (!api || typeof api.providersList !== 'function') {
    throw new TypeError('Providers settings requires the desktop providers API.');
  }

  const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
  const TEXT_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
  const METHOD_LABELS = {
    'oauth-code': 'Subscription',
    'device-code': 'Device sign-in',
    'api-key': 'API key',
    custom: 'Custom sign-in',
  };
  const INTRO = 'Sign in to the same providers as OMP’s /login. Subscription providers open your browser and finish with a callback; API-key providers let you paste a key. OMP stores credentials for the selected profile.';
  const FILTERS = [['all', 'All'], ['connected', 'Connected'], ['subscriptions', 'Subscriptions'], ['api-keys', 'API keys']];

  const safeText = (value, limit = 4000) => {
    if (typeof value !== 'string') return '';
    return value.replace(ANSI, '').replace(TEXT_CONTROL, '').trim().slice(0, limit);
  };
  const safeUrl = value => {
    if (typeof value !== 'string') return '';
    const text = safeText(value, 2048);
    try {
      const url = new URL(text);
      return ['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password ? text : '';
    } catch { return ''; }
  };
  const h = (tag, cls = '', text = null) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== null && text !== undefined) el.textContent = text;
    return el;
  };
  const icon = (id, cls = 'icon') => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', cls);
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#i-${id}`);
    svg.append(use);
    return svg;
  };
  const button = (label, cls = 'omp-providers-button', iconId = null) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = cls;
    if (iconId) btn.append(icon(iconId));
    btn.append(h('span', '', label));
    return btn;
  };
  const makeSpinner = () => {
    const sp = document.createElement('span');
    sp.className = 'omp-providers-spinner';
    sp.setAttribute('aria-hidden', 'true');
    return sp;
  };
  const statusRow = (text, cls = 'omp-providers-status') => {
    const row = h('p', cls);
    row.setAttribute('role', 'status');
    const sp = makeSpinner();
    const span = h('span', '', text);
    row.append(sp, span);
    row._spinner = sp;
    row._text = span;
    return row;
  };
  const pill = (text, kind = '') => {
    const el = h('span', `omp-providers-pill${kind ? ` omp-providers-pill-${kind}` : ''}`, text);
    return el;
  };
  const callout = (kind, text, role = null) => {
    const el = h('div', `omp-providers-callout omp-providers-callout-${kind}`);
    if (role) el.setAttribute('role', role);
    if (text) el.append(h('p', '', text));
    return el;
  };
  const copyText = text => {
    if (!text) return;
    try {
      const pending = window.ompDesktop?.copyChatText?.(text);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      return;
    } catch { /* fall through */ }
    try { void navigator.clipboard?.writeText(text); } catch { /* ignore */ }
  };
  // Display aliases only. OMP still owns provider discovery, credentials and login IDs.
  // Only values from this local table can become an asset filename.
  const marks = new Map();
  for (const family of [
    'openai openai-codex openai-codex-device',
    'anthropic anthropic-long-lived',
    'antigravity antigravity-cli google-antigravity',
    'deepseek',
    'google google-ai-ultra google-ai-plan google-gemini-cli google-ai-studio',
    'cursor',
    'google-vertex',
    'azure azure-openai azure-openai-responses',
    'openrouter',
    'xai xai-oauth',
    'github-copilot',
    'gitlab gitlab-duo gitlab-duo-agent',
    'mistral',
    'groq',
    'amazon-bedrock bedrock-mantle',
    'baseten',
    'cerebras',
    'cloudflare-ai-gateway cloudflare-workers-ai',
    'deepinfra',
    'fireworks-ai firepass fireworks',
    'huggingface',
    'inception',
    'kimi-for-coding kimi-code kimi-code-global moonshot moonshotai',
    'lmstudio lm-studio',
    'meta muse-code',
    'minimax minimax-cn minimax-code minimax-code-cn',
    'nvidia',
    'ollama-cloud ollama',
    'opencode opencode-zen opencode-go',
    'perplexity',
    'siliconflow siliconflow-cn',
    'synthetic',
    'togetherai together',
    'vercel vercel-ai-gateway',
    'xiaomi xiaomi-token-plan-ams xiaomi-token-plan-cn xiaomi-token-plan-sgp',
    'zai zai-coding-plan zhipu-coding-plan',
    'alibaba alibaba-coding-plan alibaba-token-plan qwen-portal',
    'nano-gpt nanogpt',
    'venice',
    'scaleway',
    'chutes',
    'kilo',
  ]) {
    const ids = family.split(' ');
    for (const id of ids) marks.set(id, ids[0]);
  }
  const brandHue = new Map(Object.entries({
    openai: 159, anthropic: 21, antigravity: 235, deepseek: 218, google: 214,
    'github-copilot': 257, openrouter: 226, 'kimi-for-coding': 248, mistral: 31,
  }));
  const markHash = value => {
    let hash = 2166136261;
    for (const ch of value) hash = Math.imul(hash ^ ch.codePointAt(0), 16777619);
    return hash >>> 0;
  };
  const providerMark = (id, brand = marks.get(id)) => {
    const hash = markHash(brand || id);
    const tile = h('span', 'omp-provider-mark');
    tile.setAttribute('aria-hidden', 'true'); // The adjacent label already names the provider.
    tile.style.setProperty('--provider-hue', String(brandHue.get(brand) ?? hash % 360));
    if (brand) {
      const img = h('img');
      img.alt = '';
      img.draggable = false;
      img.src = `../../providers/marks/${brand}.svg`;
      tile.append(img);
    } else {
      // A symmetric fingerprint. SVG geometry contains only locally generated numbers.
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('focusable', 'false');
      const shape = document.createElementNS(ns, 'path');
      let d = '';
      for (let y = 0; y < 5; y++) {
        for (let x = 0; x < 5; x++) {
          const bit = y * 3 + Math.min(x, 4 - x);
          if (((hash >>> bit) & 1) || (x === 2 && y === 2)) d += `M${2.5 + x * 4} ${2.5 + y * 4}h3v3h-3z`;
        }
      }
      shape.setAttribute('d', d);
      svg.append(shape);
      tile.append(svg);
    }
    return tile;
  };
  const groupMark = group => {
    const family = marks.get(group.members[0].id);
    return family && group.members.every(member => marks.get(member.id) === family) ? family : null;
  };
  const methodLabel = provider => METHOD_LABELS[provider?.loginKind] || 'Custom sign-in';
  const providerName = provider => (provider?.stored && provider?.connectedName) ? provider.connectedName : (provider?.name || provider?.id || 'Provider');
  const externalOrigin = provider => Boolean(provider?.origin && !['oauth', 'api_key'].includes(provider.origin.kind));
  const originMarker = provider => {
    if (!provider?.origin) return null;
    if (provider.origin.kind === 'env') return 'Env';
    if (['config', 'runtime'].includes(provider.origin.kind)) return 'Configured';
    return null;
  };
  const hasAccounts = provider => Array.isArray(provider?.accounts) && provider.accounts.length > 0;
  const accountLabelFor = provider => {
    const accounts = Array.isArray(provider?.accounts) ? provider.accounts : [];
    return (accounts.find(account => account.active) || accounts[0])?.label || '';
  };
  const currentProvider = (id, fallback = null) => providers.find(provider => provider.id === id) || fallback;

  let providers = [];
  let loading = false;
  let loaded = false;
  let loadError = null;
  let filter = 'all';
  let search = '';
  let reloadPending = false;
  let loginSerial = 0;
  // A prompt may be closed while its native start/cancel handshake is in flight.
  // Close the dialog immediately, but serialize the next start with that handoff.
  let loginHandoff = Promise.resolve();
  let activeLogin = null;
  let dialogState = null;
  let returnFocus = null;
  let subscribed = false;
  let unsubscribe = null;

  const card = h('section', 'omp-settings-roster-card omp-providers-card');
  card.dataset.testid = 'providers-card';

  const head = h('div', 'omp-providers-head');
  const headCopy = h('div', 'omp-providers-head-copy');
  headCopy.append(h('h3', '', 'AI providers'), h('p', 'omp-providers-intro', INTRO));
  const refreshBtn = button('Refresh', 'omp-providers-button omp-providers-refresh', 'refresh');
  head.append(headCopy, refreshBtn);

  const toolbar = h('div', 'omp-providers-toolbar');
  const searchWrap = h('div', 'omp-providers-search-wrap');
  const searchInput = h('input', 'omp-providers-search');
  searchInput.type = 'search';
  searchInput.placeholder = 'Search providers…';
  searchInput.setAttribute('aria-label', 'Search providers');
  searchInput.autocomplete = 'off';
  searchWrap.append(icon('search'), searchInput);

  const filterBar = h('div', 'omp-providers-filters');
  filterBar.setAttribute('role', 'tablist');
  filterBar.setAttribute('aria-label', 'Filter providers');
  const filterButtons = new Map();
  for (const [value, label] of FILTERS) {
    const chip = h('button', 'omp-providers-chip', label);
    chip.type = 'button';
    chip.dataset.filter = value;
    chip.setAttribute('role', 'tab');
    chip.setAttribute('aria-pressed', String(value === filter));
    chip.addEventListener('click', () => {
      if (filter === value) return;
      filter = value;
      for (const [id, btn] of filterButtons) btn.setAttribute('aria-pressed', String(id === filter));
      renderList();
    });
    filterButtons.set(value, chip);
    filterBar.append(chip);
  }
  toolbar.append(searchWrap, filterBar);

  const list = h('div', 'omp-providers-list');

  const dialog = document.createElement('dialog');
  dialog.className = 'omp-provider-dialog';
  dialog.setAttribute('aria-modal', 'true');
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    closeDialog();
  });

  card.append(head, toolbar, list, dialog);

  const matchesSearch = provider => {
    const term = search.trim().toLocaleLowerCase();
    if (!term) return true;
    const accounts = Array.isArray(provider.accounts) ? provider.accounts : [];
    const haystack = [
      provider.name, provider.id, provider.connectedName, provider.loginGroup?.title, provider.loginGroup?.label,
      methodLabel(provider), ...accounts.map(account => account.label),
    ].filter(Boolean).join(' ').toLocaleLowerCase();
    return haystack.includes(term);
  };
  const matchesFilter = provider => {
    if (filter === 'all') return true;
    if (filter === 'connected') return hasAccounts(provider);
    if (filter === 'subscriptions') return provider.loginKind === 'oauth-code' || provider.loginKind === 'device-code';
    if (filter === 'api-keys') return provider.loginKind === 'api-key';
    return true;
  };
  const visibleProviders = () => providers.filter(provider => matchesFilter(provider) && matchesSearch(provider)).slice(0, 300);
  const buildEntries = () => {
    const visible = visibleProviders();
    const entries = [];
    for (let index = 0; index < visible.length; index++) {
      const provider = visible[index];
      const title = provider.loginGroup?.title;
      if (!title) { entries.push({ type: 'provider', provider }); continue; }
      const members = [];
      while (index < visible.length && visible[index].loginGroup?.title === title) {
        members.push(visible[index]);
        index++;
      }
      index--;
      members.sort((left, right) => (left.loginGroup?.order ?? 0) - (right.loginGroup?.order ?? 0));
      if (members.length === 1) entries.push({ type: 'provider', provider: members[0] });
      else entries.push({ type: 'group', title, label: members[0].loginGroup?.label || '', members });
    }
    return entries;
  };

  const rowStatus = provider => {
    if (hasAccounts(provider)) return { text: 'Connected', kind: 'positive' };
    const marker = originMarker(provider);
    return marker ? { text: marker, kind: '' } : null;
  };
  const groupStatus = group => {
    const members = group.members;
    if (members.some(provider => hasAccounts(provider))) return { text: 'Connected', kind: 'positive' };
    if (members.some(provider => provider.origin?.kind === 'env')) return { text: 'Env', kind: '' };
    if (members.some(provider => externalOrigin(provider))) return { text: 'Configured', kind: '' };
    return null;
  };

  const renderProviderRow = provider => {
    const unavailable = provider.available === false;
    const row = h('button', 'omp-provider-row');
    row.type = 'button';
    row.dataset.providerId = provider.id;
    if (unavailable) {
      row.disabled = true;
      row.classList.add('is-unavailable');
      row.title = 'Unavailable in this environment.';
    }
    const name = providerName(provider);
    row.append(providerMark(provider.id));
    const copy = h('span', 'omp-provider-copy');
    copy.append(h('strong', 'omp-provider-name', name));
    let detail = methodLabel(provider);
    if (hasAccounts(provider)) {
      const accountLabel = accountLabelFor(provider);
      if (accountLabel) detail += ` · ${accountLabel}`;
    } else if (provider.origin?.envVar) detail += ` · From ${provider.origin.envVar}`;
    else if (externalOrigin(provider)) detail += ' · Configured externally';
    copy.append(h('span', 'omp-provider-detail', detail));
    row.append(copy);
    const meta = h('span', 'omp-provider-meta');
    const status = rowStatus(provider);
    if (status) meta.append(pill(status.text, status.kind));
    const actionText = unavailable ? 'Unavailable' : (hasAccounts(provider) || provider.stored || externalOrigin(provider) ? 'Manage' : 'Sign in');
    meta.append(h('span', 'omp-provider-action', actionText));
    row.append(meta);
    if (!unavailable) {
      row.addEventListener('click', () => {
        returnFocus = row;
        if (hasAccounts(provider) || provider.stored || externalOrigin(provider)) openProviderView(provider);
        else startProviderLogin(provider);
      });
    }
    return row;
  };

  const renderGroupRow = group => {
    const allUnavailable = group.members.every(provider => provider.available === false);
    const row = h('button', 'omp-provider-row omp-provider-group-row');
    row.type = 'button';
    row.dataset.groupTitle = group.title;
    if (allUnavailable) {
      row.disabled = true;
      row.classList.add('is-unavailable');
      row.title = 'Unavailable in this environment.';
    }
    row.append(providerMark(group.title, groupMark(group)));
    const copy = h('span', 'omp-provider-copy');
    copy.append(h('strong', 'omp-provider-name', group.title));
    copy.append(h('span', 'omp-provider-detail', group.label || `${group.members.length} sign-in methods`));
    row.append(copy);
    const meta = h('span', 'omp-provider-meta');
    const status = groupStatus(group);
    if (status) meta.append(pill(status.text, status.kind));
    const anyConnected = group.members.some(provider => hasAccounts(provider) || provider.stored || externalOrigin(provider));
    meta.append(h('span', 'omp-provider-action', allUnavailable ? 'Unavailable' : (anyConnected ? 'Manage' : 'Sign in')));
    row.append(meta);
    if (!allUnavailable) {
      row.addEventListener('click', () => {
        returnFocus = row;
        openGroupView(group);
      });
    }
    return row;
  };

  function renderList() {
    list.replaceChildren();
    if (loading) {
      list.append(h('div', 'omp-providers-state', 'Loading providers…'));
      return;
    }
    if (loadError) {
      const state = h('div', 'omp-providers-state');
      state.setAttribute('role', 'alert');
      state.append(h('p', '', loadError));
      const retry = button('Retry', 'omp-providers-button omp-providers-retry');
      retry.addEventListener('click', () => { void load({ refresh: true }); });
      state.append(retry);
      list.append(state);
      return;
    }
    if (!loaded) return;
    const entries = buildEntries();
    if (!entries.length) {
      const emptyText = search.trim() ? 'No providers match your search.'
        : filter === 'connected' ? 'No connected providers yet.'
          : filter === 'all' ? 'No providers are listed for this profile.' : 'No providers match this filter.';
      list.append(h('div', 'omp-providers-state', emptyText));
      return;
    }
    for (const entry of entries) {
      list.append(entry.type === 'group' ? renderGroupRow(entry) : renderProviderRow(entry.provider));
    }
  }

  async function load({ refresh = false } = {}) {
    if (loading) { reloadPending = true; return; }
    loading = true;
    loadError = null;
    refreshBtn.disabled = true;
    renderList();
    let result = null;
    try { result = await api.providersList(refresh ? { refresh: true } : {}); }
    catch { result = null; }
    loading = false;
    refreshBtn.disabled = false;
    if (result?.status === 'ok' && Array.isArray(result.providers)) {
      providers = result.providers.filter(provider => provider && typeof provider.id === 'string').slice(0, 300);
      loaded = true;
      loadError = null;
    } else {
      loadError = (result && typeof result.message === 'string' && result.message.trim())
        ? safeText(result.message, 400) : 'Providers are unavailable for this OMP profile.';
    }
    renderList();
    if (reloadPending) {
      reloadPending = false;
      void load();
    }
  }

  function showDialogHeader({ title, seed, badge, brand }) {
    dialog.replaceChildren();
    const titleId = 'omp-provider-dialog-title';
    dialog.setAttribute('aria-labelledby', titleId);
    const header = h('header', 'omp-provider-dialog-head');
    header.append(providerMark(seed, brand));
    const heading = h('div', 'omp-provider-dialog-heading');
    const h2 = h('h2', 'omp-provider-dialog-title', title);
    h2.id = titleId;
    heading.append(h2);
    if (badge) heading.append(h('span', 'omp-providers-badge', badge));
    header.append(heading);
    const close = h('button', 'icon-button omp-provider-dialog-close');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close');
    close.title = 'Close';
    close.append(icon('close'));
    close.addEventListener('click', () => closeDialog());
    header.append(close);
    const body = h('div', 'omp-provider-dialog-body');
    dialog.append(header, body);
    if (!dialog.open) dialog.showModal();
    return { body, close };
  }

  async function cancelLogin(loginId) {
    if (!loginId || typeof api.providersLoginCancel !== 'function') return;
    try { await api.providersLoginCancel({ loginId }); } catch { /* host guards the next start */ }
  }

  function queueLoginCancel(loginId) {
    loginHandoff = loginHandoff.then(() => cancelLogin(loginId));
  }

  function dismissDialogSilently() {
    activeLogin = null;
    dialogState = null;
    if (dialog.open) dialog.close();
    dialog.replaceChildren();
    const target = returnFocus;
    returnFocus = null;
    if (target && target.isConnected && typeof target.focus === 'function') target.focus();
  }

  function closeDialog() {
    const login = activeLogin;
    activeLogin = null;
    ++loginSerial;
    if (login?.loginId) queueLoginCancel(login.loginId);
    dialogState = null;
    if (dialog.open) dialog.close();
    dialog.replaceChildren();
    const target = returnFocus;
    returnFocus = null;
    if (target && target.isConnected && typeof target.focus === 'function') target.focus();
  }

  function openGroupView(group) {
    dialogState = { type: 'group', group };
    const { body, close } = showDialogHeader({
      title: group.title, seed: group.title, brand: groupMark(group), badge: group.label || `${group.members.length} sign-in methods`,
    });
    const methods = h('div', 'omp-provider-method-list');
    for (const member of group.members) {
      const unavailable = member.available === false;
      const row = h('button', 'omp-provider-method-row');
      row.type = 'button';
      row.dataset.providerId = member.id;
      if (unavailable) {
        row.disabled = true;
        row.title = 'Unavailable in this environment.';
        row.classList.add('is-unavailable');
      }
      row.append(providerMark(member.id));
      const copy = h('span', 'omp-provider-copy');
      copy.append(h('strong', 'omp-provider-name', member.name));
      const detail = hasAccounts(member) ? accountLabelFor(member) : '';
      copy.append(h('span', 'omp-provider-detail', detail ? `${methodLabel(member)} · ${detail}` : methodLabel(member)));
      row.append(copy);
      const meta = h('span', 'omp-provider-meta');
      const status = rowStatus(member);
      if (status) meta.append(pill(status.text, status.kind));
      row.append(meta, icon('forward'));
      if (!unavailable) {
        row.addEventListener('click', () => {
          if (!returnFocus) returnFocus = row;
          if (hasAccounts(member)) openProviderView(member);
          else startProviderLogin(member);
        });
      }
      methods.append(row);
    }
    body.append(methods);
    const first = methods.querySelector('button:not(:disabled)');
    (first || close).focus();
  }

  function openProviderView(provider, { notices = [] } = {}) {
    provider = currentProvider(provider.id, provider);
    dialogState = { type: 'provider', providerId: provider.id, notices };
    const { body, close } = showDialogHeader({
      title: provider.name, seed: provider.id, badge: methodLabel(provider),
    });
    const noticeList = [];
    for (const notice of notices) {
      const el = callout(notice.kind === 'error' ? 'negative' : notice.kind === 'warning' ? 'warning' : 'positive',
        notice.text, notice.kind === 'error' ? 'alert' : 'status');
      body.append(el);
      noticeList.push(el);
    }
    const accounts = Array.isArray(provider.accounts) ? provider.accounts : [];
    if (accounts.length) {
      body.append(h('h3', 'omp-providers-section-label', 'Connected accounts'));
      const accountList = h('div', 'omp-providers-accounts');
      for (const account of accounts) {
        const row = h('div', 'omp-provider-account');
        const copy = h('div', 'omp-providers-account-copy');
        const nameRow = h('div', 'omp-providers-account-name');
        nameRow.append(h('strong', '', account.label));
        if (account.active) nameRow.append(pill('Active', 'positive'));
        copy.append(nameRow);
        if (account.detail) copy.append(h('p', 'omp-providers-muted', account.detail));
        const actions = h('div', 'omp-providers-account-actions');
        row.append(copy, actions);
        let confirmAction = null;
        let busy = false;
        let inlineError = null;

        const performLogout = async action => {
          if (busy) return;
          busy = true;
          inlineError = null;
          renderActions();
          let result = null;
          try {
            result = await api.providersLogout({ providerId: provider.id, credentialId: account.credentialId, action });
          } catch { result = null; }
          const viewNotices = [...notices];
          if (result?.status === 'ok') {
            let success;
            if (action === 'sign-out-local') success = `Signed out ${account.label} on this device`;
            else if (account.connection) success = `Disconnected ${account.label} from ${provider.name}`;
            else success = `Successfully logged out ${account.label} from ${provider.name}`;
            viewNotices.push({ kind: 'positive', text: success });
            if (result.signOutError) {
              const manageLabel = account.connection?.manage?.label;
              viewNotices.push({
                kind: 'warning',
                text: manageLabel ? `Could not disconnect the account. Finish at ${manageLabel}`
                  : (safeText(result.signOutError, 400) || 'Could not disconnect the account.'),
              });
            }
            if (result.remainingSource) {
              viewNotices.push({
                kind: 'warning',
                text: account.connection
                  ? `${provider.name} is still available through another sign-in or key.`
                  : `${provider.name} is still authenticated via ${safeText(result.remainingSource, 200)}`,
              });
            }
            await load();
            openProviderView(currentProvider(provider.id, provider), { notices: viewNotices });
            return;
          }
          viewNotices.push({
            kind: 'error',
            text: result?.status === 'missing' ? 'That credential was already removed.'
              : (result?.message ? safeText(result.message, 400) : 'Could not sign out this account.'),
          });
          await load();
          openProviderView(currentProvider(provider.id, provider), { notices: viewNotices });
        };

        const renderActions = () => {
          actions.replaceChildren();
          if (busy) {
            const busyRow = statusRow('Signing out…', 'omp-providers-status omp-providers-account-status');
            actions.append(busyRow);
            return;
          }
          if (inlineError) {
            const alert = h('p', 'omp-providers-inline-error', inlineError);
            alert.setAttribute('role', 'alert');
            actions.append(alert);
          }
          if (confirmAction) {
            const strip = h('div', 'omp-providers-confirm');
            strip.append(h('span', '', `Remove access for ${account.label}?`));
            const cancel = button('Cancel', 'omp-providers-button');
            const confirmLabel = 'Remove access';
            const confirm = button(confirmLabel, 'omp-providers-button omp-providers-danger');
            cancel.addEventListener('click', () => {
              confirmAction = null;
              renderActions();
            });
            confirm.addEventListener('click', () => { void performLogout(confirmAction); });
            strip.append(cancel, confirm);
            actions.append(strip);
            confirm.focus();
            return;
          }
          if (account.connection) {
            if (account.connection.manage && typeof api.providersOpenLink === 'function') {
              const manage = button('Manage access', 'omp-providers-button');
              manage.addEventListener('click', () => {
                try {
                  const pending = api.providersOpenLink({ providerId: provider.id, kind: 'manage' });
                  if (pending && typeof pending.catch === 'function') pending.catch(() => {});
                } catch { /* ignore */ }
              });
              actions.append(manage);
            }
            const local = button('Sign out on this device', 'omp-providers-button');
            local.addEventListener('click', () => { confirmAction = 'sign-out-local'; renderActions(); });
            actions.append(local);
            const disconnect = button(account.connection.disconnectLabel, 'omp-providers-button omp-providers-danger');
            disconnect.addEventListener('click', () => { confirmAction = 'disconnect'; renderActions(); });
            actions.append(disconnect);
          } else {
            const signOut = button('Sign out', 'omp-providers-button omp-providers-danger');
            signOut.addEventListener('click', () => { confirmAction = 'disconnect'; renderActions(); });
            actions.append(signOut);
          }
        };
        renderActions();
        accountList.append(row);
      }
      body.append(accountList);
    }
    if (!accounts.length && provider.origin) {
      const external = externalOrigin(provider);
      if (external) {
        const note = provider.origin.kind === 'env' && provider.origin.envVar
          ? `Authenticated through ${provider.origin.envVar}. Remove that variable or sign in below to add a stored account.`
          : 'Authenticated through an external source. Remove that configuration or sign in below to add a stored account.';
        const p = h('p', 'omp-providers-note', note);
        p.setAttribute('role', 'status');
        body.append(p);
      }
    }
    if (provider.available !== false) {
      const label = accounts.length ? 'Add another account' : provider.stored ? 'Sign in again' : 'Sign in';
      const signIn = button(label, 'omp-providers-primary');
      signIn.addEventListener('click', () => { void startProviderLogin(provider); });
      body.append(signIn);
    } else {
      body.append(h('p', 'omp-providers-note', 'Unavailable in this environment.'));
    }
    const focusTarget = body.querySelector('button:not(:disabled)');
    (focusTarget || close).focus();
  }

  function openLoginView(provider) {
    dialogState = { type: 'login', providerId: provider.id, provider };
    const { body, close } = showDialogHeader({
      title: `Sign in to ${provider.name}`, seed: provider.id, badge: methodLabel(provider),
    });
    const authCard = h('div', 'omp-providers-auth');
    authCard.hidden = true;
    const lead = h('p', 'omp-providers-lead');
    const deviceBox = h('div', 'omp-providers-device');
    deviceBox.hidden = true;
    const codeEl = h('code', 'omp-provider-device-code');
    const copyCodeBtn = button('Copy code', 'omp-providers-button omp-providers-copy');
    deviceBox.append(codeEl, copyCodeBtn);
    const urlRow = h('div', 'omp-providers-url-row');
    urlRow.hidden = true;
    const urlEl = h('span', 'omp-provider-url');
    const copyLinkBtn = button('Copy link', 'omp-providers-button omp-providers-copy');
    const openBrowserBtn = button('Open browser', 'omp-providers-primary');
    urlRow.append(urlEl, copyLinkBtn, openBrowserBtn);
    authCard.append(lead, deviceBox, urlRow);

    const statusLine = statusRow('Starting sign-in…');
    const promptHost = h('div', 'omp-providers-prompt-host');
    const aux = h('div', 'omp-providers-aux');
    const keyUrl = safeUrl(provider.keyPageUrl);
    if (keyUrl && typeof api.providersOpenLink === 'function') {
      const keyBtn = button('Open API key page', 'omp-providers-button');
      keyBtn.addEventListener('click', () => {
        try {
          const pending = api.providersOpenLink({ providerId: provider.id, kind: 'key' });
          if (pending && typeof pending.catch === 'function') pending.catch(() => {});
        } catch { /* ignore */ }
      });
      aux.append(keyBtn);
    }
    const view = {
      provider, body, close, authCard, lead, deviceBox, codeEl, copyCodeBtn, urlRow, urlEl,
      copyLinkBtn, openBrowserBtn, statusLine, statusText: statusLine._text, promptHost, aux,
    };
    openBrowserBtn.addEventListener('click', () => {
      const loginId = activeLogin?.loginId;
      if (!loginId || typeof api.providersOpenLoginUrl !== 'function') return;
      try {
        const pending = api.providersOpenLoginUrl({ loginId });
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch { /* ignore */ }
    });
    body.append(statusLine, authCard, promptHost, aux);
    close.focus();
    return view;
  }

  function applyAuthEvent(provider, event, view) {
    const instructions = safeText(event.instructions, 4000);
    const url = safeUrl(event.url);
    const match = instructions.match(/^(.*\bcode:?\s+)([A-Za-z0-9][A-Za-z0-9-]{3,})\s*$/s);
    const deviceCode = match ? match[2] : '';
    view.authCard.hidden = false;
    if (deviceCode) {
      view.lead.textContent = 'Enter this code on the sign-in page to connect your account.';
      view.deviceBox.hidden = false;
      view.codeEl.textContent = deviceCode;
      view.copyCodeBtn.onclick = () => copyText(deviceCode);
    } else {
      view.deviceBox.hidden = true;
      view.lead.textContent = instructions || 'Continue in your browser to finish signing in.';
    }
    if (url) {
      view.urlRow.hidden = false;
      view.urlEl.textContent = url;
      view.urlEl.title = url;
      view.copyLinkBtn.onclick = () => copyText(url);
    } else {
      view.urlRow.hidden = true;
    }
    view.statusLine.hidden = false;
    view.statusText.textContent = 'Waiting for the browser callback…';
    (url ? view.openBrowserBtn : view.close).focus();
  }

  function applyPromptEvent(provider, event, view) {
    const message = safeText(event.message, 4000);
    const promptId = safeText(event.promptId, 64);
    if (!promptId || !activeLogin) return;
    activeLogin.promptId = promptId;
    view.statusLine.hidden = true;
    view.promptHost.replaceChildren();

    if (event.riskAcknowledgement === true) {
      const box = callout('warning', null, 'alert');
      box.append(h('p', '', message || 'Accept this provider’s login warning to continue.'));
      const errorEl = h('p', 'omp-providers-inline-error');
      errorEl.setAttribute('role', 'alert');
      errorEl.hidden = true;
      const actions = h('div', 'omp-providers-dialog-actions');
      const cancelBtn = button('Cancel', 'omp-providers-button');
      const acceptBtn = button('Accept and continue', 'omp-providers-primary');
      let busy = false;
      const fail = text => {
        errorEl.textContent = text;
        errorEl.hidden = false;
        view.statusLine.hidden = true;
      };
      cancelBtn.addEventListener('click', () => {
        if (busy) return;
        const login = activeLogin;
        if (!login) return;
        busy = true;
        cancelBtn.disabled = true;
        acceptBtn.disabled = true;
        view.statusLine.hidden = false;
        view.statusText.textContent = 'Cancelling…';
        queueLoginCancel(login.loginId);
      });
      acceptBtn.addEventListener('click', async () => {
        if (busy) return;
        const login = activeLogin;
        if (!login) return;
        busy = true;
        cancelBtn.disabled = true;
        acceptBtn.disabled = true;
        errorEl.hidden = true;
        view.statusLine.hidden = false;
        view.statusText.textContent = 'Continuing…';
        let result = null;
        try {
          result = await api.providersLoginAnswer({ loginId: login.loginId, promptId, value: 'yes' });
        } catch { result = null; }
        if (activeLogin !== login || login.promptId !== promptId || dialogState?.type !== 'login') return;
        if (result?.status === 'ok') return;
        busy = false;
        cancelBtn.disabled = false;
        acceptBtn.disabled = false;
        fail(result?.status === 'stale' || result?.status === 'invalid'
          ? 'This prompt is no longer active. Try signing in again.'
          : 'OMP did not accept this answer. Try again.');
        acceptBtn.focus();
      });
      actions.append(cancelBtn, acceptBtn);
      box.append(errorEl, actions);
      view.promptHost.append(box);
      acceptBtn.focus();
      return;
    }

    const allowEmpty = event.allowEmpty === true;
    const keyLike = event.secret === true || provider.loginKind === 'api-key' || /api key|token/i.test(message);
    const form = h('form', 'omp-providers-prompt-form');
    const input = h('input', 'omp-providers-prompt-input');
    input.id = 'omp-provider-prompt-input';
    input.type = keyLike ? 'password' : 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = safeText(event.placeholder, 200);
    const label = h('label', 'omp-providers-label', message || 'Enter a value to continue');
    label.htmlFor = input.id;
    const inputRow = h('div', 'omp-providers-input-row');
    inputRow.append(input);
    let reveal = null;
    if (keyLike) {
      reveal = h('button', 'icon-button omp-providers-reveal');
      reveal.type = 'button';
      reveal.append(icon('eye'));
      reveal.setAttribute('aria-label', 'Show API key');
      reveal.title = 'Show API key';
      reveal.addEventListener('click', () => {
        const showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        const labelText = showing ? 'Show API key' : 'Hide API key';
        reveal.setAttribute('aria-label', labelText);
        reveal.title = labelText;
      });
      inputRow.append(reveal);
    }
    const hint = keyLike ? h('p', 'omp-providers-hint', 'OMP validates and stores this key in the selected profile’s credential store.') : null;
    const errorEl = h('p', 'omp-providers-inline-error');
    errorEl.setAttribute('role', 'alert');
    errorEl.hidden = true;
    const submitBtn = button(keyLike ? 'Save & connect' : 'Continue', 'omp-providers-primary');
    submitBtn.type = 'submit';
    let submitting = false;
    const syncSubmit = () => {
      if (submitting) return;
      submitBtn.disabled = !allowEmpty && input.value.trim().length === 0;
    };
    syncSubmit();
    input.addEventListener('input', syncSubmit);
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      if (!submitBtn.disabled && !submitting) form.requestSubmit();
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (submitting) return;
      const login = activeLogin;
      if (!login) return;
      const value = input.value;
      input.value = '';
      submitting = true;
      input.disabled = true;
      submitBtn.disabled = true;
      if (reveal) reveal.disabled = true;
      errorEl.hidden = true;
      view.statusLine.hidden = false;
      view.statusText.textContent = keyLike ? 'Validating…' : 'Continuing…';
      let result = null;
      try {
        result = await api.providersLoginAnswer({ loginId: login.loginId, promptId, value });
      } catch { result = null; }
      if (activeLogin !== login || login.promptId !== promptId || dialogState?.type !== 'login') return;
      if (result?.status === 'ok') return;
      submitting = false;
      input.disabled = false;
      if (reveal) reveal.disabled = false;
      submitBtn.disabled = !allowEmpty && input.value.trim().length === 0;
      errorEl.textContent = result?.status === 'stale' || result?.status === 'invalid'
        ? 'This prompt is no longer active. Try signing in again.'
        : 'OMP did not accept this answer. Try again.';
      errorEl.hidden = false;
      view.statusLine.hidden = true;
      input.focus();
    });
    form.append(label, inputRow, ...(hint ? [hint] : []), errorEl, submitBtn);
    view.promptHost.append(form);
    input.focus();
  }

  function showLoginDoneView(provider, event) {
    dialogState = { type: 'done', providerId: provider.id };
    const { body, close } = showDialogHeader({
      title: `Sign in to ${provider.name}`, seed: provider.id, badge: methodLabel(provider),
    });
    const identity = event.identity && typeof event.identity === 'object' && !Array.isArray(event.identity)
      ? event.identity : null;
    const apiKeySaved = identity?.type === 'api_key' || (identity === null && provider.loginKind === 'api-key');
    const result = h('div', 'omp-providers-result');
    const mark = h('span', 'omp-providers-result-icon');
    mark.append(icon('check'));
    result.append(mark, h('h3', 'omp-providers-result-title', apiKeySaved ? 'API key saved' : 'Signed in'));
    const email = safeText(identity?.email, 320);
    if (email) {
      const org = safeText(identity?.orgName, 200) || safeText(identity?.orgId, 200);
      result.append(h('p', 'omp-providers-result-line', `Signed in as ${email}${org ? ` (${org})` : ''}`));
    }
    const notice = safeText(event.notice, 1000) || safeText(provider.notice, 1000);
    if (notice) result.append(h('p', 'omp-providers-result-line', notice));
    if (identity?.accessOff === true) {
      result.append(callout('warning', 'This account is missing the required scope; the provider stays off until an account with access signs in.'));
    }
    result.append(h('p', 'omp-providers-muted', 'Stored by OMP for this profile.'));
    const done = button('Done', 'omp-providers-primary');
    done.addEventListener('click', () => closeDialog());
    result.append(done);
    body.append(result);
    done.focus();
    try { api.onProvidersChanged?.(); } catch { /* ignore */ }
    void load();
  }

  function showLoginErrorView(provider, message) {
    dialogState = { type: 'error', providerId: provider.id };
    const { body } = showDialogHeader({
      title: `Sign in to ${provider.name}`, seed: provider.id, badge: methodLabel(provider),
    });
    body.append(callout('negative', message || 'Sign-in failed.', 'alert'));
    const actions = h('div', 'omp-providers-dialog-actions');
    const retry = button('Try again', 'omp-providers-primary');
    retry.addEventListener('click', () => { void startProviderLogin(provider); });
    const close = button('Close', 'omp-providers-button');
    close.addEventListener('click', () => closeDialog());
    actions.append(retry, close);
    body.append(actions);
    retry.focus();
  }

  function startFailureMessage(started) {
    if (started && typeof started.message === 'string' && started.message.trim()) return safeText(started.message, 2000);
    if (started?.status === 'busy') return 'Another sign-in is already in progress. Finish or cancel it first.';
    if (started?.status === 'unknown') return 'OMP does not offer this sign-in method.';
    if (started?.status === 'invalid') return 'This provider sign-in request was invalid.';
    return 'Sign-in is unavailable for this provider.';
  }

  async function startProviderLogin(provider) {
    if (!provider) return;
    if (provider.available === false) { openProviderView(provider); return; }
    if (activeLogin) {
      const previous = activeLogin.loginId;
      activeLogin = null;
      queueLoginCancel(previous);
    }
    ++loginSerial;
    const serial = loginSerial;
    const view = openLoginView(provider);
    const isCurrent = () => serial === loginSerial && dialogState?.type === 'login' && dialogState.providerId === provider.id;
    const start = async () => {
      if (!isCurrent()) return;
      let started = null;
      try { started = await api.providersLoginStart({ providerId: provider.id }); }
      catch { /* show the ordinary unavailable state */ }
      if (!isCurrent()) {
        if (started?.status === 'started') await cancelLogin(started.loginId);
        return;
      }
      if (started?.status !== 'started' || typeof started.loginId !== 'string' || !started.loginId) {
        showLoginErrorView(provider, startFailureMessage(started));
        return;
      }
      activeLogin = {
        loginId: started.loginId, providerId: provider.id, provider, promptId: null, view,
      };
    };
    loginHandoff = loginHandoff.then(start, start);
    return loginHandoff;
  }

  function handleProviderEvent(event) {
    if (!event || typeof event !== 'object') return;
    if (!activeLogin || typeof event.loginId !== 'string' || event.loginId !== activeLogin.loginId) return;
    if (dialogState?.type !== 'login' || !activeLogin.view) return;
    const login = activeLogin;
    const provider = login.provider;
    const view = login.view;
    if (event.type === 'auth') {
      applyAuthEvent(provider, event, view);
    } else if (event.type === 'prompt') {
      applyPromptEvent(provider, event, view);
    } else if (event.type === 'progress') {
      const text = safeText(event.message, 500);
      if (!text) return;
      view.statusLine.hidden = false;
      view.statusText.textContent = text;
    } else if (event.type === 'done') {
      activeLogin = null;
      showLoginDoneView(provider, event);
    } else if (event.type === 'error') {
      activeLogin = null;
      showLoginErrorView(provider, safeText(event.message, 2000) || 'Sign-in failed.');
    } else if (event.type === 'cancelled') {
      activeLogin = null;
      dismissDialogSilently();
    }
  }

  function ensureSubscribed() {
    if (subscribed) return;
    subscribed = true;
    if (typeof api.onProvidersEvent === 'function') {
      try { unsubscribe = api.onProvidersEvent(handleProviderEvent) || null; }
      catch { unsubscribe = null; }
    }
  }

  searchInput.addEventListener('input', () => {
    search = searchInput.value;
    renderList();
  });
  refreshBtn.addEventListener('click', () => { void load({ refresh: true }); });
  renderList();

  return {
    element: card,
    load() {
      ensureSubscribed();
      return load();
    },
    close() {
      if (dialog.open || activeLogin || dialogState) closeDialog();
    },
    dispose() {
      closeDialog();
      if (typeof unsubscribe === 'function') {
        try { unsubscribe(); } catch { /* ignore */ }
      }
      unsubscribe = null;
      subscribed = false;
    },
  };
};
