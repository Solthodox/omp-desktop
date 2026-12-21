'use strict';

(function initCodexDotFeature() {
  const el = (tag, cls, textValue) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (textValue !== undefined) node.textContent = textValue;
    return node;
  };

  window.createCodexDotController = function createCodexDotController({
    api,
    navButton,
    navBadge,
    view,
    stage,
    stageMessage,
    backBtn,
    reloadBtn,
    homeBtn,
    externalBtn,
    settingsBtn,
    returnBtn,
    pcToggleBtn,
    pcStatusLabel,
    pcDrawer,
    pcAuthState,
    pcCliState,
    pcDaemonState,
    pcMessage,
    pcRefreshBtn,
    pcStartBtn,
    pcPairBtn,
    pcStopBtn,
    pcCloseBtn,
    pcPairingBox,
    pcPairingCode,
    pcPairingCopyBtn,
    pcPairingClearBtn,
    onActivate = () => {},
    onDeactivate = () => {},
    onOpenSettings = () => {},
  }) {
    if (!api || !navButton || !view || !stage) {
      return {
        init: async () => {},
        isActive: () => false,
        isEnabled: () => false,
        activate: async () => {},
        deactivate: async () => {},
        pauseSurface: () => {},
        resumeSurface: () => {},
        syncBounds: () => {},
        applyState: () => {},
      };
    }

    let enabled = false;
    let active = false;
    let paused = false;
    let pcDrawerOpen = false;
    let pcBusy = false;
    let latestRemote = null;
    let layoutRaf = 0;

    function setNavVisible(nextEnabled) {
      enabled = Boolean(nextEnabled);
      navButton.hidden = !enabled;
      if (!enabled && active) {
        void deactivate({ notify: true });
      }
    }

    function updateSurfaceUi(surface) {
      if (!surface) return;
      if (backBtn) backBtn.disabled = !surface.canGoBack;
      if (stageMessage) {
        if (surface.error) {
          stageMessage.textContent = surface.error;
          stageMessage.hidden = false;
        } else if (surface.loading) {
          stageMessage.textContent = 'Loading Codex Dot…';
          stageMessage.hidden = false;
        } else {
          stageMessage.textContent = '';
          stageMessage.hidden = true;
        }
      }
    }

    function applyState(state) {
      if (!state || typeof state !== 'object') return;
      setNavVisible(state.enabled === true);
      if (state.surface) updateSurfaceUi(state.surface);
    }

    function shouldShowSurface() {
      if (!enabled || !active || paused || pcDrawerOpen || view.hidden) return false;
      const rect = stage.getBoundingClientRect();
      return rect.width >= 32 && rect.height >= 32;
    }

    function flushBounds(focus = false) {
      layoutRaf = 0;
      if (!shouldShowSurface()) {
        void api.codexDotHide?.();
        return;
      }
      const rect = stage.getBoundingClientRect();
      const bounds = {
        x: Math.max(0, Math.round(rect.left)),
        y: Math.max(0, Math.round(rect.top)),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
        ...(focus ? { focus: true } : {}),
      };
      void api.codexDotLayout?.(bounds);
    }

    function syncBounds(focus = false) {
      if (!active) return;
      if (!shouldShowSurface()) {
        if (layoutRaf) { cancelAnimationFrame(layoutRaf); layoutRaf = 0; }
        void api.codexDotHide?.();
        return;
      }
      if (focus) {
        if (layoutRaf) { cancelAnimationFrame(layoutRaf); layoutRaf = 0; }
        flushBounds(true);
        return;
      }
      if (layoutRaf) return;
      layoutRaf = requestAnimationFrame(() => flushBounds(false));
    }

    function renderRemoteSnapshot(snapshot, statusOverride = '') {
      latestRemote = snapshot || null;
      const auth = snapshot?.auth || {};
      const cli = snapshot?.cli || {};
      const daemon = snapshot?.daemon || {};

      const remoteReady = Boolean(daemon.running && daemon.remoteControlEnabled);
      const daemonNoRemote = Boolean(daemon.running && !daemon.remoteControlEnabled);

      if (pcStatusLabel) {
        if (remoteReady) {
          pcStatusLabel.textContent = daemon.owner === 'omp-desktop'
            ? 'PC connected'
            : daemon.owner === 'systemd'
              ? 'PC connected (systemd)'
              : 'PC connected (external)';
        } else if (daemonNoRemote) {
          pcStatusLabel.textContent = 'PC · RC off';
        } else if (!cli.available) {
          pcStatusLabel.textContent = 'PC · CLI missing';
        } else if (!auth.available) {
          pcStatusLabel.textContent = 'PC · Sign in';
        } else {
          pcStatusLabel.textContent = 'Connect PC';
        }
      }
      if (pcToggleBtn) {
        pcToggleBtn.classList.toggle('is-connected', remoteReady);
      }
      if (navBadge) {
        navBadge.textContent = remoteReady ? 'PC on' : daemonNoRemote ? 'RC off' : 'Codex';
        navBadge.classList.toggle('is-connected', remoteReady);
      }

      if (pcAuthState) {
        pcAuthState.textContent = auth.available
          ? `Signed in${auth.planType ? ` (${auth.planType})` : ''} · read-only`
          : (auth.status === 'expired' ? 'Sign-in expired' : auth.status === 'missing' ? 'Not signed in' : 'Unavailable');
      }
      if (pcCliState) {
        pcCliState.textContent = cli.available
          ? `${cli.version || 'codex'}${cli.source === 'codex-desktop' ? ' (Codex Desktop)' : ''}`
          : 'Not found';
      }
      if (pcDaemonState) {
        const ownerNote = daemon.owner === 'systemd'
          ? ' · systemd service'
          : daemon.owner === 'omp-desktop'
            ? ' · OMP Desktop'
            : daemon.owner === 'external'
              ? ' · Codex Desktop / CLI'
              : '';
        if (remoteReady) {
          pcDaemonState.textContent = `Remote control active${ownerNote}${daemon.socketLabel ? ` (${daemon.socketLabel})` : ''}`;
        } else if (daemonNoRemote) {
          const verNote = daemon.appServerVersion ? ` · ${daemon.appServerVersion}` : '';
          pcDaemonState.textContent = `Daemon running (remote control OFF)${verNote}`;
        } else {
          pcDaemonState.textContent = daemon.state === 'unavailable' ? 'Unavailable' : 'Stopped';
        }
      }
      if (pcMessage) {
        pcMessage.textContent = statusOverride || daemon.message || auth.message || '';
      }

      const canStart = Boolean(!pcBusy && cli.available && auth.available && !remoteReady);
      const canPair = Boolean(!pcBusy && cli.available && auth.available && remoteReady);
      const canStop = Boolean(!pcBusy && cli.available && daemon.running && daemon.owner !== 'systemd');
      if (pcStartBtn) {
        pcStartBtn.textContent = daemonNoRemote ? 'Enable remote control' : 'Start remote host';
        pcStartBtn.disabled = !canStart;
      }
      if (pcPairBtn) pcPairBtn.disabled = !canPair;
      if (pcStopBtn) {
        pcStopBtn.textContent = daemonNoRemote ? 'Stop daemon' : 'Stop remote host';
        pcStopBtn.disabled = !canStop;
      }
      if (pcRefreshBtn) pcRefreshBtn.disabled = pcBusy;
    }

    function clearPairingDisplay() {
      if (pcPairingCode) pcPairingCode.textContent = '';
      if (pcPairingBox) pcPairingBox.hidden = true;
    }

    async function refreshRemote(statusOverride = '') {
      if (typeof api.codexDotRemoteStatus !== 'function') return;
      pcBusy = true;
      renderRemoteSnapshot(latestRemote, statusOverride || 'Checking local Codex sign-in and remote-control host…');
      try {
        const result = await api.codexDotRemoteStatus();
        pcBusy = false;
        renderRemoteSnapshot(result, statusOverride);
      } catch {
        pcBusy = false;
        renderRemoteSnapshot(null, 'Could not inspect the local Codex remote-control host.');
      }
    }

    function setPcDrawerOpen(next) {
      const want = Boolean(next) && active;
      if (want === pcDrawerOpen) return;
      pcDrawerOpen = want;
      if (pcDrawer) pcDrawer.hidden = !want;
      if (pcToggleBtn) pcToggleBtn.setAttribute('aria-expanded', String(want));
      if (!want) clearPairingDisplay();
      if (want) {
        void api.codexDotHide?.();
        void refreshRemote();
      } else {
        syncBounds(false);
      }
    }

    async function runRemoteAction(action) {
      if (pcBusy || typeof api.codexDotRemoteAction !== 'function') return;
      pcBusy = true;
      renderRemoteSnapshot(latestRemote,
        action === 'start' ? 'Starting local PC remote host…'
          : action === 'stop' ? 'Stopping local PC remote host…'
            : 'Generating short-lived pairing code…');
      try {
        const res = await api.codexDotRemoteAction(action);
        pcBusy = false;
        if (res?.status === 'paired' && res.pairing?.code) {
          if (pcPairingCode) pcPairingCode.textContent = res.pairing.code;
          if (pcPairingBox) pcPairingBox.hidden = false;
        } else if (action === 'stop') {
          clearPairingDisplay();
        }
        renderRemoteSnapshot(res?.snapshot || latestRemote,
          res?.status === 'canceled' ? 'Action canceled.' : (res?.message || ''));
      } catch {
        pcBusy = false;
        renderRemoteSnapshot(latestRemote, 'Could not complete the local PC remote-host request.');
      }
    }

    async function activate() {
      if (!enabled) return;
      if (active) {
        setPcDrawerOpen(false);
        syncBounds(true);
        return;
      }
      active = true;
      paused = false;
      pcDrawerOpen = false;
      if (pcDrawer) pcDrawer.hidden = true;
      if (pcToggleBtn) pcToggleBtn.setAttribute('aria-expanded', 'false');
      document.body.classList.add('codex-dot-active');
      view.hidden = false;
      navButton.classList.add('is-active');
      navButton.setAttribute('aria-current', 'page');
      onActivate();
      try {
        const res = await api.codexDotOpen?.();
        if (res?.status === 'disabled') {
          await deactivate({ notify: true });
          return;
        }
        if (res?.surface) updateSurfaceUi(res.surface);
      } catch { /* ignore */ }
      syncBounds(true);
      void refreshRemote();
    }

    async function deactivate({ notify = false } = {}) {
      if (!active && view.hidden) return;
      active = false;
      pcDrawerOpen = false;
      clearPairingDisplay();
      if (layoutRaf) { cancelAnimationFrame(layoutRaf); layoutRaf = 0; }
      if (pcDrawer) pcDrawer.hidden = true;
      if (pcToggleBtn) pcToggleBtn.setAttribute('aria-expanded', 'false');
      document.body.classList.remove('codex-dot-active');
      view.hidden = true;
      navButton.classList.remove('is-active');
      navButton.removeAttribute('aria-current');
      try { await api.codexDotHide?.(true); } catch { /* ignore */ }
      if (notify) onDeactivate();
    }

    function pauseSurface() {
      paused = true;
      if (layoutRaf) { cancelAnimationFrame(layoutRaf); layoutRaf = 0; }
      if (active) void api.codexDotHide?.(false);
    }

    function resumeSurface() {
      paused = false;
      if (active) syncBounds(false);
    }

    navButton.addEventListener('click', () => { void activate(); });
    backBtn?.addEventListener('click', () => { void api.codexDotControl?.('back'); });
    reloadBtn?.addEventListener('click', () => { void api.codexDotControl?.('reload'); });
    homeBtn?.addEventListener('click', () => { void api.codexDotControl?.('home'); });
    externalBtn?.addEventListener('click', () => { void api.codexDotControl?.('external'); });
    settingsBtn?.addEventListener('click', () => { onOpenSettings('codex-dot', settingsBtn); });
    returnBtn?.addEventListener('click', () => { void deactivate({ notify: true }); });
    pcToggleBtn?.addEventListener('click', () => setPcDrawerOpen(!pcDrawerOpen));
    pcCloseBtn?.addEventListener('click', () => setPcDrawerOpen(false));
    pcRefreshBtn?.addEventListener('click', () => { void refreshRemote(); });
    pcStartBtn?.addEventListener('click', () => { void runRemoteAction('start'); });
    pcPairBtn?.addEventListener('click', () => { void runRemoteAction('pair'); });
    pcStopBtn?.addEventListener('click', () => { void runRemoteAction('stop'); });
    pcPairingCopyBtn?.addEventListener('click', async () => {
      const code = pcPairingCode?.textContent?.trim();
      if (!code) return;
      try {
        await api.copyChatText?.(code);
        if (pcMessage) pcMessage.textContent = 'Pairing code copied to clipboard.';
      } catch {
        if (pcMessage) pcMessage.textContent = 'Could not copy pairing code.';
      }
    });
    pcPairingClearBtn?.addEventListener('click', clearPairingDisplay);

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => syncBounds(false));
      ro.observe(stage);
    }
    window.addEventListener('resize', () => syncBounds(false));
    if (typeof api.onCodexDotState === 'function') {
      api.onCodexDotState(state => applyState(state));
    }

    async function init() {
      if (typeof api.codexDotStatus !== 'function') return;
      try {
        const res = await api.codexDotStatus();
        applyState(res);
        if (res?.enabled) void refreshRemote();
      } catch { /* keep disabled on error */ }
    }

    return {
      init,
      isActive: () => active,
      isEnabled: () => enabled,
      activate,
      deactivate,
      pauseSurface,
      resumeSurface,
      syncBounds,
      applyState,
    };
  };

  window.createCodexDotSettingsCard = function createCodexDotSettingsCard({ api, makeToggleRow, onStateChange = () => {} }) {
    const root = el('section', 'omp-settings-browser-card');
    root.dataset.testid = 'codex-dot-settings-card';
    root.hidden = true;

    const enableRow = makeToggleRow(
      'settings-codex-dot-enable',
      'Show Codex Dot in left sidebar',
      'Optional integration for ChatGPT / Codex subscribers. Adds a single persistent Dot assistant entry in the left sidebar without changing OMP sessions or model providers.',
      false,
    );
    const enableStatus = el('p', 'Disabled by default. Enabling opens no network connection until you click Dot in the sidebar.', 'omp-settings-inline-status');
    enableStatus.id = 'settings-codex-dot-status';
    enableStatus.setAttribute('role', 'status');

    const enableCard = el('div', 'omp-settings-card');
    enableCard.append(enableRow.row, enableStatus);

    const persistRow = makeToggleRow(
      'settings-codex-dot-persist',
      'Keep Dot signed in across restarts',
      'Shares OMP Desktop’s embedded browser session (`persist:omp-browser`) with per-view permission isolation so existing embedded ChatGPT / Google logins work seamlessly, while staying separate from OMP profiles.',
      true,
    );
    const clearRow = el('div', 'omp-settings-browser-subrow');
    const clearCopy = el('span', 'Clear Dot cookies, storage, and microphone grant');
    const clearBtn = el('button', '', 'Clear Dot session…');
    clearBtn.id = 'settings-codex-dot-clear';
    clearBtn.type = 'button';
    clearRow.append(clearCopy, clearBtn);
    const sessionStatus = el('p', '', 'omp-settings-inline-status');
    sessionStatus.setAttribute('role', 'status');

    const sessionCard = el('div', 'omp-settings-card');
    sessionCard.append(persistRow.row, clearRow, sessionStatus);

    const pcCard = el('div', 'omp-settings-card');
    const pcIntro = el('p', 'omp-settings-inline-status',
      'To command Dot from your phone to use this Linux PC while you are away, OMP Desktop checks your installed Codex sign-in read-only and delegates to your installed `codex` CLI without copying credentials or spawning a competing daemon.');
    const pcSummary = el('dl', 'codex-dot-settings-dl');
    const authDd = el('dd', '', 'Checking…');
    const cliDd = el('dd', '', 'Checking…');
    const daemonDd = el('dd', '', 'Checking…');
    for (const [label, dd] of [['Codex sign-in', authDd], ['Installed CLI', cliDd], ['Remote host', daemonDd]]) {
      const row = el('div', 'codex-dot-settings-dl-row');
      row.append(el('dt', '', label), dd);
      pcSummary.append(row);
    }
    const pcActions = el('div', 'codex-dot-settings-actions');
    const recheckBtn = el('button', '', 'Recheck local Codex');
    recheckBtn.id = 'settings-codex-dot-recheck';
    recheckBtn.type = 'button';
    const pcStatus = el('p', '', 'omp-settings-inline-status');
    pcStatus.setAttribute('role', 'status');
    pcActions.append(recheckBtn);
    pcCard.append(pcIntro, pcSummary, pcActions, pcStatus);

    root.append(
      el('h3', 'omp-settings-group-label', 'Codex Dot (experimental)'),
      enableCard,
      el('h3', 'omp-settings-group-label', 'Session & privacy'),
      sessionCard,
      el('h3', 'omp-settings-group-label', 'Local PC remote control'),
      pcCard,
    );

    let loading = false;

    function applyRemote(remote) {
      if (!remote) return;
      authDd.textContent = remote.auth?.available
        ? `Signed in${remote.auth.planType ? ` (${remote.auth.planType})` : ''} (read-only)`
        : (remote.auth?.status === 'expired' ? 'Sign-in expired' : remote.auth?.status === 'missing' ? 'Not signed in' : 'Unavailable');
      cliDd.textContent = remote.cli?.available
        ? `${remote.cli.version || 'codex'}${remote.cli.source === 'codex-desktop' ? ' (Codex Desktop)' : ''}`
        : 'Not found';
      daemonDd.textContent = remote.daemon?.running && remote.daemon?.remoteControlEnabled
        ? `Remote control active (${remote.daemon.owner})`
        : remote.daemon?.running
          ? `Daemon running (remote control OFF${remote.daemon.appServerVersion ? ` · ${remote.daemon.appServerVersion}` : ''})`
          : remote.daemon?.state === 'unavailable' ? 'Unavailable' : 'Stopped';
      pcStatus.textContent = remote.daemon?.message || remote.auth?.message || '';
    }

    async function load() {
      if (loading) return;
      loading = true;
      try {
        const [st, remote] = await Promise.all([
          api.codexDotStatus?.().catch(() => null),
          api.codexDotRemoteStatus?.().catch(() => null),
        ]);
        if (st && st.status === 'ready') {
          enableRow.toggle.checked = Boolean(st.enabled);
          enableRow.toggle.disabled = false;
          persistRow.toggle.checked = st.persistSession !== false;
          persistRow.toggle.disabled = false;
          enableStatus.textContent = st.enabled
            ? 'Codex Dot is shown in the left sidebar. Click Dot there to open your single persistent assistant, Live voice call, cloud computer, or This PC controls.'
            : 'Disabled. OMP Desktop remains completely independent of Codex until you opt in.';
          onStateChange(st);
        }
        applyRemote(remote);
      } finally {
        loading = false;
      }
    }

    enableRow.toggle.addEventListener('change', async () => {
      const want = enableRow.toggle.checked;
      enableRow.toggle.disabled = true;
      enableStatus.textContent = want ? 'Enabling Codex Dot…' : 'Disabling Codex Dot…';
      try {
        const res = await api.codexDotSetEnabled?.(want);
        if (res?.status === 'ready') {
          enableRow.toggle.checked = Boolean(res.enabled);
          enableStatus.textContent = res.enabled
            ? 'Codex Dot is now available in the left sidebar.'
            : 'Codex Dot removed from the left sidebar.';
          onStateChange(res);
        } else {
          enableRow.toggle.checked = !want;
          enableStatus.textContent = 'Could not update Codex Dot preference.';
        }
      } catch {
        enableRow.toggle.checked = !want;
        enableStatus.textContent = 'Could not update Codex Dot preference.';
      } finally {
        enableRow.toggle.disabled = false;
      }
    });

    persistRow.toggle.addEventListener('change', async () => {
      const want = persistRow.toggle.checked;
      persistRow.toggle.disabled = true;
      sessionStatus.textContent = 'Saving session persistence…';
      try {
        const res = await api.codexDotSetPersist?.(want);
        if (res?.status === 'ready') {
          persistRow.toggle.checked = res.persistSession !== false;
          sessionStatus.textContent = res.persistSession !== false
            ? 'Dot stays signed in across restarts in its isolated partition.'
            : 'Dot uses an ephemeral session cleared when OMP Desktop closes.';
          onStateChange(res);
        } else {
          persistRow.toggle.checked = !want;
          sessionStatus.textContent = 'Could not update session persistence.';
        }
      } catch {
        persistRow.toggle.checked = !want;
        sessionStatus.textContent = 'Could not update session persistence.';
      } finally {
        persistRow.toggle.disabled = false;
      }
    });

    clearBtn.addEventListener('click', async () => {
      clearBtn.disabled = true;
      try {
        const res = await api.codexDotClearSession?.();
        sessionStatus.textContent = res?.status === 'canceled'
          ? 'Clear canceled.'
          : (res?.message || 'Codex Dot session cleared.');
      } catch {
        sessionStatus.textContent = 'Could not clear Codex Dot session.';
      } finally {
        clearBtn.disabled = false;
      }
    });

    recheckBtn.addEventListener('click', async () => {
      recheckBtn.disabled = true;
      pcStatus.textContent = 'Rechecking local Codex sign-in and remote host…';
      try {
        const remote = await api.codexDotRemoteStatus?.();
        applyRemote(remote);
      } catch {
        pcStatus.textContent = 'Could not inspect the local Codex remote-control host.';
      } finally {
        recheckBtn.disabled = false;
      }
    });

    return { element: root, load };
  };
})();
