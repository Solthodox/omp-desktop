'use strict';

(function initCodexDotFeature() {
  const el = (tag, cls, textValue) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (textValue !== undefined) node.textContent = textValue;
    return node;
  };

  function formatExecutorStateText(executor = {}) {
    const nameNote = executor.displayName ? ` · ${executor.displayName}` : '';
    const dotLabel = executor.dotName || 'Dot';
    if (executor.state === 'connected') {
      if (executor.dotAttached === true) return `Connected to ${dotLabel}${nameNote}`;
      if (executor.dotAttached === false) return `Online (not attached to ${dotLabel})${nameNote}`;
      return `Online in Codex Cloud${nameNote}`;
    }
    if (executor.state === 'connecting') return `Connecting${nameNote}…`;
    if (executor.state === 'reconnecting') return `Reconnecting${nameNote}…`;
    if (executor.state === 'unavailable') return 'Unavailable';
    if (executor.otherAttachedName) {
      const status = executor.otherAttachedStatus ? ` (${executor.otherAttachedStatus})` : '';
      return `Disconnected · ${dotLabel} attached to ${executor.otherAttachedName}${status}`;
    }
    return 'Disconnected';
  }

  window.createCodexDotController = function createCodexDotController({
    api,
    navButton,
    navLabel,
    navBadge,
    view,
    headerTitle,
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
    pcDrawerTitle,
    pcDrawerBadge,
    pcAuthState,
    pcCliState,
    pcDaemonState,
    pcMessage,
    pcRefreshBtn,
    pcStartBtn,
    pcStopBtn,
    pcDetachBtn,
    pcCloseBtn,
    computerTargetSelect,
    computerModeSelect,
    computerStatus,
    computerApplyBtn,
    computerRevokeBtn,
    computerPreviewBtn,
    computerPreviewDialog,
    computerPreviewImage,
    computerPreviewStatus,
    computerPreviewCloseBtn,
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
    let computerBusy = false;
    let computerEditing = false;
    let latestComputer = null;
    let refreshInFlight = null;
    let refreshInFlightDot = false;
    let latestRemote = null;
    let dotDisplayName = '';
    let layoutRaf = 0;

    function formatComputerStatus(snapshot) {
      if (!snapshot || typeof snapshot !== 'object') return 'Off.';
      if (snapshot.supported === false) return 'Unavailable (Linux only).';
      if (snapshot.enabled === false) return 'Off — enable Computer Use in Settings first.';
      const targetLabel = snapshot.target === 'private' ? 'private desktop' : 'current desktop';
      const privateNote = snapshot.target === 'private'
        ? [
          snapshot.browser ? `Browser: ${snapshot.browser}` : 'No browser detected (terminal/openbox ready)',
          snapshot.sharedFolder ? `Shared folder: ${snapshot.sharedFolder}` : '',
        ].filter(Boolean).join(' · ')
        : '';
      const suffix = privateNote ? ` (${privateNote})` : '';
      if (snapshot.state === 'active') return `Active on ${targetLabel}${suffix}.`;
      if (snapshot.state === 'waiting') return `Waiting for Dot (${targetLabel})${suffix}.`;
      if (snapshot.state === 'paused-locked') return `Paused — screen locked (${targetLabel}).`;
      if (snapshot.state === 'paused-suspended') return `Paused — computer suspended (${targetLabel}).`;
      if (snapshot.state === 'previewing') return 'Capturing private desktop preview…';
      if (snapshot.state === 'unavailable') return snapshot.message || 'Unavailable.';
      return snapshot.message || 'Off.';
    }

    function renderComputerSnapshot(snapshot, statusOverride = '') {
      if (snapshot && typeof snapshot === 'object') latestComputer = snapshot;
      const cur = latestComputer;
      const supported = cur?.supported !== false;
      const globalEnabled = cur?.enabled === true;
      const connected = cur?.connected === true;
      const isOff = !cur || (cur.state === 'off' && cur.mode === 'off');
      if (!computerEditing && cur) {
        if (computerTargetSelect) computerTargetSelect.value = cur.target === 'private' ? 'private' : 'current';
        if (computerModeSelect) computerModeSelect.value = cur.mode === 'always' ? 'always' : 'session';
      }
      if (computerTargetSelect) computerTargetSelect.disabled = computerBusy || !supported;
      if (computerModeSelect) computerModeSelect.disabled = computerBusy || !supported;
      if (computerApplyBtn) {
        computerApplyBtn.disabled = computerBusy || !supported || !globalEnabled || !connected;
        computerApplyBtn.textContent = (cur?.active || cur?.mode === 'always') ? 'Update access…' : 'Grant access…';
      }
      if (computerRevokeBtn) {
        computerRevokeBtn.disabled = computerBusy || isOff;
      }
      if (computerPreviewBtn) {
        computerPreviewBtn.disabled = computerBusy || !supported || !globalEnabled;
      }
      if (computerStatus) {
        computerStatus.textContent = statusOverride || formatComputerStatus(cur);
      }
    }

    function closePreviewDialog() {
      if (computerPreviewImage) computerPreviewImage.removeAttribute('src');
      if (computerPreviewStatus) computerPreviewStatus.textContent = '';
      if (computerPreviewDialog?.open) {
        try { computerPreviewDialog.close(); } catch { /* ignore */ }
      }
    }

    function applyDotName(nextName) {
      const clean = typeof nextName === 'string' ? nextName.trim().slice(0, 64) : '';
      dotDisplayName = clean;
      const label = dotDisplayName || 'Dot';
      if (navLabel) navLabel.textContent = label;
      if (headerTitle) headerTitle.textContent = label;
      if (pcDrawerTitle) pcDrawerTitle.textContent = `Connect this PC to ${label}`;
      if (homeBtn) {
        homeBtn.title = `Go to ${label} home`;
        homeBtn.setAttribute('aria-label', `Go to ${label} home`);
      }
      if (view) view.setAttribute('aria-label', label);
    }

    function setNavVisible(nextEnabled) {
      enabled = Boolean(nextEnabled);
      navButton.hidden = !enabled;
      if (!enabled && active) {
        void deactivate({ notify: true });
      }
    }

    function updateSurfaceUi(surface) {
      if (!surface) return;
      if (backBtn) {
        const canGoBack = Boolean(surface.canGoBack);
        backBtn.disabled = !canGoBack;
        backBtn.hidden = !canGoBack;
      }
      if (stageMessage) {
        if (surface.error) {
          stageMessage.textContent = surface.error;
          stageMessage.hidden = false;
        } else if (surface.loading) {
          stageMessage.textContent = `Loading ${dotDisplayName || 'Dot'}…`;
          stageMessage.hidden = false;
        } else {
          stageMessage.textContent = '';
          stageMessage.hidden = true;
        }
      }
    }

    function renderRemoteSnapshot(snapshot, statusOverride = '') {
      latestRemote = snapshot || null;
      const auth = snapshot?.auth || {};
      const cli = snapshot?.cli || {};
      const executor = snapshot?.executor || {};

      const discoveredName = executor.dotName || snapshot?.dotName || '';
      if (discoveredName) applyDotName(discoveredName);

      const isConnected = executor.state === 'connected';
      const isAttached = isConnected && executor.dotAttached === true;
      const isPending = executor.state === 'connecting' || executor.state === 'reconnecting' ||
        (isConnected && executor.dotAttached === false);

      let pillText = 'Connect PC';
      if (isAttached) pillText = 'PC connected';
      else if (isConnected && executor.dotAttached === false) pillText = 'Attach PC';
      else if (isConnected) pillText = 'PC online';
      else if (executor.state === 'connecting') pillText = 'Connecting…';
      else if (executor.state === 'reconnecting') pillText = 'Reconnecting…';
      else if (!cli.available) pillText = 'CLI missing';
      else if (!cli.execServerSupported) pillText = 'Update CLI';
      else if (!auth.available) pillText = 'Sign in CLI';

      if (pcStatusLabel) pcStatusLabel.textContent = pillText;
      if (pcToggleBtn) {
        pcToggleBtn.classList.toggle('is-connected', isAttached || (isConnected && executor.dotAttached !== false));
        pcToggleBtn.classList.toggle('is-pending', isPending);
      }
      if (pcDrawerBadge) {
        pcDrawerBadge.textContent = isAttached
          ? 'Connected'
          : isConnected
            ? 'Online'
            : executor.state === 'connecting'
              ? 'Connecting'
              : executor.state === 'reconnecting'
                ? 'Reconnecting'
                : executor.state === 'unavailable'
                  ? 'Unavailable'
                  : 'Disconnected';
        pcDrawerBadge.classList.toggle('is-connected', isAttached || (isConnected && executor.dotAttached !== false));
        pcDrawerBadge.classList.toggle('is-pending', isPending);
      }
      if (navBadge) {
        const showStatusDot = isConnected || isPending;
        navBadge.hidden = !showStatusDot;
        navBadge.classList.toggle('is-connected', isConnected && !isPending);
        navBadge.classList.toggle('is-pending', isPending);
      }

      if (pcAuthState) {
        pcAuthState.textContent = auth.available
          ? `Signed in${auth.planType ? ` (${auth.planType})` : ''} · read-only`
          : (auth.status === 'expired' ? 'Sign-in expired' : auth.status === 'missing' ? 'Not signed in' : 'Unavailable');
      }
      if (pcCliState) {
        if (!cli.available) {
          pcCliState.textContent = 'Not found';
        } else {
          const sourceNote = cli.source === 'codex-desktop' ? ' (Codex Desktop)' : '';
          const supportNote = cli.execServerSupported ? ' · exec-server ready' : ' · exec-server unsupported';
          pcCliState.textContent = `${cli.version || 'codex'}${sourceNote}${supportNote}`;
        }
      }
      if (pcDaemonState) {
        pcDaemonState.textContent = formatExecutorStateText(executor);
      }
      if (pcMessage) {
        pcMessage.textContent = statusOverride || executor.message || auth.message || '';
      }

      const cliReady = Boolean(cli.available && cli.execServerSupported);
      const needsAttachOnly = Boolean(isConnected && executor.dotAttached === false);
      const canConnectOrAttach = Boolean(
        !pcBusy && cliReady && auth.available && !executor.adminBlocked &&
        (!executor.running || needsAttachOnly)
      );
      const canDisconnect = Boolean(!pcBusy && executor.running);
      const canDetach = Boolean(!pcBusy && auth.available && (executor.dotAttached === true || executor.running));

      if (pcStartBtn) {
        pcStartBtn.textContent = needsAttachOnly ? `Attach to ${dotDisplayName || 'Dot'}` : 'Connect this PC';
        pcStartBtn.dataset.action = needsAttachOnly ? 'attach' : 'start';
        pcStartBtn.disabled = !canConnectOrAttach;
      }
      if (pcStopBtn) {
        pcStopBtn.disabled = !canDisconnect;
      }
      if (pcDetachBtn) {
        pcDetachBtn.textContent = `Detach from ${dotDisplayName || 'Dot'}`;
        pcDetachBtn.disabled = !canDetach;
      }
      if (pcRefreshBtn) pcRefreshBtn.disabled = pcBusy;
      if (snapshot?.computer && !computerBusy) renderComputerSnapshot(snapshot.computer);
    }

    function applyState(state) {
      if (!state || typeof state !== 'object') return;
      setNavVisible(state.enabled === true);
      if (typeof state.dotName === 'string') applyDotName(state.dotName);
      if (state.surface) updateSurfaceUi(state.surface);
      if (state.remote && !pcBusy) renderRemoteSnapshot(state.remote);
      if (state.computer && !computerBusy) renderComputerSnapshot(state.computer);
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

    async function refreshRemote({ includeDot = false, statusOverride = '' } = {}) {
      if (typeof api.codexDotRemoteStatus !== 'function') return;
      if (refreshInFlight && (!includeDot || refreshInFlightDot)) {
        return refreshInFlight;
      }
      pcBusy = true;
      refreshInFlightDot = Boolean(includeDot);
      renderRemoteSnapshot(latestRemote, statusOverride || 'Checking local Codex sign-in and Dot computer status…');
      const run = (async () => {
        try {
          const result = await api.codexDotRemoteStatus(includeDot);
          if (refreshInFlight === run) pcBusy = false;
          renderRemoteSnapshot(result, statusOverride);
        } catch {
          if (refreshInFlight === run) pcBusy = false;
          renderRemoteSnapshot(null, 'Could not inspect the local PC Dot connector.');
        } finally {
          if (refreshInFlight === run) {
            refreshInFlight = null;
            refreshInFlightDot = false;
          }
        }
      })();
      refreshInFlight = run;
      return run;
    }

    function setPcDrawerOpen(next) {
      const want = Boolean(next) && active;
      if (want === pcDrawerOpen) return;
      pcDrawerOpen = want;
      if (pcDrawer) pcDrawer.hidden = !want;
      if (pcToggleBtn) pcToggleBtn.setAttribute('aria-expanded', String(want));
      if (want) {
        void api.codexDotHide?.();
        void refreshRemote({ includeDot: true });
      } else {
        closePreviewDialog();
        syncBounds(false);
      }
    }

    async function runRemoteAction(action) {
      if (pcBusy || typeof api.codexDotRemoteAction !== 'function') return;
      pcBusy = true;
      const targetName = dotDisplayName || 'Dot';
      renderRemoteSnapshot(latestRemote,
        action === 'start' ? `Registering this PC and connecting to ${targetName}…`
          : action === 'attach' ? `Attaching this PC to ${targetName}…`
            : action === 'detach' ? `Disconnecting and detaching this PC from ${targetName}…`
              : `Disconnecting this PC from ${targetName}…`);
      try {
        const res = await api.codexDotRemoteAction(action);
        pcBusy = false;
        renderRemoteSnapshot(res?.snapshot || latestRemote,
          res?.status === 'canceled' ? 'Action canceled.' : (res?.message || ''));
        if (res?.computer) renderComputerSnapshot(res.computer);
      } catch {
        pcBusy = false;
        renderRemoteSnapshot(latestRemote, 'Could not complete the local PC connection request.');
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
        if (typeof res?.dotName === 'string') applyDotName(res.dotName);
        if (res?.surface) updateSurfaceUi(res.surface);
        if (res?.remote) renderRemoteSnapshot(res.remote);
      } catch { /* ignore */ }
      syncBounds(true);
      void refreshRemote({ includeDot: true });
    }

    async function deactivate({ notify = false } = {}) {
      if (!active && view.hidden) return;
      active = false;
      pcDrawerOpen = false;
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

    if (computerTargetSelect) {
      computerTargetSelect.addEventListener('focus', () => { computerEditing = true; });
      computerTargetSelect.addEventListener('blur', () => { computerEditing = false; });
    }
    if (computerModeSelect) {
      computerModeSelect.addEventListener('focus', () => { computerEditing = true; });
      computerModeSelect.addEventListener('blur', () => { computerEditing = false; });
    }
    if (computerApplyBtn) {
      computerApplyBtn.addEventListener('click', async () => {
        if (computerBusy || typeof api.codexDotComputerAction !== 'function') return;
        const target = computerTargetSelect?.value === 'private' ? 'private' : 'current';
        const mode = computerModeSelect?.value === 'always' ? 'always' : 'session';
        computerBusy = true;
        computerEditing = false;
        renderComputerSnapshot(latestComputer, 'Requesting permission…');
        try {
          const res = await api.codexDotComputerAction('grant', { mode, target });
          computerBusy = false;
          if (res?.status === 'canceled') {
            renderComputerSnapshot(res.computer || latestComputer, 'Canceled.');
          } else if (res?.status === 'ready') {
            renderComputerSnapshot(res.computer || latestComputer);
          } else {
            renderComputerSnapshot(res?.computer || latestComputer, res?.message || 'Could not grant Dot desktop access.');
          }
        } catch {
          computerBusy = false;
          renderComputerSnapshot(latestComputer, 'Could not grant Dot desktop access.');
        }
      });
    }
    if (computerRevokeBtn) {
      computerRevokeBtn.addEventListener('click', async () => {
        if (computerBusy || typeof api.codexDotComputerAction !== 'function') return;
        computerBusy = true;
        renderComputerSnapshot(latestComputer, 'Revoking…');
        try {
          const res = await api.codexDotComputerAction('revoke', null);
          computerBusy = false;
          renderComputerSnapshot(res?.computer || latestComputer);
        } catch {
          computerBusy = false;
          renderComputerSnapshot(latestComputer, 'Could not revoke Dot desktop access.');
        }
      });
    }
    if (computerPreviewBtn) {
      computerPreviewBtn.addEventListener('click', async () => {
        if (computerBusy || typeof api.codexDotComputerPreview !== 'function') return;
        computerBusy = true;
        renderComputerSnapshot(latestComputer, 'Preparing private desktop…');
        try {
          const res = await api.codexDotComputerPreview();
          computerBusy = false;
          if (res?.status === 'ready' && res?.image?.data) {
            if (computerPreviewImage) {
              computerPreviewImage.src = `data:${res.image.mimeType || 'image/png'};base64,${res.image.data}`;
            }
            if (computerPreviewStatus) {
              computerPreviewStatus.textContent = res.sharedFolder ? `Shared folder: ${res.sharedFolder}` : '';
            }
            if (computerPreviewDialog && !computerPreviewDialog.open) {
              computerPreviewDialog.showModal?.();
            }
            renderComputerSnapshot(latestComputer);
          } else {
            renderComputerSnapshot(latestComputer, res?.message || 'Could not preview private desktop.');
          }
        } catch {
          computerBusy = false;
          renderComputerSnapshot(latestComputer, 'Could not preview private desktop.');
        }
      });
    }
    if (computerPreviewCloseBtn) {
      computerPreviewCloseBtn.addEventListener('click', () => closePreviewDialog());
    }
    if (computerPreviewDialog) {
      computerPreviewDialog.addEventListener('close', () => {
        if (computerPreviewImage) computerPreviewImage.removeAttribute('src');
        if (computerPreviewStatus) computerPreviewStatus.textContent = '';
      });
    }
    pcRefreshBtn?.addEventListener('click', () => { void refreshRemote({ includeDot: true }); });
    pcStartBtn?.addEventListener('click', () => {
      const action = pcStartBtn.dataset.action === 'attach' ? 'attach' : 'start';
      void runRemoteAction(action);
    });
    pcStopBtn?.addEventListener('click', () => { void runRemoteAction('stop'); });
    pcDetachBtn?.addEventListener('click', () => { void runRemoteAction('detach'); });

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
        if (res?.enabled) void refreshRemote({ includeDot: false });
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
    const enableStatus = el('p', 'omp-settings-inline-status',
      'Disabled by default. Enabling opens no network connection until you click Dot in the sidebar.');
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
    const clearCopy = el('span', '', 'Clear Dot cookies, storage, and microphone grant');
    const clearBtn = el('button', '', 'Clear Dot session…');
    clearBtn.id = 'settings-codex-dot-clear';
    clearBtn.type = 'button';
    clearRow.append(clearCopy, clearBtn);
    const sessionStatus = el('p', 'omp-settings-inline-status', '');
    sessionStatus.setAttribute('role', 'status');

    const sessionCard = el('div', 'omp-settings-card');
    sessionCard.append(persistRow.row, clearRow, sessionStatus);

    const pcCard = el('div', 'omp-settings-card');
    const pcIntro = el('p', 'omp-settings-inline-status',
      'To connect this Linux PC to Dot without opening Codex Desktop, OMP Desktop checks `~/.codex/auth.json` read-only and spawns your unmodified installed `codex exec-server` on demand. No credentials are copied and the process stops when you disconnect or quit.');
    const pcSummary = el('dl', 'codex-dot-settings-dl');
    const authDd = el('dd', '', 'Checking…');
    const cliDd = el('dd', '', 'Checking…');
    const execDd = el('dd', '', 'Checking…');
    for (const [label, dd] of [['Codex sign-in', authDd], ['Installed CLI', cliDd], ['This PC', execDd]]) {
      const row = el('div', 'codex-dot-settings-dl-row');
      row.append(el('dt', '', label), dd);
      pcSummary.append(row);
    }
    const pcActions = el('div', 'codex-dot-settings-actions');
    const recheckBtn = el('button', '', 'Recheck local Codex');
    recheckBtn.id = 'settings-codex-dot-recheck';
    recheckBtn.type = 'button';
    const pcStatus = el('p', 'omp-settings-inline-status', '');
    pcStatus.setAttribute('role', 'status');
    pcActions.append(recheckBtn);
    pcCard.append(pcIntro, pcSummary, pcActions, pcStatus);

    root.append(
      el('h3', 'omp-settings-group-label', 'Codex Dot (experimental)'),
      enableCard,
      el('h3', 'omp-settings-group-label', 'Session & privacy'),
      sessionCard,
      el('h3', 'omp-settings-group-label', 'Local PC connection'),
      pcCard,
    );

    let loading = false;

    function applyRemote(remote) {
      if (!remote) return;
      authDd.textContent = remote.auth?.available
        ? `Signed in${remote.auth.planType ? ` (${remote.auth.planType})` : ''} (read-only)`
        : (remote.auth?.status === 'expired' ? 'Sign-in expired' : remote.auth?.status === 'missing' ? 'Not signed in' : 'Unavailable');
      cliDd.textContent = remote.cli?.available
        ? `${remote.cli.version || 'codex'}${remote.cli.source === 'codex-desktop' ? ' (Codex Desktop)' : ''}${remote.cli.execServerSupported ? ' · exec-server ready' : ' · update needed'}`
        : 'Not found';
      execDd.textContent = formatExecutorStateText(remote.executor || {});
      pcStatus.textContent = remote.executor?.message || remote.auth?.message || '';
    }

    async function load() {
      if (loading) return;
      loading = true;
      try {
        const [st, remote] = await Promise.all([
          api.codexDotStatus?.().catch(() => null),
          api.codexDotRemoteStatus?.(false).catch(() => null),
        ]);
        if (st && st.status === 'ready') {
          enableRow.toggle.checked = Boolean(st.enabled);
          enableRow.toggle.disabled = false;
          persistRow.toggle.checked = st.persistSession !== false;
          persistRow.toggle.disabled = false;
          const dotLabel = st.dotName || 'Dot';
          enableStatus.textContent = st.enabled
            ? `${dotLabel} is shown in the left sidebar. Click ${dotLabel} there to open your single persistent assistant, Live voice call, cloud computer, or Connect PC controls.`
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
            ? `${res.dotName || 'Dot'} is now available in the left sidebar.`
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
            ? 'Dot stays signed in across restarts in the shared embedded browser session.'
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
        if (res?.status === 'cleared') onStateChange(res);
      } catch {
        sessionStatus.textContent = 'Could not clear Codex Dot session.';
      } finally {
        clearBtn.disabled = false;
      }
    });

    recheckBtn.addEventListener('click', async () => {
      recheckBtn.disabled = true;
      pcStatus.textContent = 'Rechecking local Codex sign-in and CLI…';
      try {
        const remote = await api.codexDotRemoteStatus?.(false);
        applyRemote(remote);
      } catch {
        pcStatus.textContent = 'Could not inspect the local PC Dot connector.';
      } finally {
        recheckBtn.disabled = false;
      }
    });

    return { element: root, load };
  };
})();
