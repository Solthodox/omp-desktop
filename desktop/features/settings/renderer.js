'use strict';

window.createSettingsPage = function createSettingsPage({
  api, container, onClose = () => {}, onSelectSection = null, initialSection = 'all', initialScopeKey = '',
  settingsManifest = [], mode = 'full', workspacePanel = null, archivePanel = null, assistantControls = null,
}) {
  if (!api || !container) throw new TypeError('Settings page requires an API and container.');
  const isModelsModal = mode === 'models';
  let scope = 'global', query = '', busy = false, pendingReload = false, cursor, shown = 0, epoch = 0;
  let roleScope, roleLoading = false, roleReloadPending = false, settingsScopeKey = String(initialScopeKey);
  let renderedScopeKey = '';
  const renderedSettings = new Map();
  const renderedItems = new Map();
  const roleControls = new Map();

  const text = (tag, value, cls) => {
    const el = document.createElement(tag);
    el.textContent = value ?? '';
    if (cls) el.className = cls;
    return el;
  };
  const svgIcon = (id, cls = 'icon') => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', cls);
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#i-${id}`);
    svg.append(use);
    return svg;
  };
  const makeSwitch = (id, checked, disabled, ariaLabel) => {
    const label = document.createElement('label');
    label.className = 'omp-switch';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    input.className = 'omp-switch-input';
    if (id) input.id = id;
    input.checked = Boolean(checked);
    input.disabled = Boolean(disabled);
    if (ariaLabel) input.setAttribute('aria-label', ariaLabel);
    const track = document.createElement('span');
    track.className = 'omp-switch-track';
    track.setAttribute('aria-hidden', 'true');
    label.append(input, track);
    return { label, input };
  };

  const ROLE_STYLES = {
    default: { icon: 'model', color: 'hsl(215 38% 68%)' },
    smol: { icon: 'bolt', color: 'hsl(38 50% 68%)' },
    slow: { icon: 'clock', color: 'hsl(268 36% 72%)' },
    vision: { icon: 'eye', color: 'hsl(198 40% 68%)' },
    plan: { icon: 'plan', color: 'hsl(148 32% 64%)' },
    task: { icon: 'layers', color: 'hsl(214 42% 70%)' },
    commit: { icon: 'git', color: 'hsl(330 36% 70%)' },
    advisor: { icon: 'advisor', color: 'hsl(174 32% 62%)' },
    explore: { icon: 'search', color: 'hsl(92 32% 64%)' },
    oracle: { icon: 'shield', color: 'hsl(288 34% 72%)' },
  };
  const roleStyleFor = role => {
    const key = String(role || '').toLowerCase();
    if (ROLE_STYLES[key]) return ROLE_STYLES[key];
    let hash = 0;
    for (const ch of key) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    return { icon: 'skill', color: `hsl(${hash % 360} 34% 68%)` };
  };

  const root = document.createElement('section');
  root.className = isModelsModal ? 'omp-settings-page omp-settings-modal' : 'omp-settings-page omp-settings-full';
  root.setAttribute('aria-label', isModelsModal ? 'Models and subagents' : 'OMP settings');

  const CATEGORY_PREFIXES = {
    general: new Set(['startup', 'update', 'session', 'autoResume', 'title', 'recap', 'power', 'telemetry', 'workspace', 'archive', 'gc', 'share', 'collab', 'usage', 'features', 'marketplace', 'spotlight', 'error']),
    display: new Set(['theme', 'display', 'tui', 'composer', 'statusLine', 'symbolPreset', 'colorBlindMode', 'images', 'input', 'paste', 'spelling', 'emojiAutocomplete', 'autocompleteMaxVisible', 'showHardwareCursor', 'treeFilterMode', 'doubleEscapeAction', 'magicKeywords', 'completion']),
    agent: new Set(['defaultThinkingLevel', 'hideThinkingBlock', 'expandThinkingBlocks', 'proseOnlyThinking', 'omitThinking', 'thinkingProgressUpdates', 'externalThinking', 'thinkingBudgets', 'model', 'models', 'providers', 'provider', 'advisor', 'steeringMode', 'followUpMode', 'interruptMode', 'plan', 'goal', 'personality', 'retry', 'tier', 'stream', 'temperature', 'topP', 'topK', 'minP', 'presencePenalty', 'repetitionPenalty', 'textVerbosity', 'tts', 'speech', 'stt', 'speechgen', 'generate_image', 'live', 'ask', 'btw', 'loop', 'skillful', 'encourageEdits', 'inlineToolDescriptors', 'includeModelInPrompt', 'systemPromptTemplates', 'includeWorkspaceTree']),
    tools: new Set(['tools', 'bash', 'bashInterceptor', 'shellPath', 'shellCommandPrefix', 'shellMinimizer', 'edit', 'read', 'readLineNumbers', 'grep', 'astGrep', 'astEdit', 'find', 'glob', 'lsp', 'python', 'eval', 'git', 'commit', 'checkpoint', 'worktree', 'task', 'todo', 'tasks', 'async', 'wait', 'dev', 'ssh', 'computer', 'launch', 'fetch', 'github', 'gitlab', 'web_search', 'exa', 'searxng', 'terminal', 'pty', 'out', 'act', 'debug', 'disassembler', 'ida', 'ghidra', 'binja']),
    memory: new Set(['compaction', 'snapcompact', 'memory', 'memories', 'mnemopi', 'hindsight', 'autolearn', 'sharpshooter', 'ttsr', 'contextFiles', 'contextPromotion', 'extendedContext', 'branchSummary', 'prewalk']),
    security: new Set(['auth', 'security', 'secrets', 'vault', 'toolInterceptor', 'isolation', 'ovnfs', 'ratchet', 'disabledProviders', 'enabledModels']),
    skills: new Set(['skills', 'extensions', 'disabledExtensions', 'commands', 'extensionHandlers', 'extensionRenderers']),
    mcp: new Set(['mcp']),
    dictation: new Set(['stt']),
  };
  const matchesCategory = (section, id) => {
    if (section === 'all') return true;
    const set = CATEGORY_PREFIXES[section];
    if (!set || typeof id !== 'string') return false;
    return set.has(id.split('.')[0]);
  };
  const isSettingsListSection = section => section === 'all' || Boolean(CATEGORY_PREFIXES[section]);
  const computerUseAvailable = typeof api.computerUseStatus === 'function' &&
    typeof api.checkComputerUse === 'function' && typeof api.setComputerUseEnabled === 'function' &&
    typeof api.stopComputerUse === 'function' && typeof window.createComputerUseSettingsCard === 'function';
  const assistantAvailable = typeof api.codexDotStatus === 'function' &&
    typeof api.codexDotSetEnabled === 'function' && typeof window.createAssistantSettingsCard === 'function';
  const providersAvailable = typeof api.providersList === 'function' &&
    typeof window.createProvidersSettingsCard === 'function';

  const navGroups = isModelsModal ? [] : [
    {
      label: 'General',
      items: [
        ['general', 'General', 'settings'],
        ['display', 'Appearance & UI', 'eye'],
        ...(workspacePanel ? [['workspace', 'Workspace & CLI', 'folder']] : []),
      ],
    },
    {
      label: 'Agent & Runtime',
      items: [
        ...(providersAvailable ? [['providers', 'Providers', 'key']] : []),
        ['agent', 'Agent & Thinking', 'model'],
        ['tools', 'Tools & Shell', 'terminal'],
        ['memory', 'Memory & Context', 'layers'],
        ['security', 'Security & Auth', 'shield'],
      ],
    },
    {
      label: 'Integrations',
      items: [
        ['browser', 'Browser', 'globe'],
        ['dictation', 'Speech to text', 'mic'],
        ['live-assistant', 'Live assistant', 'mic'],
        ...(assistantAvailable ? [['ai-assistant', 'AI Assistant', 'dot']] : []),
        ...(computerUseAvailable ? [['computer-use', 'Computer Use', 'computer']] : []),
        ['skills', 'Skills', 'skill'],
        ['mcp', 'MCP Servers', 'mcp'],
      ],
    },
    {
      label: 'Library',
      items: [
        ['all', 'All settings', 'search'],
        ...(archivePanel ? [['archived', 'Archived chats', 'archive']] : []),
      ],
    },
  ];
  const validSections = isModelsModal
    ? ['models']
    : navGroups.flatMap(g => g.items.map(([id]) => id));
  let selectedSection = validSections.includes(initialSection) ? initialSection : validSections[0];

  const sectionTitles = {
    general: 'General',
    display: 'Appearance & UI',
    workspace: 'Workspace & CLI',
    agent: 'Agent & Thinking',
    tools: 'Tools & Shell',
    memory: 'Memory & Context',
    security: 'Security & Auth',
    browser: 'Browser',
    dictation: 'Speech to text',
    'live-assistant': 'Live assistant',
    'ai-assistant': 'AI Assistant',
    'computer-use': 'Computer Use',
    providers: 'Providers',
    skills: 'Skills',
    mcp: 'MCP Servers',
    all: 'All settings',
    models: 'Models & subagents',
    archived: 'Archived chats',
  };

  // Controls shared across views
  const filter = document.createElement('input');
  filter.type = 'search';
  filter.placeholder = 'Search settings…';
  filter.setAttribute('aria-label', 'Search settings');
  filter.className = 'omp-settings-search';

  const scopeSelect = document.createElement('select');
  scopeSelect.setAttribute('aria-label', 'Settings scope');
  scopeSelect.className = 'omp-settings-scope';
  for (const [value, label] of [['global', 'Selected profile · global layer'], ['project', 'This project']]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    scopeSelect.append(option);
  }

  const status = text('p', '', 'omp-settings-status');
  status.setAttribute('role', 'status');
  const body = document.createElement('div');
  body.className = 'omp-settings-content';

  // Roles section (used in compact Models modal)
  const roles = document.createElement('div');
  roles.className = 'omp-settings-roles';
  roles.hidden = selectedSection !== 'models';
  const rolesStatus = text('p', 'Connect to the selected OMP session to browse eligible role models.', 'omp-settings-roles-status');
  rolesStatus.setAttribute('role', 'status');
  const roleRows = document.createElement('div');
  roleRows.className = 'omp-settings-role-rows';
  roles.append(rolesStatus, roleRows);

  // Workspace & CLI host container
  const workspaceHost = document.createElement('div');
  workspaceHost.className = 'omp-settings-workspace-host';
  if (workspacePanel) workspaceHost.append(workspacePanel);

  // Archive host container
  const archiveHost = document.createElement('div');
  archiveHost.className = 'omp-settings-archive-host';
  if (archivePanel) archiveHost.append(archivePanel);

  // Skills roster card (shown at top of Skills section)
  const skillsCard = document.createElement('section');
  skillsCard.className = 'omp-settings-roster-card';
  skillsCard.hidden = true;
  const skillsHead = document.createElement('div');
  skillsHead.className = 'omp-settings-roster-head';
  skillsHead.append(text('h3', 'Installed OMP skills', 'omp-settings-group-label'));
  const skillsRefresh = text('button', 'Refresh');
  skillsRefresh.type = 'button';
  skillsHead.append(skillsRefresh);
  const skillsStatus = text('p', 'Loading installed skills…', 'omp-settings-status');
  const skillsList = document.createElement('div');
  skillsList.className = 'omp-settings-card';
  skillsCard.append(skillsHead, skillsStatus, skillsList);

  async function loadSkillsRoster() {
    if (typeof api.listSkills !== 'function') {
      skillsStatus.textContent = 'Skill discovery is unavailable in this scope.';
      skillsList.replaceChildren();
      return;
    }
    skillsStatus.textContent = 'Loading installed skills…';
    try {
      const res = await api.listSkills();
      const items = Array.isArray(res?.skills) ? res.skills : [];
      skillsList.replaceChildren();
      if (!items.length) {
        skillsStatus.textContent = res?.status === 'ready' ? 'No installed skills found for this profile/project.' : (res?.message || 'Could not inspect installed skills.');
        return;
      }
      skillsStatus.textContent = `${items.length} installed ${items.length === 1 ? 'skill' : 'skills'}`;
      for (const s of items) {
        const row = document.createElement('div');
        row.className = 'omp-settings-card-row';
        const copy = document.createElement('div');
        copy.className = 'omp-settings-card-copy';
        copy.append(text('strong', s.name || 'Unnamed skill'), text('p', s.description || 'Installed OMP skill'));
        const badge = text('span', `/skill:${s.name}`, 'omp-roster-pill');
        row.append(copy, badge);
        skillsList.append(row);
      }
    } catch {
      skillsStatus.textContent = 'Could not load installed skills.';
    }
  }
  skillsRefresh.addEventListener('click', () => void loadSkillsRoster());

  // MCP servers roster card (shown at top of MCP section)
  const mcpCard = document.createElement('section');
  mcpCard.className = 'omp-settings-roster-card';
  mcpCard.hidden = true;
  const mcpHead = document.createElement('div');
  mcpHead.className = 'omp-settings-roster-head';
  mcpHead.append(text('h3', 'Connected MCP servers', 'omp-settings-group-label'));
  const mcpRefresh = text('button', 'Refresh');
  mcpRefresh.type = 'button';
  mcpHead.append(mcpRefresh);
  const mcpStatus = text('p', 'Connect to a chat to inspect live MCP servers.', 'omp-settings-status');
  const mcpList = document.createElement('div');
  mcpList.className = 'omp-settings-card';
  mcpCard.append(mcpHead, mcpStatus, mcpList);

  async function loadMcpRoster() {
    if (typeof api.listMcp !== 'function') {
      mcpStatus.textContent = 'MCP status is unavailable.';
      mcpList.replaceChildren();
      return;
    }
    mcpStatus.textContent = 'Checking MCP servers…';
    try {
      const res = await api.listMcp();
      mcpList.replaceChildren();
      if (res?.status !== 'ready') {
        mcpStatus.textContent = res?.message || 'Open or connect a chat to inspect live MCP server connections.';
        return;
      }
      const servers = Array.isArray(res.servers) ? res.servers : [];
      if (!servers.length) {
        mcpStatus.textContent = 'No MCP servers configured or connected for this chat.';
        return;
      }
      mcpStatus.textContent = `${servers.length} MCP ${servers.length === 1 ? 'server' : 'servers'}`;
      for (const srv of servers) {
        const row = document.createElement('div');
        row.className = 'omp-settings-card-row';
        const copy = document.createElement('div');
        copy.className = 'omp-settings-card-copy';
        copy.append(text('strong', srv.name || 'MCP server'), text('p', srv.error || srv.transport || 'Configured MCP integration'));
        const badge = text('span', srv.status || 'connected', 'omp-roster-pill');
        row.append(copy, badge);
        mcpList.append(row);
      }
    } catch {
      mcpStatus.textContent = 'Could not check MCP servers.';
    }
  }
  mcpRefresh.addEventListener('click', () => void loadMcpRoster());

  // Browser settings card (polished with toggle switches)
  const browserCard = document.createElement('section');
  browserCard.className = 'omp-settings-browser-card';

  const makeToggleRow = (id, titleText, descText, initialChecked = false) => {
    const row = document.createElement('div');
    row.className = 'omp-settings-card-row';
    const copy = document.createElement('div');
    copy.className = 'omp-settings-card-copy';
    copy.append(text('strong', titleText), text('p', descText));
    const sw = makeSwitch(id, initialChecked, true, titleText);
    row.append(copy, sw.label);
    return { row, toggle: sw.input };
  };
  const makeSelectRow = (id, titleText, descText, options) => {
    const row = document.createElement('div');
    row.className = 'omp-settings-card-row';
    const copy = document.createElement('div');
    copy.className = 'omp-settings-card-copy';
    copy.append(text('strong', titleText), text('p', descText));
    const select = document.createElement('select');
    select.id = id;
    select.setAttribute('aria-label', titleText);
    select.disabled = true;
    for (const [value, label] of options) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label;
      select.append(opt);
    }
    row.append(copy, select);
    return { row, select };
  };

  const browserUseRow = makeToggleRow(
    'settings-browser-use-toggle',
    'Enable Browser Use',
    'Installs the browser-use skill and native desktop_browser tool so OMP can see, screenshot, and interact with the embedded Browser tab.',
    false,
  );
  const browserToggle = browserUseRow.toggle;
  const browserStatus = text('p', 'Checking OMP profile…', 'omp-settings-inline-status');
  browserStatus.id = 'settings-browser-use-status';
  browserStatus.setAttribute('role', 'status');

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
  const persistRow = makeToggleRow(
    'settings-browser-persist-toggle',
    'Persist cookies & logins',
    'Keep embedded browser cookies and sessions across restarts in an isolated profile.',
    true,
  );
  const persistToggle = persistRow.toggle;

  const dataDetails = document.createElement('details');
  dataDetails.className = 'omp-settings-browser-data';
  const dataSummary = document.createElement('summary');
  const dataSummaryCopy = document.createElement('div');
  dataSummaryCopy.className = 'omp-settings-card-copy';
  dataSummaryCopy.append(text('strong', 'Browsing data'), text('p', 'Clear cookies, site data, and cache for the embedded browser'));
  const clearAllBtn = text('button', 'Clear all');
  clearAllBtn.id = 'settings-browser-clear-data';
  clearAllBtn.type = 'button';
  dataSummary.append(dataSummaryCopy, clearAllBtn);
  const dataList = document.createElement('div');
  dataList.className = 'omp-settings-browser-data-list';
  const dataActions = [
    ['cookies', 'Cookies', 'Clear cookies'],
    ['site-data', 'Site data', 'Clear site data'],
    ['cache', 'Cached images & files', 'Clear cache'],
  ].map(([kind, label, btnLabel]) => {
    const r = document.createElement('div');
    r.className = 'omp-settings-browser-subrow';
    const b = text('button', btnLabel);
    b.type = 'button';
    b.dataset.clearKind = kind;
    r.append(text('span', label), b);
    dataList.append(r);
    return b;
  });
  dataDetails.append(dataSummary, dataList);

  const persistStatus = text('p', 'Cookies and logins persist across restarts in an isolated embedded browser profile.', 'omp-settings-inline-status');
  persistStatus.id = 'settings-browser-persist-status';
  persistStatus.setAttribute('role', 'status');

  const agentCard = document.createElement('div');
  agentCard.className = 'omp-settings-card';
  agentCard.append(browserUseRow.row, browserStatus);
  const routingCard = document.createElement('div');
  routingCard.className = 'omp-settings-card';
  routingCard.append(webTarget.row, localTarget.row, screenshotMode.row, approvalMode.row);
  const privacyCard = document.createElement('div');
  privacyCard.className = 'omp-settings-card';
  privacyCard.append(persistRow.row, dataDetails, persistStatus);

  browserCard.append(
    text('h3', 'Agent integration', 'omp-settings-group-label'), agentCard,
    text('h3', 'Links & controls', 'omp-settings-group-label'), routingCard,
    text('h3', 'Sessions & privacy', 'omp-settings-group-label'), privacyCard,
  );
  const dictationCard = document.createElement('section');
  dictationCard.className = 'omp-settings-roster-card';
  dictationCard.dataset.testid = 'dictation-card';
  const dictationStatus = text('p', '', 'omp-settings-inline-status');
  dictationStatus.setAttribute('role', 'status');
  const dictationSelect = document.createElement('select');
  dictationSelect.setAttribute('aria-label', 'Dictation provider and model');
  const dictationSave = text('button', 'Use this model');
  dictationSave.type = 'button';
  const dictationRefresh = text('button', 'Recheck');
  dictationRefresh.type = 'button';
  const codexStatus = text('p', 'Codex Desktop dictation: checking the Codex sign-in…');
  const setup = document.createElement('details');
  const setupBody = text('pre', '');
  setup.append(text('summary', 'Set up the free OpenRouter model'), setupBody);
  const settingsHelp = text('p', 'Local transcription processes audio on this computer when OMP uses a local model. For missing model files, run omp setup speech in the active profile. OMP may fall back; Desktop cannot verify the actual route, and cloud transcription sends audio off-device. Dictation never sends your message.');
  dictationCard.append(text('h3', 'Provider and model'), settingsHelp, dictationSelect, dictationSave,
    dictationRefresh, dictationStatus, codexStatus, setup);
  let dictationToken, dictationLoad = 0;
  const statusLabel = {
    'cached': 'downloaded', 'not-downloaded': 'download required', 'cache-unknown': 'download status unknown',
    'credential-configured': 'configured in OMP; service not tested', 'not-eligible': 'unavailable to this OMP profile',
    'not-listed': 'not listed on the supported OpenRouter route', 'needs-writer': 'connect an OMP writer',
  };
  function resetDictation() {
    dictationLoad++;
    dictationToken = undefined;
    dictationSave.disabled = true;
    dictationSelect.disabled = true;
    dictationSelect.replaceChildren();
    setupBody.textContent = '';
    setup.hidden = true;
  }
  async function loadDictation() {
    resetDictation();
    const serial = dictationLoad, generation = epoch;
    const valid = () => serial === dictationLoad && generation === epoch && selectedSection === 'dictation';
    dictationStatus.textContent = 'Checking the current OMP profile…';
    try {
      const [result, codexLive] = await Promise.all([
        api.roleChoices({ scope, role: 'dictation' }),
        typeof api.codexDictationStatus === 'function'
          ? api.codexDictationStatus().catch(() => ({ available: false, status: 'error', message: 'Could not read Codex sign-in status.' }))
          : Promise.resolve(null),
      ]);
      if (!valid()) return;
      const p = result?.providers;
      if (result?.status !== 'ok' || !Array.isArray(p?.choices)) throw Error();
      const writerActive = p.active === true;
      const current = resolvedLabel(result.resolvedValue);
      const active = writerActive && result.writable && typeof result.token === 'string';
      const codex = codexLive || p.codex || {};
      const codexAvailable = codex.available === true;
      const codexModel = codex.model || 'omp-codex-dictation/codex-dictation';
      const codexChoice = p.choices.find(choice => choice.provider === 'omp-codex-dictation');
      const codexReady = writerActive && codexAvailable && codexChoice?.selectable === true;
      let codexHeadline, codexDetail, codexSuffix;
      const codexUnavailableSuffix = codex.status === 'expired' ? 'sign-in expired' : codex.status === 'missing' ? 'sign-in required' : 'unavailable';
      if (!writerActive) {
        if (codexAvailable) {
          codexHeadline = 'sign-in found; open a configured-tools chat';
          codexDetail = 'Open a configured-tools chat, then click Recheck to load the experimental bridge into that writer.';
          codexSuffix = 'open a configured-tools chat';
        } else {
          codexHeadline = 'unavailable';
          codexDetail = codex.message || 'Codex Desktop is unavailable.';
          codexSuffix = codexUnavailableSuffix;
        }
      } else if (!codexAvailable) {
        codexHeadline = 'unavailable';
        codexDetail = codex.message || 'Codex Desktop is unavailable.';
        codexSuffix = codexUnavailableSuffix;
      } else if (!codexChoice) {
        codexHeadline = 'unavailable in this writer';
        codexDetail = 'Reconnect this chat so the writer loads the Codex dictation bridge.';
        codexSuffix = 'unavailable';
      } else if (!codexChoice.selectable) {
        codexHeadline = 'sign-in found; model unavailable';
        codexDetail = codex.message || 'This OMP writer did not expose the bridge model.';
        codexSuffix = 'unavailable';
      } else {
        codexHeadline = 'connected (experimental)';
        codexDetail = codex.message || 'Connected through the local bridge.';
        codexSuffix = 'connected (experimental)';
      }
      codexStatus.textContent = 'Codex Desktop dictation: ' + codexHeadline + '. ' + codexDetail;
      setupBody.textContent = p.setup;
      setup.hidden = false;
      let hasCurrent = false;
      for (const choice of p.choices) {
        if (choice.provider === 'omp-codex-dictation') continue;
        const opt = document.createElement('option');
        opt.value = choice.value;
        const label = choice.provider === 'local' ? 'OMP local' : 'OpenRouter';
        opt.textContent = label + ' · ' + choice.value.split('/').slice(1).join('/') + ' · ' + (statusLabel[choice.state] || 'unknown');
        opt.disabled = !choice.selectable;
        opt.selected = choice.value === current;
        hasCurrent ||= opt.selected;
        dictationSelect.append(opt);
      }
      const codexOpt = document.createElement('option');
      codexOpt.value = codexModel;
      codexOpt.textContent = 'Codex Desktop · ' + codexSuffix;
      codexOpt.disabled = !active || !codexReady;
      codexOpt.selected = codexModel === current;
      hasCurrent ||= codexOpt.selected;
      dictationSelect.append(codexOpt);
      if (!hasCurrent) {
        const placeholder = document.createElement('option'); placeholder.value = ''; placeholder.disabled = true;
        placeholder.textContent = current
          ? (writerActive ? 'Current assignment (not eligible here): ' : 'Current assignment (open a configured-tools chat to check): ') + current
          : 'Choose a model';
        dictationSelect.prepend(placeholder); dictationSelect.selectedIndex = 0;
      }
      dictationSelect.disabled = !active;
      dictationSave.disabled = true;
      dictationToken = active ? { token: result.token, scope, current, serial, generation } : undefined;
      dictationStatus.textContent = !writerActive
        ? 'Open a configured-tools chat to load, check, or change the active writer’s dictation model.'
        : !active ? 'This dictation role cannot be changed for the current scope.' :
          'Model storage: ' + (result.storage === 'project' ? 'this project.' : 'selected profile.') +
          ' A configured credential is not a successful transcription.';
    } catch { if (valid()) dictationStatus.textContent = 'Could not read dictation providers. Reconnect the OMP writer and recheck.'; }
  }
  dictationSelect.addEventListener('change', () => {
    dictationSave.disabled = !dictationToken || !dictationSelect.value ||
      dictationSelect.selectedOptions[0]?.disabled || dictationSelect.value === dictationToken.current;
  });
  dictationRefresh.addEventListener('click', () => { void loadDictation(); });
  dictationSave.addEventListener('click', async () => {
    const binding = dictationToken;
    const valid = () => binding && binding.serial === dictationLoad && binding.generation === epoch &&
      binding.scope === scope && selectedSection === 'dictation';
    if (!valid() || !dictationSelect.value || dictationSelect.selectedOptions[0]?.disabled) return;
    const requested = dictationSelect.value;
    dictationToken = undefined;
    dictationSave.disabled = dictationSelect.disabled = true;
    let saved;
    try { saved = await api.setRole({ scope, role: 'dictation', token: binding.token, selection: { value: requested } }); } catch {}
    if (!valid()) return;
    await loadDictation();
    if (selectedSection === 'dictation' && binding.generation === epoch && binding.scope === scope) {
      if (saved?.status === 'saved') {
        dictationStatus.textContent = dictationSelect.value === requested
          ? 'Saved to OMP. Check that speech-to-text is enabled below.'
          : 'Saved to OMP, but the writer resolved a different dictation model. Recheck after reconnecting.';
      } else {
        const option = [...dictationSelect.options].find(item => item.value === requested && !item.disabled);
        if (option) {
          dictationSelect.value = requested;
          dictationSave.disabled = !dictationToken || requested === dictationToken.current;
        }
        dictationStatus.textContent = saved?.status === 'conflict' || saved?.status === 'stale'
          ? 'The profile or role changed. Review the refreshed selection.'
          : saved?.status === 'unsupported' ? 'OMP rejected this model for the dictation role.'
            : `The role was not saved (${saved?.status || 'unavailable'}).`;
      }
    }
  });
  const liveCard = document.createElement('section');
  liveCard.className = 'omp-settings-roster-card live-preferences';
  liveCard.dataset.testid = 'live-preferences';
  const liveSelect = (id, label, options) => {
    const row = document.createElement('label');
    row.htmlFor = id;
    const control = document.createElement('select');
    control.id = id;
    for (const [value, title] of options) {
      const option = text('option', title);
      option.value = value;
      control.append(option);
    }
    row.append(text('span', label), control);
    return { row, control };
  };
  const service = liveSelect('live-preferred-service', 'Voice service for the next call', [
    ['omp', 'OMP Live (default)'], ['gemini', 'Gemini Live · Google'],
  ]);
  const shortcut = liveSelect('live-shortcut', 'Open or fold the bar', [
    ['Ctrl+Space', 'Ctrl+Space'], ['Ctrl+Shift+Space', 'Ctrl+Shift+Space'], ['off', 'Off'],
  ]);
  const wayland = makeSwitch('live-xwayland', false, true, 'Use XWayland for screen ink');
  const waylandRow = text('div', '', 'live-pref-switch');
  waylandRow.append(text('span', 'Use XWayland for screen ink (next launch)'), wayland.label);
  const keyStatus = text('p', 'Checking launch configuration…');
  keyStatus.id = 'live-gemini-key-status';
  keyStatus.setAttribute('role', 'status');
  const saveStatus = text('p', '', 'omp-settings-inline-status');
  saveStatus.setAttribute('role', 'status');
  const details = document.createElement('details');
  details.append(text('summary', 'Set up Gemini Live'),
    text('p', '1. In your browser, open aistudio.google.com/apikey. Sign in, choose or import your Google Cloud project, then create an API key. Review its Gemini API access, quota and billing.'),
    text('p', '2. Quit OMP Desktop completely, including the tray. In Bash, run the command below and enter the key at the hidden prompt. Do not paste it into a command, chat, settings file or shell profile.'),
    text('pre', '( set +x; IFS= read -rs -p "Gemini API key: " OMP_DESKTOP_GEMINI_API_KEY && { printf "\\n"; export OMP_DESKTOP_GEMINI_API_KEY; exec omp-desktop; } )'),
    text('p', '3. Return here and choose Gemini Live. The key is supplied to this launch only. To remove it, fully quit and relaunch without OMP_DESKTOP_GEMINI_API_KEY.'));
  liveCard.append(text('h3', 'Live voice'), service.row,
    text('p', 'OMP Live is the default and uses your OMP configuration. Choosing a service changes future starts, not your chat model or an active call.'),
    keyStatus, details,
    text('p', 'Starting Gemini voice asks permission to send microphone audio to Google. Sharing a display requires a separate confirmation and screen selection; choosing Gemini here grants neither. Delegated spoken tasks may return public task results to Google. Gemini API usage is billed under your Google project, not an OMP or ChatGPT subscription.'),
    text('h3', 'Desktop controls'), shortcut.row, waylandRow, saveStatus);
  const liveControls = [service.control, shortcut.control, wayland.input];
  let liveLoad = 0;
  function lockLiveControls(value) { for (const el of liveControls) el.disabled = value; }
  async function loadLivePrefs(notice = '') {
    const serial = ++liveLoad;
    lockLiveControls(true);
    let prefs;
    try { prefs = await api.readLivePreferences(); } catch { /* fixed status below */ }
    if (serial !== liveLoad || selectedSection !== 'live-assistant') return;
    if (prefs?.status !== 'ready') {
      keyStatus.textContent = 'Live preferences unavailable. Reopen Settings to retry.';
      saveStatus.textContent = '';
      return;
    }
    service.control.value = prefs.preferredVoiceService;
    service.control.options[1].disabled = !prefs.geminiAvailable;
    keyStatus.textContent = prefs.geminiAvailable
      ? 'Gemini key supplied for this launch. Account access and billing are not verified.'
      : 'Gemini unavailable: no key supplied for this launch. OMP Live needs no Gemini key.';
    shortcut.control.value = prefs.shortcut;
    wayland.input.checked = prefs.useXwayland === true;
    saveStatus.textContent = [notice, prefs.shortcutMessage].filter(Boolean).join(' ');
    lockLiveControls(false);
  }
  async function saveLivePref(name, value) {
    if (selectedSection !== 'live-assistant') return;
    ++liveLoad;
    lockLiveControls(true);
    saveStatus.textContent = 'Saving…';
    let result;
    try { result = await api.setLivePreference(name, value); } catch { /* fixed failure */ }
    if (selectedSection === 'live-assistant') await loadLivePrefs(result?.message ||
      (result?.status === 'ready' ? 'Preference updated.' : 'Could not save this preference.'));
  }
  service.control.addEventListener('change', () => void saveLivePref('preferredVoiceService', service.control.value));
  shortcut.control.addEventListener('change', () => void saveLivePref('shortcut', shortcut.control.value));
  wayland.input.addEventListener('change', () => void saveLivePref('useXwayland', wayland.input.checked));
  lockLiveControls(true);

  const providersCard = providersAvailable ? window.createProvidersSettingsCard({ api }) : null;
  if (providersCard) providersCard.element.hidden = true;

  const computerUseCard = computerUseAvailable ? window.createComputerUseSettingsCard({ api }) : null;
  const assistantCard = assistantAvailable
    ? window.createAssistantSettingsCard({
      api,
      makeToggleRow,
      assistantControls,
      onStateChange: state => api.onCodexDotSettingsChange?.(state),
    })
    : null;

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

  const retry = text('button', 'Retry', 'omp-settings-retry');
  retry.type = 'button';
  retry.hidden = true;
  retry.addEventListener('click', () => { invalidate(true); void load(true); });
  function showFailure(result) {
    status.textContent = result?.status === 'stale' ? 'The chat or settings changed. Reload this view.' :
      result?.status === 'too-large' ? 'A setting is too large to display. Narrow your search.' :
      result?.message || 'Could not read the selected OMP profile. Retry when the connection is ready.';
    retry.hidden = false;
  }

  const more = text('button', 'Load more settings', 'omp-settings-more');
  more.type = 'button';
  more.hidden = true;

  // Assemble layout: either Codex-style full-page settings OR compact Models modal
  const sectionTitleEl = text('h2', sectionTitles[selectedSection] || 'Settings', 'omp-settings-title');
  const navButtons = new Map();

  let providersShown = false;
  let assistantShown = false;
  function syncSectionVisibility() {
    sectionTitleEl.textContent = sectionTitles[selectedSection] || 'Settings';
    for (const [id, btn] of navButtons) btn.setAttribute('aria-pressed', String(id === selectedSection));
    const isList = isSettingsListSection(selectedSection);
    const isModels = selectedSection === 'models';
    const isBrowser = selectedSection === 'browser';
    const isAssistant = selectedSection === 'ai-assistant';
    const isComputerUse = selectedSection === 'computer-use';
    const isWorkspace = selectedSection === 'workspace';
    const isArchived = selectedSection === 'archived';
    const isSkills = selectedSection === 'skills';
    const isMcp = selectedSection === 'mcp';
    const isProviders = selectedSection === 'providers';
    roles.hidden = !isModels;
    browserCard.hidden = !isBrowser;
    dictationCard.hidden = selectedSection !== 'dictation';
    liveCard.hidden = selectedSection !== 'live-assistant';
    if (providersCard) {
      providersCard.element.hidden = !isProviders;
      if (!isProviders && providersShown) providersCard.close();
    }
    providersShown = isProviders;
    if (assistantCard) {
      assistantCard.element.hidden = !isAssistant;
      if (assistantShown !== isAssistant) {
        api.onAssistantSettingsVisibility?.(isAssistant);
      }
    }
    assistantShown = isAssistant;
    if (computerUseCard) computerUseCard.element.hidden = !isComputerUse;
    workspaceHost.hidden = !isWorkspace;
    archiveHost.hidden = !isArchived;
    skillsCard.hidden = !isSkills;
    mcpCard.hidden = !isMcp;
    body.hidden = !isList;
    scopeSelect.hidden = !(isList || isModels);
    status.hidden = !isList;
    retry.hidden = true;
    more.hidden = selectedSection !== 'all' || !cursor;
    onSelectSection?.(selectedSection);
  }

  if (isModelsModal) {
    const top = document.createElement('header');
    top.className = 'omp-settings-modal-header';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'omp-settings-modal-title';
    titleWrap.append(svgIcon('model'), sectionTitleEl);
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-button omp-settings-close-x';
    closeBtn.setAttribute('aria-label', 'Close models and subagents');
    closeBtn.title = 'Close';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', onClose);
    top.append(titleWrap, closeBtn);
    const toolbar = document.createElement('div');
    toolbar.className = 'omp-settings-toolbar';
    toolbar.append(scopeSelect);
    root.append(top, toolbar, roles, retry);
  } else {
    const sidebar = document.createElement('aside');
    sidebar.className = 'omp-settings-sidebar';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'omp-settings-back';
    backBtn.append(svgIcon('back'), text('span', 'Back to app'));
    backBtn.addEventListener('click', onClose);

    const searchWrap = document.createElement('div');
    searchWrap.className = 'omp-settings-search-wrap';
    searchWrap.append(svgIcon('search'), filter);

    const nav = document.createElement('nav');
    nav.className = 'omp-settings-nav';
    nav.setAttribute('aria-label', 'Settings sections');
    for (const group of navGroups) {
      nav.append(text('span', group.label, 'omp-settings-nav-group'));
      for (const [id, label, iconId] of group.items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.section = id;
        btn.setAttribute('aria-pressed', String(id === selectedSection));
        btn.append(svgIcon(iconId), text('span', label));
        btn.addEventListener('click', () => {
          ++epoch;
          selectedSection = id;
          syncSectionVisibility();
          if (selectedSection === 'providers') { void providersCard?.load(); return; }
          if (selectedSection === 'live-assistant') { void loadLivePrefs(); return; }
          if (selectedSection === 'browser') { void loadBrowserSkill(); return; }
          if (selectedSection === 'ai-assistant') { void assistantCard?.load(); return; }
          if (selectedSection === 'computer-use') { void computerUseCard?.load(); return; }
          if (selectedSection === 'skills') { void loadSkillsRoster(); invalidate(); void load(); return; }
          if (selectedSection === 'mcp') { void loadMcpRoster(); invalidate(); void load(); return; }
          if (isSettingsListSection(selectedSection)) { invalidate(); void load(); }
        });
        navButtons.set(id, btn);
        nav.append(btn);
      }
    }
    sidebar.append(backBtn, searchWrap, nav);

    const mainPane = document.createElement('div');
    mainPane.className = 'omp-settings-main';
    const mainInner = document.createElement('div');
    mainInner.className = 'omp-settings-main-inner';
    const headerRow = document.createElement('header');
    headerRow.className = 'omp-settings-main-header';
    headerRow.append(sectionTitleEl, scopeSelect);
    mainInner.append(headerRow, status, retry, workspaceHost, browserCard, dictationCard, liveCard, ...(providersCard ? [providersCard.element] : []), ...(assistantCard ? [assistantCard.element] : []), ...(computerUseCard ? [computerUseCard.element] : []), skillsCard, mcpCard, archiveHost, body, more);
    mainPane.append(mainInner);
    root.append(sidebar, mainPane);
  }

  container.replaceChildren(root);
  syncSectionVisibility();
  if (!isModelsModal) {
    if (selectedSection === 'providers') void providersCard?.load();
    else if (selectedSection === 'live-assistant') void loadLivePrefs();
    else if (selectedSection === 'ai-assistant') void assistantCard?.load();
    else if (selectedSection === 'computer-use') void computerUseCard?.load();
    else if (selectedSection === 'browser') void loadBrowserSkill();
  }
  if (selectedSection === 'all') {
    status.textContent = 'Loading settings…';
    renderPreview();
  }

  function renderPreview() {
    const matches = (settingsManifest || []).filter(row => row && row.surface !== 'terminal-only' &&
      (!query || row.id.toLocaleLowerCase().includes(query.toLocaleLowerCase()))).slice(0, 100);
    body.replaceChildren(...matches.map(row => {
      const fieldset = document.createElement('fieldset');
      fieldset.dataset.id = row.id;
      fieldset.setAttribute('aria-busy', 'true');
      fieldset.append(text('legend', row.id));
      let control;
      if (row.sensitive) fieldset.append(text('p', 'Configured state will be shown by OMP; secret values are never displayed.'));
      else if (row.control === 'boolean') {
        const sw = makeSwitch('', false, true, row.id);
        control = sw.input;
        fieldset.append(sw.label);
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

  function disableSettingsControls() { body.inert = true; }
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
    invalidate(true);
    void load(true);
  });

  let searchTimer;
  filter.addEventListener('input', () => {
    query = filter.value;
    if (query.trim() && selectedSection !== 'all') {
      selectedSection = 'all';
      syncSectionVisibility();
    }
    invalidate();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(load, 120);
  });

  async function load(forceRoles = false) {
    if (busy) { pendingReload = true; return; }
    const current = ++epoch;
    if (selectedSection === 'dictation') void loadDictation();
    retry.hidden = true;
    if (selectedSection === 'models') {
      busy = true;
      try { await renderRoles(current, forceRoles); }
      catch {
        if (current === epoch) {
          rolesStatus.textContent = 'OMP could not read model roles.';
          retry.hidden = false;
        }
      }
      finally {
        busy = false;
        if (pendingReload) { pendingReload = false; queueMicrotask(() => void load(true)); }
      }
      return;
    }
    if (!isSettingsListSection(selectedSection)) return;
    const dataKey = `${settingsScopeKey}\u0000${scope}\u0000${query}\u0000${selectedSection}`;
    const changedView = dataKey !== renderedScopeKey;
    const pane = root.querySelector('.omp-settings-main');
    const scroll = changedView ? 0 : pane.scrollTop;
    const target = selectedSection === 'all' ? Math.max(100, changedView ? 0 : shown) : Infinity;
    busy = true; cursor = undefined; shown = 0; more.hidden = true;
    body.inert = true;
    if (changedView && renderedScopeKey) {
      body.replaceChildren();
      renderedItems.clear();
      renderedSettings.clear();
    }
    status.textContent = 'Loading settings…';
    try {
      const seen = new Set(), cursors = new Set();
      let total;
      do {
        const result = await api.listSettings({ scope, query: selectedSection === 'dictation' ? 'stt.' : query, section: 'all', ...(cursor && { cursor }) });
        if (current !== epoch) return;
        if (result?.status !== 'ok' || !Array.isArray(result.items)) return showFailure(result);
        for (const item of result.items) {
          if (!matchesCategory(selectedSection, item.id)) continue;
          renderItem(item);
          seen.add(item.id);
        }
        total = result.total ?? seen.size;
        cursor = result.nextCursor;
        if (cursor && cursors.has(cursor)) return showFailure({ status: 'stale' });
        if (cursor) cursors.add(cursor);
      } while (cursor && seen.size < target);
      shown = seen.size;
      for (const [id, node] of renderedSettings) if (!seen.has(id)) {
        node.remove(); renderedSettings.delete(id); renderedItems.delete(id);
      }
      renderedScopeKey = dataKey;
      body.inert = false;
      more.hidden = !cursor;
      status.textContent = selectedSection === 'all' ? `${shown} of ${total} settings` : `${shown} ${shown === 1 ? 'setting' : 'settings'} in ${sectionTitles[selectedSection]}`;
      pane.scrollTop = scroll;
    } catch { if (current === epoch) showFailure(); }
    finally {
      busy = false;
      if (pendingReload) { pendingReload = false; queueMicrotask(load); }
    }
  }

  more.addEventListener('click', async () => {
    if (busy || !cursor) return;
    const expected = { scope, query, section: 'all', cursor };
    const pageEpoch = epoch;
    busy = true; more.disabled = true;
    try {
      const result = await api.listSettings(expected);
      if (pageEpoch !== epoch || expected.scope !== scope || expected.query !== query) {
        pendingReload = true; return;
      }
      if (result?.status !== 'ok' || !Array.isArray(result.items)) {
        showFailure(result);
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
    const style = roleStyleFor(role);
    const wrap = document.createElement('fieldset');
    wrap.className = 'omp-role-card';
    wrap.style.setProperty('--role-color', style.color);

    const badge = document.createElement('span');
    badge.className = 'omp-role-icon';
    badge.append(svgIcon(style.icon));

    const title = text('strong', role[0].toUpperCase() + role.slice(1), 'omp-role-name');
    const source = text('small', '', 'omp-role-source');
    source.hidden = true;
    const search = document.createElement('input');
    search.type = 'search';
    search.hidden = true;
    search.setAttribute('aria-hidden', 'true');
    const select = document.createElement('select');
    select.setAttribute('aria-label', `${role} model`);
    const save = text('button', 'Apply', 'omp-role-apply');
    save.type = 'button';
    save.disabled = true;
    const effective = text('small', '', 'omp-role-effective');
    effective.hidden = true;

    wrap.append(badge, title, select, save, source, effective);
    const control = { wrap, title, source, search, select, effective, save, result: null, scope: null, baseResult: null };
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

  async function searchRoleChoices(role, control, q) {
    const currentScope = scope, generation = epoch;
    try {
      const result = await api.roleChoices({ scope: currentScope, role, query: q });
      if (generation !== epoch || currentScope !== scope) return;
      if (result?.status === 'too-large') {
        rolesStatus.textContent = result.message || 'Too many models matched. Refine the search.';
      } else if (result?.status === 'ok' && Array.isArray(result.choices)) {
        updateRoleControl(control, result, currentScope, q);
        rolesStatus.textContent = `Showing eligible models matching “${q}”.`;
      } else rolesStatus.textContent = 'Could not search eligible models.';
    } catch {
      if (generation === epoch && currentScope === scope) rolesStatus.textContent = 'Could not search eligible models.';
    }
  }

  const resolvedLabel = value => typeof value === 'string' ? value :
    value && typeof value === 'object' && typeof value.provider === 'string' && typeof value.id === 'string'
      ? `${value.provider}/${value.id}` : '';

  function updateRoleControl(control, result, currentScope, q = '') {
    if (!q) control.baseResult = result;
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
      missing.textContent = q ? `Current · outside this search: ${current}` : `Current · unavailable: ${current}`;
      missing.disabled = true; control.select.append(missing);
    }
    control.select.value = current;
    const allChoices = control.baseResult?.choices || choices;
    const resolvedAvailable = !resolved || allChoices.some(choice => String(choice.value) === resolved);
    control.effective.textContent = resolved ? `Effective: ${resolved}${resolvedAvailable ? '' : ' · unavailable in current catalog'}` :
      'Follows OMP defaults.';
    control.wrap.title = `${control.source.textContent}\n${control.effective.textContent}`;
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
        retry.hidden = false;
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
    const fieldset = document.createElement('fieldset');
    fieldset.dataset.token = item.token;
    fieldset.dataset.id = item.id;
    fieldset.dataset.signature = signature;
    fieldset.append(text('legend', item.label));
    if (item.description) fieldset.append(text('p', item.description));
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
    const confirmation = /(?:approval|trust|credential|secret|recipient|sharing|network|mcp|bash\.patterns|toolInterceptor|provider|auth\.)/i.test(item.id);
    let consent;
    if (confirmation) {
      const label = document.createElement('label');
      label.className = 'omp-settings-consent';
      consent = document.createElement('input');
      consent.type = 'checkbox';
      consent.disabled = item.writable !== true;
      label.append(consent, document.createTextNode(` I understand this changes ${item.writeScope || 'the selected layer'} and may affect security, commands, or data recipients.`));
      fieldset.append(label);
    }
    const button = (caption, onClick) => {
      const save = text('button', caption); save.type = 'button'; save.disabled = item.writable !== true || (confirmation && !consent.checked);
      consent?.addEventListener('change', () => { save.disabled = item.writable !== true || !consent.checked; });
      save.addEventListener('click', onClick); fieldset.append(save);
    };
    if (item.type === 'boolean') {
      const sw = makeSwitch('', target === true, item.writable !== true, item.label);
      const wrap = document.createElement('div');
      wrap.className = 'omp-switch-row';
      wrap.append(sw.label, text('span', target === true ? 'On' : 'Off', 'omp-switch-state'));
      sw.input.addEventListener('change', () => {
        wrap.querySelector('.omp-switch-state').textContent = sw.input.checked ? 'On' : 'Off';
      });
      fieldset.append(wrap);
      button('Apply', () => apply(item, { kind: 'set', value: sw.input.checked }));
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
          const sw = makeSwitch('', array.includes(choice.value), item.writable !== true, choice.label);
          const wrap = document.createElement('div');
          wrap.className = 'omp-switch-row';
          wrap.append(sw.label, text('span', choice.label));
          fieldset.append(wrap);
          sw.input.addEventListener('change', () => void apply(item, { kind: 'setMember', item: String(choice.value), member: sw.input.checked }));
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
    } else if (item.type !== 'terminal') fieldset.append(text('p', item.value == null ? 'Not set' : String(item.value)));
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
        result?.status === 'busy' ? 'Wait for the current turn to finish before editing settings.' :
        result?.status === 'conflict' ? 'This setting changed elsewhere. Review the refreshed value.' : 'This setting could not be changed.';
      await load();
      if (issue) status.textContent = issue;
    } catch { body.inert = false; status.textContent = 'This setting could not be changed.'; }
  }

  if (isSettingsListSection(selectedSection) || selectedSection === 'models') void load();

  function openSection(section, nextScopeKey = settingsScopeKey) {
    const nextKey = String(nextScopeKey ?? '');
    if (nextKey !== settingsScopeKey) {
      providersCard?.close();
      settingsScopeKey = nextKey; roleScope = undefined; scope = 'global'; scopeSelect.value = scope;
      disableSettingsControls();
      query = ''; filter.value = ''; clearTimeout(searchTimer);
      for (const control of roleControls.values()) {
        clearTimeout(control.searchTimer); control.dirty = false; control.search.value = '';
        control.result = null; control.baseResult = null;
        control.search.disabled = true; control.select.disabled = true; control.save.disabled = true;
      }
    }
    if (validSections.includes(section)) selectedSection = section;
    syncSectionVisibility();
    if (selectedSection === 'providers') return providersCard?.load();
    if (selectedSection === 'live-assistant') return loadLivePrefs();
    if (selectedSection === 'browser') return loadBrowserSkill();
    if (selectedSection === 'ai-assistant') return assistantCard?.load();
    if (selectedSection === 'computer-use') return computerUseCard?.load();
    if (selectedSection === 'skills') { void loadSkillsRoster(); invalidate(); return load(true); }
    if (selectedSection === 'mcp') { void loadMcpRoster(); invalidate(); return load(true); }
    if (isSettingsListSection(selectedSection) || selectedSection === 'models') {
      invalidate();
      return load(true);
    }
    return Promise.resolve();
  }

  return Object.freeze({
    element: root,
    refresh() { roleScope = undefined; return load(true); },
    openSection,
    close: onClose,
    focus() { (isModelsModal ? scopeSelect : filter).focus(); },
  });
};
