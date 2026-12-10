'use strict';

window.createSettingsPage = function createSettingsPage({ api, container, onClose = () => {}, initialSection = 'all', initialScopeKey = '', settingsManifest = [] }) {
  if (!api || !container) throw new TypeError('Settings page requires an API and container.');
  let scope = 'global', query = '', busy = false, pendingReload = false, cursor, shown = 0, epoch = 0;
  let roleScope, roleLoading = false, roleReloadPending = false, settingsScopeKey = String(initialScopeKey);
  let renderedScopeKey = '';
  const renderedSettings = new Map();
  const renderedItems = new Map();
  const roleControls = new Map();
  const text = (tag, value, cls) => { const el = document.createElement(tag); el.textContent = value ?? ''; if (cls) el.className = cls; return el; };
  const root = document.createElement('section'); root.className = 'omp-settings-page'; root.setAttribute('aria-label', 'OMP settings');
  const heading = text('h2', 'Settings'), close = text('button', 'Close'); close.type = 'button'; close.addEventListener('click', onClose);
  const top = document.createElement('header'); top.append(heading, close);
  const nav = document.createElement('nav'); nav.setAttribute('aria-label', 'Settings sections');
  const sections = [['all', 'All settings'], ['models', 'Models & subagents'], ['browser', 'Browser']];
  let selectedSection = sections.some(([id]) => id === initialSection) ? initialSection : 'all';
  const body = document.createElement('div'); body.className = 'omp-settings-content';
  const filter = document.createElement('input'); filter.type = 'search'; filter.placeholder = 'Search settings'; filter.setAttribute('aria-label', 'Search settings');
  const scopeSelect = document.createElement('select'); scopeSelect.setAttribute('aria-label', 'Settings scope');
  for (const [value, label] of [['global', 'Selected profile · global layer'], ['project', 'This project']]) {
    const option = document.createElement('option'); option.value = value; option.textContent = label; scopeSelect.append(option);
  }
  const status = text('p', ''); status.setAttribute('role', 'status');
  for (const [id, label] of sections) {
    const button = text('button', label); button.type = 'button'; button.dataset.section = id; button.setAttribute('aria-pressed', String(id === selectedSection));
    button.addEventListener('click', () => {
      selectedSection = id;
      roles.hidden = selectedSection !== 'models';
      browserCard.hidden = selectedSection === 'models';
      body.hidden = selectedSection === 'browser';
      scopeSelect.hidden = selectedSection === 'browser';
      filter.hidden = selectedSection === 'browser';
      more.hidden = selectedSection === 'browser' || !cursor;
      status.hidden = selectedSection === 'browser';
      for (const item of nav.children) item.setAttribute('aria-pressed', String(item === button));
      if (selectedSection === 'browser') { void loadBrowserSkill(); return; }
      invalidate(); void load();
    }); nav.append(button);
  }
  const roles = document.createElement('div'); roles.className = 'omp-settings-roles'; roles.hidden = selectedSection !== 'models';
  const rolesHeading = text('h3', 'Models & subagents');
  const rolesStatus = text('p', 'Connect to the selected OMP session to browse eligible role models.');
  rolesStatus.setAttribute('role', 'status');
  const roleRows = document.createElement('div'); roleRows.className = 'omp-settings-role-rows';
  roles.append(rolesHeading, rolesStatus, roleRows);
  const browserCard = document.createElement('section'); browserCard.className = 'omp-settings-browser-card';
  browserCard.hidden = selectedSection === 'models';
  const browserHeader = document.createElement('header');
  const browserTitle = text('h3', 'Browser Use (OMP native tool & skill)');
  const browserLabel = document.createElement('label'); browserLabel.className = 'omp-settings-browser-toggle';
  const browserToggle = document.createElement('input'); browserToggle.id = 'settings-browser-use-toggle'; browserToggle.type = 'checkbox'; browserToggle.disabled = true;
  browserLabel.append(browserToggle, document.createTextNode(' Enable Browser Use'));
  browserHeader.append(browserTitle, browserLabel);
  const browserDesc = text('p', 'Off by default. Installs the browser-use skill and native desktop_browser tool so OMP can see, screenshot, and interact with the embedded Browser tab.');
  const browserStatus = text('p', 'Checking OMP profile…'); browserStatus.id = 'settings-browser-use-status'; browserStatus.setAttribute('role', 'status');

  const makeSelectRow = (id, titleText, descText, options) => {
    const row = document.createElement('div'); row.className = 'omp-settings-browser-row';
    const copy = document.createElement('div');
    copy.append(text('strong', titleText), text('p', descText));
    const select = document.createElement('select'); select.id = id; select.setAttribute('aria-label', titleText); select.disabled = true;
    for (const [value, label] of options) {
      const opt = document.createElement('option'); opt.value = value; opt.textContent = label; select.append(opt);
    }
    row.append(copy, select);
    return { row, select };
  };

  const webTarget = makeSelectRow('settings-browser-web-target', 'Web URLs & links target', 'Where web links clicked in chat open by default', [
    ['embedded', 'OMP Desktop'], ['external', 'System browser'],
  ]);
  const localTarget = makeSelectRow('settings-browser-local-target', 'Local & dev URLs target', 'Where localhost and generated HTML pages open by default', [
    ['embedded', 'OMP Desktop'], ['external', 'System browser'],
  ]);
  const screenshotMode = makeSelectRow('settings-browser-screenshots', 'Page screenshots for OMP', 'Include screenshots with agent browser actions so vision models see the rendered page', [
    ['always', 'Always include'], ['on-request', 'On request'], ['off', 'Off'],
  ]);
  const approvalMode = makeSelectRow('settings-browser-approval', 'Navigation approval', 'Choose whether OMP asks for confirmation before opening a new website', [
    ['always-allow', 'Always allow'], ['ask', 'Ask every time'],
  ]);

  const persistRow = document.createElement('div'); persistRow.className = 'omp-settings-browser-row';
  const persistLabel = document.createElement('label'); persistLabel.className = 'omp-settings-browser-toggle';
  const persistToggle = document.createElement('input'); persistToggle.id = 'settings-browser-persist-toggle'; persistToggle.type = 'checkbox'; persistToggle.checked = true; persistToggle.disabled = true;
  persistLabel.append(persistToggle, document.createTextNode(' Persist embedded browser cookies & logins'));
  persistRow.append(persistLabel);

  const dataDetails = document.createElement('details'); dataDetails.className = 'omp-settings-browser-data';
  const dataSummary = document.createElement('summary');
  const dataSummaryCopy = document.createElement('div');
  dataSummaryCopy.append(text('strong', 'Browsing data'), text('p', 'Clear cookies, site data, and cache for the embedded browser'));
  const clearAllBtn = text('button', 'Clear all browsing data'); clearAllBtn.id = 'settings-browser-clear-data'; clearAllBtn.type = 'button';
  dataSummary.append(dataSummaryCopy, clearAllBtn);
  const dataList = document.createElement('div'); dataList.className = 'omp-settings-browser-data-list';
  const dataActions = [
    ['cookies', 'Cookies', 'Clear cookies'],
    ['site-data', 'Site data', 'Clear site data'],
    ['cache', 'Cached images & files', 'Clear cache'],
  ].map(([kind, label, btnLabel]) => {
    const r = document.createElement('div'); r.className = 'omp-settings-browser-subrow';
    const b = text('button', btnLabel); b.type = 'button'; b.dataset.clearKind = kind;
    r.append(text('span', label), b);
    dataList.append(r);
    return b;
  });
  dataDetails.append(dataSummary, dataList);

  const persistStatus = text('p', 'Cookies and logins persist across restarts in an isolated embedded browser profile.'); persistStatus.id = 'settings-browser-persist-status'; persistStatus.setAttribute('role', 'status');
  browserCard.append(browserHeader, browserDesc, browserStatus, webTarget.row, localTarget.row, screenshotMode.row, approvalMode.row, persistRow, dataDetails, persistStatus);

  async function saveBrowserPatch(patch) {
    if (typeof api.updateBrowserPrefs !== 'function') return;
    const result = await api.updateBrowserPrefs(patch);
    if (result?.status === 'ready') applyBrowserPrefs(result);
  }
  function applyBrowserPrefs(prefs) {
    persistToggle.checked = prefs?.persistSessions !== false;
    persistToggle.disabled = false;
    webTarget.select.value = prefs?.webLinkTarget || 'embedded'; webTarget.select.disabled = false;
    localTarget.select.value = prefs?.localLinkTarget || 'embedded'; localTarget.select.disabled = false;
    screenshotMode.select.value = prefs?.screenshots || 'on-request'; screenshotMode.select.disabled = false;
    approvalMode.select.value = prefs?.navigationApproval || 'always-allow'; approvalMode.select.disabled = false;
    persistStatus.textContent = persistToggle.checked
      ? 'Cookies and logins persist across restarts in an isolated embedded browser profile.'
      : 'Ephemeral mode: newly opened Browser tabs clear cookies and logins when closed.';
  }
  async function loadBrowserSkill() {
    if (typeof api.browserSkillStatus !== 'function') { browserCard.hidden = true; return; }
    browserToggle.disabled = true;
    try {
      const state = await api.browserSkillStatus();
      browserToggle.checked = Boolean(state?.enabled);
      browserToggle.disabled = state?.status !== 'ready' || Boolean(state?.conflict);
      browserStatus.textContent = state?.message || (state?.enabled ? 'Installed in this OMP profile' : 'Off');
    } catch {
      browserToggle.disabled = true;
      browserStatus.textContent = 'Could not inspect Browser Use skill state.';
    }
    if (typeof api.getBrowserPrefs === 'function') {
      try { applyBrowserPrefs(await api.getBrowserPrefs()); } catch { persistToggle.disabled = false; }
    }
  }
  persistToggle.addEventListener('change', () => void saveBrowserPatch({ persistSessions: persistToggle.checked }));
  webTarget.select.addEventListener('change', () => void saveBrowserPatch({ webLinkTarget: webTarget.select.value }));
  localTarget.select.addEventListener('change', () => void saveBrowserPatch({ localLinkTarget: localTarget.select.value }));
  screenshotMode.select.addEventListener('change', () => void saveBrowserPatch({ screenshots: screenshotMode.select.value }));
  approvalMode.select.addEventListener('change', () => void saveBrowserPatch({ navigationApproval: approvalMode.select.value }));

  async function runClear(kind, btn) {
    if (typeof api.clearBrowserData !== 'function') return;
    btn.disabled = true;
    try {
      const result = await api.clearBrowserData(kind);
      if (result?.status === 'cleared') persistStatus.textContent = result.message;
    } finally { btn.disabled = false; }
  }
  clearAllBtn.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); void runClear('all', clearAllBtn); });
  for (const btn of dataActions) btn.addEventListener('click', () => void runClear(btn.dataset.clearKind, btn));
  browserToggle.addEventListener('change', async () => {
    const desired = browserToggle.checked;
    browserToggle.disabled = true;
    browserStatus.textContent = desired ? 'Installing browser-use skill…' : 'Removing browser-use skill…';
    try {
      const result = await api.setBrowserSkillEnabled(desired);
      if (result?.status === 'canceled') {
        browserToggle.checked = !desired;
        browserStatus.textContent = browserToggle.checked ? 'Installed in this OMP profile' : 'Off';
      } else {
        browserToggle.checked = Boolean(result?.enabled);
        browserStatus.textContent = result?.message || (result?.enabled ? 'Installed in this OMP profile' : 'Off');
      }
      browserToggle.disabled = result?.status === 'unavailable' || Boolean(result?.conflict);
    } catch {
      browserToggle.checked = !desired;
      browserToggle.disabled = false;
      browserStatus.textContent = 'Could not update the browser-use skill.';
    }
  });
  const more = text('button', 'Load more settings'); more.type = 'button'; more.hidden = true;
  root.append(top, nav, scopeSelect, filter, status, roles, browserCard, body, more); container.replaceChildren(root);
  void loadBrowserSkill();
  status.textContent = 'Loading settings…';
  renderPreview();
  function renderPreview() {
    const matches = (settingsManifest || []).filter(row => row && row.surface !== 'terminal-only' &&
      (selectedSection === 'all' || row.surface === selectedSection) &&
      (!query || row.id.toLocaleLowerCase().includes(query.toLocaleLowerCase()))).slice(0, 100);
    body.replaceChildren(...matches.map(row => {
      const fieldset = document.createElement('fieldset'); fieldset.dataset.id = row.id; fieldset.setAttribute('aria-busy', 'true');
      fieldset.append(text('legend', row.id));
      let control;
      if (row.sensitive) fieldset.append(text('p', 'Configured state will be shown by OMP; secret values are never displayed.'));
      else if (row.control === 'boolean') {
        const label = document.createElement('label'); control = document.createElement('input'); control.type = 'checkbox';
        label.append(control, document.createTextNode(' Enabled')); fieldset.append(label);
      } else if (row.control === 'number') {
        control = document.createElement('input'); control.type = 'number'; control.setAttribute('aria-label', row.id); fieldset.append(control);
      } else if (row.control === 'string') {
        control = document.createElement('textarea'); control.setAttribute('aria-label', row.id); fieldset.append(control);
      } else {
        control = document.createElement('select'); control.setAttribute('aria-label', row.id);
        const option = document.createElement('option'); option.textContent = 'Available after OMP confirms'; control.append(option); fieldset.append(control);
      }
      if (control) control.disabled = true;
      const save = text('button', 'Apply'); save.type = 'button'; save.disabled = true; fieldset.append(save);
      renderedSettings.set(row.id, fieldset);
      return fieldset;
    }));
  }
  function disableSettingsControls() {
    body.inert = true;
  }
  function invalidate(disableControls = false) {
    ++epoch;
    cursor = undefined;
    more.hidden = true;
    status.textContent = 'Loading settings…';
    if (disableControls) disableSettingsControls();
  }
  scopeSelect.addEventListener('change', () => {
    scope = scopeSelect.value; roleScope = undefined;
    for (const control of roleControls.values()) {
      clearTimeout(control.searchTimer); control.dirty = false; control.search.value = '';
    }
    invalidate(true); void load(true);
  });
  let searchTimer;
  filter.addEventListener('input', () => { query = filter.value; invalidate(); clearTimeout(searchTimer); searchTimer = setTimeout(load, 120); });
  async function load(forceRoles = false) {
    if (busy) { pendingReload = true; return; }
    const current = ++epoch;
    const dataKey = `${settingsScopeKey}\u0000${scope}\u0000${query}\u0000${selectedSection}`;
    const changedView = dataKey !== renderedScopeKey;
    busy = true; cursor = undefined; shown = 0; more.hidden = true;
    body.inert = true;
    status.textContent = 'Loading settings…';
    try {
      if (selectedSection === 'models') await renderRoles(current, forceRoles);
      if (current !== epoch) return;
      const result = await api.listSettings({ scope, query, section: selectedSection });
      if (current !== epoch) return;
      if (result?.status !== 'ok' || !Array.isArray(result.items)) { status.textContent = 'Settings are unavailable for this scope.'; return; }
      const seen = new Set();
      for (const item of result.items) {
        renderItem(item);
        if (typeof item?.id === 'string') seen.add(item.id);
      }
      body.inert = false;
      if (changedView) {
        for (const [id, node] of renderedSettings) if (!seen.has(id)) {
          node.remove(); renderedSettings.delete(id);
          renderedItems.delete(id);
        }
        renderedScopeKey = dataKey;
      }
      shown = result.items.length;
      cursor = result.nextCursor;
      more.hidden = !cursor;
      status.textContent = `${shown} of ${result.total ?? shown} settings`;
    } catch { if (current === epoch) status.textContent = 'Could not load settings. Retry by changing the search or scope.'; }
    finally {
      busy = false;
      if (pendingReload) { pendingReload = false; queueMicrotask(load); }
    }
  }
  more.addEventListener('click', async () => {
    if (busy || !cursor) return;
    const expected = { scope, query, section: selectedSection, cursor };
    const pageEpoch = epoch;
    busy = true; more.disabled = true;
    try {
      const result = await api.listSettings(expected);
      if (pageEpoch !== epoch || expected.scope !== scope || expected.query !== query || expected.section !== selectedSection) {
        pendingReload = true; return;
      }
      if (result?.status !== 'ok' || !Array.isArray(result.items)) {
        status.textContent = 'This page changed. Search again to refresh settings.';
        cursor = undefined; more.hidden = true; return;
      }
      for (const item of result.items) renderItem(item);
      shown += result.items.length;
      cursor = result.nextCursor;
      more.hidden = !cursor;
      status.textContent = `${shown} of ${result.total ?? shown} settings`;
    } catch { if (pageEpoch === epoch) status.textContent = 'Could not load more settings. Retry this page.'; }
    finally { busy = false; more.disabled = false; if (pendingReload) { pendingReload = false; void load(); } }
  });
  function createRoleControl(role) {
    const wrap = document.createElement('fieldset');
    const legend = text('legend', role[0].toUpperCase() + role.slice(1));
    const source = text('small', '');
    const search = document.createElement('input'); search.type = 'search'; search.placeholder = 'Search eligible models';
    search.setAttribute('aria-label', `${role} model search`);
    const select = document.createElement('select'); select.setAttribute('aria-label', `${role} model`);
    const effective = text('small', '');
    const save = text('button', 'Apply'); save.type = 'button'; save.disabled = true;
    wrap.append(legend, source, search, select, effective, save);
    const control = { wrap, source, search, select, effective, save, result: null, scope: null, baseResult: null };
    search.addEventListener('input', () => {
      clearTimeout(control.searchTimer);
      const query = search.value.trim();
      if (!query) {
        if (control.baseResult) updateRoleControl(control, control.baseResult, scope);
        return;
      }
      control.searchTimer = setTimeout(() => void searchRoleChoices(role, control, query), 160);
    });
    save.addEventListener('click', async () => {
      if (!control.result || control.result.writable !== true || control.scope !== scope ||
          typeof control.result.token !== 'string') return;
      const expectedScope = scope;
      save.disabled = true;
      rolesStatus.textContent = `Saving ${role} model…`;
      try {
        const saved = await api.setRole({
          scope: expectedScope, role, token: control.result.token, selection: { value: select.value },
        });
        if (expectedScope !== scope) return;
        if (saved?.status === 'saved') {
          rolesStatus.textContent = 'Saved.';
          roleScope = undefined;
          await renderRoles(epoch, true);
        } else rolesStatus.textContent = saved?.status === 'conflict' ?
          'This role changed elsewhere. Refresh before applying.' : 'This role could not be changed.';
      } catch { if (expectedScope === scope) rolesStatus.textContent = 'This role could not be changed.'; }
    });
    roleControls.set(role, control);
    return control;
  }
  async function searchRoleChoices(role, control, query) {
    const currentScope = scope, generation = epoch;
    try {
      const result = await api.roleChoices({ scope: currentScope, role, query });
      if (generation !== epoch || currentScope !== scope) return;
      if (result?.status === 'too-large') {
        rolesStatus.textContent = result.message || 'Too many models matched. Refine the search.';
      } else if (result?.status === 'ok' && Array.isArray(result.choices)) {
        updateRoleControl(control, result, currentScope, query);
        rolesStatus.textContent = `Showing eligible models matching “${query}”.`;
      } else rolesStatus.textContent = 'Could not search eligible models.';
    } catch {
      if (generation === epoch && currentScope === scope) rolesStatus.textContent = 'Could not search eligible models.';
    }
  }
  const resolvedLabel = value => typeof value === 'string' ? value :
    value && typeof value === 'object' && typeof value.provider === 'string' && typeof value.id === 'string'
      ? `${value.provider}/${value.id}` : '';
  function updateRoleControl(control, result, currentScope, query = '') {
    if (!query) control.baseResult = result;
    control.result = result;
    control.scope = currentScope;
    const choices = result.choices;
    const current = result.value == null ? '' : String(result.value);
    const resolved = resolvedLabel(result.resolvedValue);
    const assigned = result.assignmentPresent === true;
    control.source.textContent = result.storage === 'project'
      ? assigned ? 'This project assignment' : `Inherits profile default${resolved ? ` · ${resolved}` : ''}`
      : assigned ? 'Selected profile assignment' : `OMP default${resolved ? ` · ${resolved}` : ''}`;
    control.select.replaceChildren();
    const empty = document.createElement('option'); empty.value = '';
    empty.textContent = result.storage === 'project' ? 'Inherit profile default' : 'Clear assignment';
    control.select.append(empty);
    for (const choice of choices) {
      const option = document.createElement('option');
      option.value = String(choice.value); option.textContent = choice.label; option.disabled = choice.disabled === true;
      control.select.append(option);
    }
    if (current && !choices.some(choice => String(choice.value) === current)) {
      const missing = document.createElement('option'); missing.value = current;
      missing.textContent = query ? `Current · outside this search: ${current}` : `Current · unavailable: ${current}`;
      missing.disabled = true; control.select.append(missing);
    }
    control.select.value = current;
    const allChoices = control.baseResult?.choices || choices;
    const resolvedAvailable = !resolved || allChoices.some(choice => String(choice.value) === resolved);
    control.effective.textContent = resolved ? `Effective OMP model: ${resolved}${resolvedAvailable ? '' : ' · unavailable in current catalog'}` :
      'Effective model follows OMP defaults.';
    control.search.disabled = result.writable !== true;
    control.select.disabled = result.writable !== true;
    control.save.disabled = result.writable !== true || typeof result.token !== 'string';
  }
  async function renderRoles(generation, force = false) {
    if (roleLoading) { roleReloadPending = true; return; }
    const currentScope = scope;
    if (!force && roleScope === currentScope) return;
    roleLoading = true;
    roleRows.setAttribute('aria-busy', 'true');
    rolesStatus.textContent = 'Loading OMP model roles…';
    for (const control of roleControls.values()) {
      control.search.disabled = true; control.select.disabled = true; control.save.disabled = true;
    }
    try {
      const listed = await api.knownRoles?.({ scope: currentScope });
      if (generation !== epoch || currentScope !== scope) return;
      if (listed?.status !== 'ok' || !Array.isArray(listed.roles)) {
        roleScope = undefined;
        rolesStatus.textContent = 'Model roles are unavailable for this scope.';
        return;
      }
      const roleIds = listed.roles.filter(role => typeof role === 'string');
      const previousIds = [...roleControls.keys()];
      const orderChanged = previousIds.length !== roleIds.length || roleIds.some((role, index) => role !== previousIds[index]);
      for (const role of previousIds) if (!roleIds.includes(role)) {
        roleControls.get(role).wrap.remove(); roleControls.delete(role);
      }
      for (const role of roleIds) if (!roleControls.has(role)) createRoleControl(role);
      if (orderChanged) roleRows.replaceChildren(...roleIds.map(role => roleControls.get(role).wrap));
      const results = listed.roleChoices && typeof listed.roleChoices === 'object' ? listed.roleChoices : {};
      let failed = false;
      for (const role of roleIds) {
        const result = results[role], control = roleControls.get(role);
        if (result?.status !== undefined && result.status !== 'ok' ||
            !result || !Array.isArray(result.choices)) {
          failed = true; control.search.disabled = listed.writable !== true;
          control.select.disabled = true; control.save.disabled = true; continue;
        }
        updateRoleControl(control, result, currentScope);
      }
      roleScope = currentScope;
      rolesStatus.textContent = listed.writable === false
        ? 'Connect to the selected OMP session to browse eligible models. Configured role values are shown read-only.'
        : listed.oversized ? 'This model catalog is large. Search within a role to find eligible models.'
          : failed ? 'Some model roles could not be loaded; search a role or change the scope to retry.'
            : 'Eligible choices and effective values come from OMP’s current model catalog.';
    } finally {
      roleLoading = false;
      roleRows.removeAttribute('aria-busy');
      if (roleReloadPending) {
        roleReloadPending = false;
        queueMicrotask(() => void renderRoles(epoch, true));
      }
    }
  }
  function renderItem(item) {
    if (!item || typeof item.id !== 'string' || typeof item.label !== 'string' || typeof item.token !== 'string') return;
    const signature = JSON.stringify([settingsScopeKey, scope, item.present, item.persistedValue, item.value, item.writable, item.configured, item.provenance, item.writeScope, item.applies, item.choices, item.label, item.description, item.unavailableReason]);
    const existing = renderedSettings.get(item.id);
    if (existing && existing.dataset.signature === signature) {
      const currentItem = renderedItems.get(item.id);
      if (currentItem) Object.assign(currentItem, item);
      else renderedItems.set(item.id, item);
      existing.dataset.token = item.token;
      return;
    }
    const fieldset = document.createElement('fieldset'); fieldset.dataset.token = item.token; fieldset.dataset.id = item.id;
    fieldset.dataset.signature = signature;
    fieldset.append(text('legend', item.label)); if (item.description) fieldset.append(text('p', item.description));
    const provenance = typeof item.provenance === 'string' ? item.provenance : item.provenance?.label || item.provenance?.kind || 'Configured';
    if (item.provenance) fieldset.append(text('small', `${provenance} · ${item.writeScope || 'read-only'}`));
    if (item.applies) fieldset.append(text('small', item.applies));
    if (item.unavailableReason) fieldset.append(text('small', item.unavailableReason));
    if (item.sensitive) {
      fieldset.append(text('p', item.configured ? 'Configured' : 'Not configured'));
      const open = text('button', 'Open isolated editor'); open.type = 'button';
      open.disabled = item.writable !== true || typeof api.openSecretEditor !== 'function';
      open.addEventListener('click', async () => {
        status.textContent = 'Opening the one-setting secret editor…';
        try { await api.openSecretEditor({ scope, token: item.token, label: item.label, configured: item.configured, keys: item.secretKeys || [] }); await load(); }
        catch { status.textContent = 'The isolated secret editor is unavailable.'; }
      });
      fieldset.append(open);
      if (open.disabled) fieldset.append(text('small', 'Credentials are available only through OMP’s isolated one-setting editor.'));
      if (existing) existing.replaceWith(fieldset); else body.append(fieldset);
      renderedSettings.set(item.id, fieldset);
      renderedItems.set(item.id, item);
      return;
    }
    const target = item.present ? item.persistedValue : item.value;
    const confirmation = /(?:approval|trust|credential|secret|recipient|sharing|network|mcp|bash\\.patterns|toolInterceptor|provider|auth\\.)/i.test(item.id);
    let consent;
    if (confirmation) {
      const label = document.createElement('label'); consent = document.createElement('input'); consent.type = 'checkbox'; consent.disabled = item.writable !== true;
      label.append(consent, document.createTextNode(` I understand this changes ${item.writeScope || 'the selected layer'} and may affect security, commands, or data recipients.`)); fieldset.append(label);
    }
    const button = (caption, onClick) => {
      const save = text('button', caption); save.type = 'button'; save.disabled = item.writable !== true || (confirmation && !consent.checked);
      consent?.addEventListener('change', () => { save.disabled = item.writable !== true || !consent.checked; });
      save.addEventListener('click', onClick); fieldset.append(save);
    };
    if (item.type === 'boolean') {
      const label = document.createElement('label'), input = document.createElement('input'); input.type = 'checkbox'; input.checked = target === true; input.disabled = item.writable !== true;
      label.append(input, document.createTextNode(' Enabled')); fieldset.append(label);
      button('Apply', () => apply(item, { kind: 'set', value: input.checked }));
    } else if (Array.isArray(item.choices) && item.type !== 'array') {
      const select = document.createElement('select'); select.setAttribute('aria-label', item.label);
      const inherit = document.createElement('option'); inherit.value = ''; inherit.textContent = 'Unset / inherit'; select.append(inherit);
      for (const choice of item.choices) { const option = document.createElement('option'); option.value = String(choice.value); option.textContent = choice.label; option.disabled = choice.disabled === true; select.append(option); }
      const current = target == null ? '' : String(target);
      if (current && !item.choices.some(choice => String(choice.value) === current)) { const missing = document.createElement('option'); missing.value = current; missing.textContent = `Current · unavailable: ${current}`; missing.disabled = true; select.append(missing); }
      select.value = current; select.disabled = item.writable !== true; fieldset.append(select);
      button('Apply', () => {
        if (select.value === '') return apply(item, { kind: 'unset' });
        const choice = item.choices.find(option => String(option.value) === select.value);
        if (choice) void apply(item, { kind: 'set', value: choice.value });
      });
    } else if (item.type === 'number') {
      const input = document.createElement('input'); input.type = 'number'; input.value = target == null ? '' : String(target); input.min = item.minimum ?? ''; input.max = item.maximum ?? ''; input.step = item.step ?? '1'; input.disabled = item.writable !== true; input.setAttribute('aria-label', item.label); fieldset.append(input);
      button('Apply', () => { if (input.value.trim() === '' || !Number.isFinite(Number(input.value))) { status.textContent = 'Enter a finite number.'; return; } void apply(item, { kind: 'set', value: Number(input.value) }); });
    } else if (item.type === 'string') {
      const input = document.createElement('textarea'); input.value = target == null ? '' : String(target); input.disabled = item.writable !== true; input.setAttribute('aria-label', item.label); fieldset.append(input);
      button('Apply', () => apply(item, { kind: 'set', value: input.value }));
    } else if (item.type === 'array') {
      const array = Array.isArray(target) ? target : [];
      if (Array.isArray(item.choices)) {
        for (const choice of item.choices) {
          const label = document.createElement('label'), input = document.createElement('input'); input.type = 'checkbox'; input.checked = array.includes(choice.value); input.disabled = item.writable !== true;
          label.append(input, document.createTextNode(` ${choice.label}`)); fieldset.append(label);
          input.addEventListener('change', () => void apply(item, { kind: 'setMember', item: String(choice.value), member: input.checked }));
        }
      } else {
        const input = document.createElement('textarea'); input.value = JSON.stringify(array, null, 2); input.disabled = item.writable !== true; input.setAttribute('aria-label', `${item.label} ordered JSON array`); fieldset.append(input);
        button('Apply ordered array', () => { try { const value = JSON.parse(input.value); if (!Array.isArray(value)) throw new Error(); void apply(item, { kind: 'set', value }); } catch { status.textContent = 'Enter a valid JSON array.'; } });
      }
    } else if (item.type === 'record') {
      const record = item.present && item.persistedValue && typeof item.persistedValue === 'object' && !Array.isArray(item.persistedValue) ? item.persistedValue : {};
      for (const [key, value] of Object.entries(record)) recordEntry(fieldset, item, key, value, false);
      const add = text('button', 'Add entry'); add.type = 'button'; add.disabled = item.writable !== true;
      add.addEventListener('click', () => recordEntry(fieldset, item, '', undefined, true)); fieldset.append(add);
    } else fieldset.append(text('p', item.value == null ? 'Not set' : String(item.value)));
    if (existing) existing.replaceWith(fieldset);
    else body.append(fieldset);
    renderedSettings.set(item.id, fieldset);
    renderedItems.set(item.id, item);
  }
  function recordEntry(fieldset, item, key, value, adding) {
    const row = document.createElement('div'); row.className = 'omp-settings-record-entry';
    const keyInput = document.createElement('input'); keyInput.value = key; keyInput.placeholder = 'Entry key'; keyInput.setAttribute('aria-label', `${item.label} entry key`); keyInput.disabled = item.writable !== true || !adding; row.append(keyInput);
    const valueInput = document.createElement('textarea'); valueInput.value = JSON.stringify(value, null, 2); valueInput.setAttribute('aria-label', `${item.label} entry value as JSON`); valueInput.disabled = item.writable !== true; row.append(valueInput);
    const save = text('button', 'Apply entry'); save.type = 'button'; save.disabled = item.writable !== true;
    save.addEventListener('click', () => { try { const entryValue = JSON.parse(valueInput.value); if (!keyInput.value) throw new Error(); void apply(item, { kind: 'setEntry', key: keyInput.value, value: entryValue }); } catch { status.textContent = 'Enter an entry key and valid JSON value.'; } }); row.append(save);
    if (!adding) { const remove = text('button', 'Remove'); remove.type = 'button'; remove.disabled = item.writable !== true; remove.addEventListener('click', () => apply(item, { kind: 'setEntry', key, value: undefined })); row.append(remove); }
    fieldset.append(row);
  }
  async function apply(item, edit) {
    if (body.inert) return;
    body.inert = true;
    status.textContent = 'Saving…';
    try {
      const result = await api.applySetting({ scope, token: item.token, edit });
      const issue = result?.status === 'saved' || result?.status === 'canceled' ? '' :
        result?.status === 'conflict' ? 'This setting changed elsewhere. Review the refreshed value.' : 'This setting could not be changed.';
      await load();
      if (issue) status.textContent = issue;
    } catch { body.inert = false; status.textContent = 'This setting could not be changed.'; }
  }
  void load();
  function openSection(section, nextScopeKey = settingsScopeKey) {
    const nextKey = String(nextScopeKey ?? '');
    if (nextKey !== settingsScopeKey) {
      settingsScopeKey = nextKey; roleScope = undefined; scope = 'global'; scopeSelect.value = scope;
      disableSettingsControls();
      query = ''; filter.value = ''; clearTimeout(searchTimer);
      for (const control of roleControls.values()) {
        clearTimeout(control.searchTimer); control.dirty = false; control.search.value = '';
        control.result = null; control.baseResult = null;
        control.search.disabled = true; control.select.disabled = true; control.save.disabled = true;
      }
    }
    selectedSection = sections.some(([id]) => id === section) ? section : 'all';
    roles.hidden = selectedSection !== 'models';
    for (const item of nav.children) item.setAttribute('aria-pressed', String(item.dataset.section === selectedSection));
    invalidate();
    return load(true);
  }
  return Object.freeze({
    element: root, refresh() { roleScope = undefined; return load(true); }, openSection,
    close: onClose, focus() { filter.focus(); },
  });
};
