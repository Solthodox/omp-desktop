(function installComputerUseRenderer(global) {
  'use strict';

  const ALLOWED_STATES = new Set(['off', 'unavailable', 'ready', 'observing', 'controlling', 'stopped']);
  const READINESS_ROWS = [
    ['accessibility', 'Accessibility'],
    ['windowTargeting', 'Window targeting'],
    ['screenshot', 'Screenshot'],
    ['input', 'Input'],
  ];

  const clean = (value, limit) => typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit)
    : '';

  function boundedState(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const state = typeof raw.state === 'string' && ALLOWED_STATES.has(raw.state) ? raw.state : null;
    if (!state) return null;
    const generation = Number.isSafeInteger(raw.generation) && raw.generation >= 0 ? raw.generation : null;
    return {
      state,
      generation,
      enabled: raw.enabled === true,
      supported: raw.supported !== false,
      instrumented: raw.instrumented === true,
      permission: raw.permission === 'always' ? 'always' : 'session',
      permissionGranted: raw.permissionGranted === true,
      ...(typeof raw.actionLabel === 'string' && { actionLabel: clean(raw.actionLabel, 80) }),
      ...(typeof raw.diagnostic === 'string' && { diagnostic: clean(raw.diagnostic, 240) }),
      ...(raw.helper && typeof raw.helper === 'object' && {
        helper: {
          source: clean(raw.helper.source, 24) || 'installed',
          path: clean(raw.helper.path, 400),
          version: clean(raw.helper.version, 40) || null,
          ...(typeof raw.helper.error === 'string' && { error: clean(raw.helper.error, 400) }),
        },
      }),
      ...(raw.readiness && typeof raw.readiness === 'object' && { readiness: raw.readiness }),
      ...(Array.isArray(raw.limitations) && {
        limitations: raw.limitations.slice(0, 12).map(item => clean(item, 240)).filter(Boolean),
      }),
    };
  }

  function createComputerUseComposer({ api } = {}) {
    const chip = document.getElementById('computer-use-chip');
    const label = document.getElementById('computer-use-state-label');
    const stop = document.getElementById('computer-use-stop');
    const live = document.getElementById('computer-use-live');
    if (!chip || !label || !stop || !live || !api || typeof api.onComputerUse !== 'function' || typeof api.computerUseStatus !== 'function') {
      return { start() {}, dispose() {}, state: () => null };
    }
    let current = null;
    let stopping = false;
    let disposed = false;

    function apply(raw) {
      if (disposed) return;
      const next = boundedState(raw);
      if (!next) return;
      current = next;
      const active = next.state === 'observing' || next.state === 'controlling';
      chip.hidden = !active;
      chip.dataset.state = next.state;
      stop.hidden = !active;
      stop.disabled = stopping;
      label.textContent = next.state === 'observing' ? 'Observing' : next.state === 'controlling' ? 'Controlling' : '';
      chip.title = next.state === 'controlling'
        ? 'OMP can control the Linux desktop until Stop, Disable or quit'
        : 'OMP is observing the Linux desktop until Stop, Disable or quit';
      live.textContent = next.state === 'observing' ? 'Observing screen'
        : next.state === 'controlling' ? 'Controlling computer'
          : next.state === 'stopped' ? 'Computer use stopped'
            : next.state === 'unavailable' ? 'Computer use unavailable'
              : '';
    }

    async function refresh() {
      if (disposed) return;
      try { apply(await api.computerUseStatus()); } catch { /* initial status is best-effort */ }
    }

    async function onStop() {
      if (!current || stopping) return;
      if (!['observing', 'controlling'].includes(current.state) || current.generation === null) return;
      stopping = true;
      stop.disabled = true;
      live.textContent = 'Stopping computer use…';
      try {
        const result = await api.stopComputerUse(current.generation);
        if (result && typeof result === 'object' && ALLOWED_STATES.has(result.state)) apply(result);
        else if (result?.status === 'stale') await refresh();
        else live.textContent = result?.message || 'Could not stop computer use.';
      } catch {
        live.textContent = 'Could not stop computer use.';
      } finally {
        stopping = false;
        stop.disabled = false;
      }
    }

    stop.addEventListener('click', () => void onStop());
    api.onComputerUse(raw => apply(raw));
    return {
      start() { void refresh(); },
      refresh,
      dispose() {
        disposed = true;
        stop.removeEventListener('click', onStop);
      },
      state: () => current,
    };
  }

  function createComputerUseSettingsCard({ api } = {}) {
    const section = document.createElement('section');
    section.className = 'omp-settings-computer-use-card';
    section.hidden = true;

    const text = (tag, value, cls) => {
      const el = document.createElement(tag);
      el.textContent = value ?? '';
      if (cls) el.className = cls;
      return el;
    };

    const intro = text('p',
      'Opt-in Linux plugin computer_use_linux backed by the external community codex-computer-use-linux helper. Enabling is remembered across Desktop launches and loads the plugin for new tool-enabled chats only. The first Computer Use request in each Desktop launch asks once for combined screen and control permission; that permission lasts until Stop, Disable or quit. OMP tool approvals and OS prompts still apply. If the plugin is also linked in the OMP CLI, running both controllers at once risks conflicting input.',
      'omp-settings-inline-status');
    const helperLine = text('p', 'Detected helper: not checked', 'omp-settings-inline-status');
    helperLine.id = 'settings-computer-use-helper';
    helperLine.setAttribute('role', 'status');

    const readinessList = document.createElement('dl');
    readinessList.className = 'omp-settings-computer-use-readiness';
    const readinessRows = new Map();
    for (const [key, labelText] of READINESS_ROWS) {
      const row = document.createElement('div');
      row.className = 'omp-settings-computer-use-readiness-row';
      row.dataset.readiness = key;
      const term = text('dt', labelText);
      const stateText = text('dd', 'Unknown');
      stateText.dataset.state = 'unknown';
      const message = text('p', 'Run Check setup to inspect this capability.', 'omp-settings-inline-status');
      row.append(term, stateText, message);
      readinessList.append(row);
      readinessRows.set(key, { state: stateText, message });
    }

    const checkRow = document.createElement('div');
    checkRow.className = 'omp-settings-card-row';
    const checkCopy = document.createElement('div');
    checkCopy.className = 'omp-settings-card-copy';
    checkCopy.append(text('strong', 'Helper diagnostics'),
      text('p', 'Check setup runs only the helper handshake and doctor report. It does not install anything, change OS settings or write to your profile.'));
    const checkButton = text('button', 'Check setup');
    checkButton.id = 'settings-computer-use-check';
    checkButton.type = 'button';
    checkRow.append(checkCopy, checkButton);

    const toggleRow = document.createElement('div');
    toggleRow.className = 'omp-settings-card-row';
    const toggleCopy = document.createElement('div');
    toggleCopy.className = 'omp-settings-card-copy';
    toggleCopy.append(text('strong', 'Enable for new tool-enabled chats'),
      text('p', 'Remembered across Desktop launches. Enabling requires this native confirmation and a successful helper handshake, then applies only to newly started tool-enabled writers.'));
    const switchLabel = document.createElement('label');
    switchLabel.className = 'omp-switch';
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.setAttribute('role', 'switch');
    toggle.className = 'omp-switch-input';
    toggle.id = 'settings-computer-use-toggle';
    toggle.setAttribute('aria-label', 'Enable Computer Use for new tool-enabled chats');
    toggle.disabled = true;
    const track = document.createElement('span');
    track.className = 'omp-switch-track';
    track.setAttribute('aria-hidden', 'true');
    switchLabel.append(toggle, track);
    toggleRow.append(toggleCopy, switchLabel);

    const permissionRow = document.createElement('div');
    permissionRow.className = 'omp-settings-card-row';
    const permissionCopy = document.createElement('div');
    permissionCopy.className = 'omp-settings-card-copy';
    const permissionLabel = text('label', 'Permission');
    permissionLabel.htmlFor = 'settings-computer-use-permission';
    permissionLabel.style.fontWeight = '600';
    permissionCopy.append(permissionLabel,
      text('p', 'Applies to OMP chats only. Always allow is remembered while Computer Use stays enabled and does not grant Dot access.'));
    const permissionSelect = document.createElement('select');
    permissionSelect.id = 'settings-computer-use-permission';
    permissionSelect.disabled = true;
    const sessionOption = document.createElement('option');
    sessionOption.value = 'session';
    sessionOption.textContent = 'Ask once each Desktop launch';
    const alwaysOption = document.createElement('option');
    alwaysOption.value = 'always';
    alwaysOption.textContent = 'Always allow while Computer Use is enabled';
    permissionSelect.append(sessionOption, alwaysOption);
    permissionRow.append(permissionCopy, permissionSelect);

    const status = text('p', 'Open this page to inspect Computer Use availability.', 'omp-settings-inline-status');
    status.id = 'settings-computer-use-status';
    status.setAttribute('role', 'status');

    const card = document.createElement('div');
    card.className = 'omp-settings-card';
    card.append(checkRow, toggleRow, permissionRow, status);
    const helperCard = document.createElement('div');
    helperCard.className = 'omp-settings-card';
    helperCard.append(helperLine);
    const readinessCard = document.createElement('div');
    readinessCard.className = 'omp-settings-card';
    readinessCard.append(readinessList);
    section.append(
      text('h3', 'Linux host plugin', 'omp-settings-group-label'),
      intro,
      card,
      text('h3', 'Detected helper', 'omp-settings-group-label'),
      helperCard,
      text('h3', 'Readiness', 'omp-settings-group-label'),
      readinessCard,
    );

    let loaded = false;
    let busy = false;
    let connected = false;
    let lastPermission = 'session';

    function renderReadiness(readiness) {
      for (const [key, row] of readinessRows) {
        const item = readiness && typeof readiness === 'object' && readiness[key] && typeof readiness[key] === 'object' ? readiness[key] : null;
        const state = item?.state === 'ready' ? 'ready' : item?.state === 'unavailable' ? 'unavailable' : 'unknown';
        row.state.textContent = state === 'ready' ? 'Ready' : state === 'unavailable' ? 'Unavailable' : 'Unknown';
        row.state.dataset.state = state;
        row.message.textContent = clean(item?.message, 240) || 'Not reported by this helper.';
      }
    }

    function renderHelper(status) {
      const helper = status?.helper;
      if (!helper) { helperLine.textContent = 'Detected helper: not checked'; return; }
      const version = helper.version ? ` · version ${helper.version}` : ' · version not checked';
      const source = helper.source === 'override' ? 'OMP_COMPUTER_USE_LINUX_BIN override' : 'installed package default';
      helperLine.textContent = helper.error
        ? `Detected helper (${source}): ${helper.error}`
        : `Detected helper (${source}${version}): ${helper.path || 'not resolved'}`;
    }

    function applyStatus(raw) {
      const statusValue = boundedState(raw);
      if (!statusValue) { status.textContent = 'Computer Use status is unavailable.'; return; }
      toggle.checked = statusValue.enabled;
      toggle.disabled = busy || !statusValue.supported;
      lastPermission = statusValue.permission === 'always' ? 'always' : 'session';
      permissionSelect.value = lastPermission;
      permissionSelect.disabled = busy || !statusValue.enabled || !statusValue.supported;
      connected = raw?.connected === true;
      renderHelper(statusValue);
      if (statusValue.readiness) renderReadiness(statusValue.readiness);
      if (statusValue.diagnostic) {
        status.textContent = statusValue.diagnostic;
      } else if (statusValue.enabled && connected && !raw.instrumented) {
        status.textContent = 'Computer Use is enabled. Open Chat details → Reconnect chat to load it.';
      } else if (statusValue.enabled) {
        if (statusValue.state === 'observing') {
          status.textContent = 'Observing the Linux desktop.';
        } else if (statusValue.state === 'controlling') {
          status.textContent = 'Controlling the Linux desktop.';
        } else if (statusValue.state === 'stopped') {
          status.textContent = statusValue.permission === 'always' && statusValue.permissionGranted
            ? 'Computer Use stopped for this turn. Saved permission remains enabled.'
            : 'Computer Use was stopped. First use asks for permission again.';
        } else if (statusValue.permission === 'always' && statusValue.permissionGranted) {
          status.textContent = 'Always allowed: OMP chats can use Computer Use without asking each turn until you choose Ask once or disable Computer Use.';
        } else {
          status.textContent = 'Enabled. First use each Desktop launch asks once for combined screen and control permission.';
        }
      } else if (statusValue.limitations?.length) {
        status.textContent = statusValue.limitations.join(' ');
      } else {
        status.textContent = statusValue.supported === false
          ? 'Linux Computer Use is available only on Linux.'
          : 'Off.';
      }
    }

    async function loadStatus() {
      if (!api || typeof api.computerUseStatus !== 'function') return;
      try { applyStatus(await api.computerUseStatus()); loaded = true; }
      catch { status.textContent = 'Could not read Computer Use status.'; }
    }

    checkButton.addEventListener('click', async () => {
      if (busy || typeof api.checkComputerUse !== 'function') return;
      busy = true;
      checkButton.disabled = true;
      status.textContent = 'Checking the computer-use helper…';
      try {
        const result = await api.checkComputerUse();
        renderHelper(result);
        renderReadiness(result?.readiness);
        if (result?.busy) status.textContent = result.diagnostic || 'Computer Use is in use; showing cached diagnostics.';
        else if (result?.status === 'ready') status.textContent = result.diagnostic || 'Helper handshake succeeded. Review readiness above.';
        else status.textContent = result?.diagnostic || 'The computer-use helper is unavailable.';
      } catch {
        status.textContent = 'Could not check the computer-use helper.';
      } finally {
        busy = false;
        checkButton.disabled = false;
        toggle.disabled = !loaded;
        permissionSelect.disabled = !loaded || !toggle.checked;
      }
    });

    toggle.addEventListener('change', async () => {
      const desired = toggle.checked;
      if (busy || typeof api.setComputerUseEnabled !== 'function') return;
      busy = true;
      toggle.disabled = true;
      permissionSelect.disabled = true;
      status.textContent = desired ? 'Checking the helper before enabling…' : 'Disabling Computer Use…';
      try {
        const result = await api.setComputerUseEnabled(desired);
        if (result?.status === 'canceled') {
          toggle.checked = !desired;
          status.textContent = desired ? 'Enabling was canceled.' : 'Disabling was canceled.';
        } else if (result && typeof result === 'object') {
          applyStatus(result);
          if (result.status === 'unavailable' || result.status === 'off' || result.status === 'ready') {
            toggle.checked = result.enabled === true;
          }
          if (result.status === 'ready' && result.btnNote) status.textContent = result.btnNote;
          if (result.status === 'off') status.textContent = 'Disabled. All Desktop Computer Use sessions are revoked.';
        }
      } catch {
        toggle.checked = !desired;
        status.textContent = 'Could not update Computer Use.';
      } finally {
        busy = false;
        toggle.disabled = !loaded;
        permissionSelect.disabled = !loaded || !toggle.checked;
      }
    });

    permissionSelect.addEventListener('change', async () => {
      const desired = permissionSelect.value === 'always' ? 'always' : 'session';
      if (busy || typeof api.setComputerUsePermission !== 'function') {
        permissionSelect.value = lastPermission;
        return;
      }
      const previous = lastPermission;
      busy = true;
      toggle.disabled = true;
      permissionSelect.disabled = true;
      status.textContent = desired === 'always' ? 'Confirming Always allow permission…' : 'Updating Computer Use permission…';
      try {
        const result = await api.setComputerUsePermission(desired);
        if (result?.status === 'canceled') {
          permissionSelect.value = previous;
          status.textContent = 'Permission change was canceled.';
        } else if (result && typeof result === 'object') {
          applyStatus(result);
        }
      } catch {
        permissionSelect.value = previous;
        status.textContent = 'Could not update Computer Use permission.';
      } finally {
        busy = false;
        toggle.disabled = !loaded;
        permissionSelect.disabled = !loaded || !toggle.checked;
      }
    });

    return {
      element: section,
      async load() {
        section.hidden = false;
        await loadStatus();
      },
      hide() { section.hidden = true; },
      async reload() { await loadStatus(); },
      get loaded() { return loaded; },
    };
  }

  global.createComputerUseComposer = createComputerUseComposer;
  global.createComputerUseSettingsCard = createComputerUseSettingsCard;
})(window);
