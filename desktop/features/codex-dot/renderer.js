'use strict';

(function initCodexDotFeature() {
  const el = (tag, cls, textValue) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (textValue !== undefined) node.textContent = textValue;
    return node;
  };

  function isVerifiedAttachment(executor = {}) {
    return executor.attachmentVerified !== undefined
      ? executor.attachmentVerified === true
      : executor.dotAttached === true;
  }

  function formatExecutorStateText(executor = {}) {
    const nameNote = executor.displayName ? ` · ${executor.displayName}` : '';
    const dotLabel = executor.dotName || 'Dot';
    if (executor.state === 'connected') {
      if (isVerifiedAttachment(executor)) return `Connected to ${dotLabel}${nameNote}`;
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
    view,
    headerTitle,
    chatToggle = null,
    chatError = null,
    landingView = null,
    connectionSettingsBtn = null,
    stage,
    stageMessage,
    backBtn,
    reloadBtn,
    homeBtn,
    externalBtn,
    settingsBtn,
    returnBtn,
    micIndicator,
    pcToggleBtn,
    pcStatusLabel,
    pcDrawerBadge,
    pcAuthState,
    pcCliState,
    pcDaemonState,
    pcMessage,
    pcRefreshBtn,
    pcStartBtn,
    pcStartupBtn,
    pcStartupStatus,
    pcStopBtn,
    pcDetachBtn,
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
    onProviderState = () => {},
    onReturn = () => {},
    onOpenSettings = () => {},
  }) {
    if (!api || !view || !stage) {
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
        refreshSettings: async () => {},
        setSettingsVisible: () => {},
      };
    }

    let enabled = false;
    let active = false;
    let paused = false;
    let settingsVisible = false;
    let settingsPresentationGen = 0;
    const chatToggleEl = chatToggle || view.querySelector('#codex-dot-chat-toggle');
    const chatErrorEl = chatError || view.querySelector('#codex-dot-chat-error');
    let workspaceReady = false;
    let opening = false;
    let chatOpen = false;
    let chatBusy = false;
    let generation = 0;
    let pcBusy = false;
    let startupAccess = {};
    function renderStartup() {
      if (!pcStartupBtn) return;
      const on = startupAccess.enabled === true;
      pcStartupBtn.setAttribute('aria-checked', String(on));
      pcStartupBtn.disabled = pcBusy || (!on && !startupAccess.canEnable);
      if (pcStartupStatus) pcStartupStatus.textContent = startupAccess.message ||
        (on ? (startupAccess.matchingScope ? 'On for this Dot and profile.' : 'Saved for a different profile; not active here.')
          : 'Off. Connect this PC first to enable. Computer Use and OMP access have separate permissions.');
    }
    let computerBusy = false;
    let computerEditing = false;
    let latestComputer = null;
    let refreshInFlight = null;
    let refreshInFlightDot = false;
    let latestRemote = null;
    let dotDisplayName = '';
    let latestConnected = false;
    let latestPending = false;
    let latestMediaGranted = false;
    let layoutRaf = 0;

    function emitProviderState() {
      onProviderState({
        enabled,
        name: dotDisplayName || 'Dot',
        connected: latestConnected,
        pending: latestPending,
        mediaGranted: latestMediaGranted,
      });
    }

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

    function setSettingsVisible(nextVisible) {
      const next = Boolean(nextVisible);
      if (!next && settingsVisible) {
        settingsPresentationGen += 1;
        closePreviewDialog();
      }
      settingsVisible = next;
    }

    function applyDotName(nextName) {
      const clean = typeof nextName === 'string' ? nextName.trim().slice(0, 64) : '';
      dotDisplayName = clean;
      const label = dotDisplayName || 'Dot';
      if (headerTitle) headerTitle.textContent = label;
      if (homeBtn) {
        homeBtn.title = `Go to ${label} home`;
        homeBtn.setAttribute('aria-label', `Go to ${label} home`);
      }
      if (view) view.setAttribute('aria-label', label);
      emitProviderState();
    }

    function setNavVisible(nextEnabled) {
      enabled = Boolean(nextEnabled);
      emitProviderState();
      if (!enabled && active) {
        void deactivate({ notify: true });
      }
    }

    function renderChatMode() {
      const showingStage = active && !opening && workspaceReady && chatOpen;
      const showingLanding = active && !opening && !chatOpen;
      stage.hidden = !showingStage;
      if (landingView) landingView.hidden = !showingLanding;
      if (pcToggleBtn) {
        pcToggleBtn.hidden = !active || opening;
      }
      for (const button of [reloadBtn, homeBtn, externalBtn]) {
        if (button) button.hidden = !showingStage;
      }
      if (backBtn && !showingStage) backBtn.hidden = true;
      if (chatToggleEl) {
        chatToggleEl.textContent = chatOpen ? 'Close chat' : 'Open chat';
        chatToggleEl.title = chatOpen ? 'Unload the chat browser without disconnecting this PC' : 'Load the embedded Dot chat';
        chatToggleEl.disabled = !workspaceReady || chatBusy || opening;
        chatToggleEl.setAttribute('aria-expanded', String(chatOpen));
        chatToggleEl.classList.toggle('primary', !chatOpen && latestConnected);
      }
      if (pcStartBtn) {
        pcStartBtn.classList.toggle('primary', !latestConnected);
      }
    }

    function updateSurfaceUi(surface) {
      if (!surface) return;
      const nextMedia = Boolean(surface.mediaGranted);
      if (micIndicator) micIndicator.hidden = !nextMedia;
      if (nextMedia !== latestMediaGranted) {
        latestMediaGranted = nextMedia;
        emitProviderState();
      }
      if (backBtn) {
        const canGoBack = Boolean(surface.canGoBack);
        backBtn.disabled = !canGoBack;
        backBtn.hidden = !chatOpen || !canGoBack;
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
      const isAttached = isConnected && isVerifiedAttachment(executor);
      const isPending = executor.state === 'connecting' || executor.state === 'reconnecting' ||
        (isConnected && executor.dotAttached === false);

      let pillText = 'PC disconnected';
      if (isAttached) pillText = 'PC connected';
      else if (isConnected && executor.dotAttached === false) pillText = 'Attach PC';
      else if (isConnected) pillText = 'PC online';
      else if (executor.state === 'connecting') pillText = 'Connecting…';
      else if (executor.state === 'reconnecting') pillText = 'Reconnecting…';
      else if (!snapshot) pillText = 'Checking PC…';
      else if (!cli.available) pillText = 'CLI missing';
      else if (!cli.execServerSupported) pillText = 'Update CLI';
      else if (!auth.available) pillText = 'Sign in CLI';

      if (pcStatusLabel) pcStatusLabel.textContent = pillText;
      if (pcToggleBtn) {
        pcToggleBtn.classList.toggle('is-connected', isAttached);
        pcToggleBtn.classList.toggle('is-pending', isPending || (isConnected && !isAttached));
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
        pcDrawerBadge.classList.toggle('is-connected', isAttached);
        pcDrawerBadge.classList.toggle('is-pending', isPending || (isConnected && !isAttached));
      }
      latestConnected = isAttached;
      latestPending = isPending;
      emitProviderState();
      renderChatMode();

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
      renderStartup();
      if (snapshot?.computer && !computerBusy) renderComputerSnapshot(snapshot.computer);
    }

    function applyState(state, { fromOpen = false } = {}) {
      if (!state || typeof state !== 'object') return;
      setNavVisible(state.enabled === true);
      if (state.startupConnection) { startupAccess = state.startupConnection; renderStartup(); }
      if (typeof state.dotName === 'string') applyDotName(state.dotName);
      if (typeof state.chatOpen === 'boolean') {
        chatOpen = state.chatOpen;
      }
      if (state.surface) {
        updateSurfaceUi(state.surface);
      } else if (state.chatOpen === false && latestMediaGranted) {
        latestMediaGranted = false;
        if (micIndicator) micIndicator.hidden = true;
        emitProviderState();
      }
      if (state.remote && !pcBusy) renderRemoteSnapshot(state.remote);
      if (state.computer && !computerBusy) renderComputerSnapshot(state.computer);
      if (active && !opening) {
        renderChatMode();
        if (workspaceReady && (fromOpen || state.active === true)) {
          syncBounds(false);
        }
      }
    }

    function shouldShowSurface() {
      if (!enabled || !active || opening || !workspaceReady || !chatOpen || paused || view.hidden) return false;
      const rect = stage.getBoundingClientRect();
      const x = Math.max(0, Math.ceil(rect.left));
      const y = Math.max(0, Math.ceil(rect.top));
      const right = Math.floor(rect.right);
      const bottom = Math.floor(rect.bottom);
      return (right - x) >= 32 && (bottom - y) >= 32;
    }

    function flushBounds(focus = false) {
      layoutRaf = 0;
      if (!active || !workspaceReady || !chatOpen) return;
      if (!shouldShowSurface()) {
        void api.codexDotHide?.(false);
        return;
      }
      const rect = stage.getBoundingClientRect();
      const x = Math.max(0, Math.ceil(rect.left));
      const y = Math.max(0, Math.ceil(rect.top));
      const right = Math.floor(rect.right);
      const bottom = Math.floor(rect.bottom);
      const width = right - x;
      const height = bottom - y;
      if (width < 32 || height < 32) {
        void api.codexDotHide?.(false);
        return;
      }
      const bounds = {
        x,
        y,
        width,
        height,
        ...(focus ? { focus: true } : {}),
      };
      void api.codexDotLayout?.(bounds);
    }

    function syncBounds(focus = false, { immediate = false } = {}) {
      if (!active || opening || !workspaceReady || !chatOpen) return;
      if (!shouldShowSurface()) {
        if (layoutRaf) { cancelAnimationFrame(layoutRaf); layoutRaf = 0; }
        void api.codexDotHide?.(false);
        return;
      }
      if (focus || immediate) {
        if (layoutRaf) { cancelAnimationFrame(layoutRaf); layoutRaf = 0; }
        flushBounds(Boolean(focus));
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
          if (refreshInFlight !== run) return;
          pcBusy = false;
          renderRemoteSnapshot(result, statusOverride);
        } catch {
          if (refreshInFlight !== run) return;
          pcBusy = false;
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

    async function toggleChat() {
      if (!active || !workspaceReady || chatBusy) return;
      const epoch = generation;
      const wantOpen = !chatOpen;
      chatBusy = true;
      if (chatErrorEl) { chatErrorEl.textContent = ''; chatErrorEl.hidden = true; }
      renderChatMode();
      try {
        const res = await api.codexDotControl(wantOpen ? 'open-chat' : 'close-chat');
        if (epoch !== generation) return;
        if (res?.status !== 'ok' || res.chatOpen !== wantOpen) {
          throw new Error('Chat transition unavailable');
        }
        applyState(res);
        if (wantOpen) syncBounds(true);
      } catch {
        if (epoch !== generation) return;
        const text = wantOpen ? 'Could not open the chat browser. Try Open chat again.' : 'Could not close the chat browser. Try Close chat again.';
        if (chatErrorEl) { chatErrorEl.textContent = text; chatErrorEl.hidden = false; }
        syncBounds();
      } finally {
        if (epoch === generation) {
          chatBusy = false;
          renderChatMode();
        }
      }
    }

    async function runRemoteAction(action) {
      if (pcBusy || typeof api.codexDotRemoteAction !== 'function') return;
      pcBusy = true;
      const targetName = dotDisplayName || 'Dot';
      renderRemoteSnapshot(latestRemote,
        action.startsWith('startup-') ? 'Updating startup preference…' : action === 'start' ? `Registering this PC and connecting to ${targetName}…`
          : action === 'attach' ? `Attaching this PC to ${targetName}…`
            : action === 'detach' ? `Disconnecting and detaching this PC from ${targetName}…`
              : `Disconnecting this PC from ${targetName}…`);
      try {
        const res = await api.codexDotRemoteAction(action);
        pcBusy = false;
        if (res?.startupConnection) { startupAccess = res.startupConnection; renderStartup(); }
        renderRemoteSnapshot(res?.snapshot || latestRemote,
          res?.status === 'canceled' ? 'Action canceled.' : (res?.message || ''));
        if (res?.computer) renderComputerSnapshot(res.computer);
      } catch {
        pcBusy = false;
        renderRemoteSnapshot(latestRemote, 'Could not complete the local PC connection request.');
      }
    }

    async function activate({ reacquire = false } = {}) {
      if (!enabled) return;
      if (active && !reacquire) {
        if (chatOpen && workspaceReady) syncBounds(true);
        return;
      }
      active = true;
      paused = false;
      opening = true;
      const epoch = ++generation;
      workspaceReady = false;
      chatBusy = false;
      if (layoutRaf) { cancelAnimationFrame(layoutRaf); layoutRaf = 0; }
      if (chatErrorEl) { chatErrorEl.textContent = ''; chatErrorEl.hidden = true; }
      view.hidden = false;
      renderChatMode();
      try {
        const res = await api.codexDotOpen?.();
        if (epoch !== generation) return;
        if (res?.status === 'disabled') {
          opening = false;
          await deactivate({ notify: true });
          return;
        }
        workspaceReady = res?.status === 'ready';
        opening = false;
        applyState(res, { fromOpen: true });
      } catch {
        if (epoch !== generation) return;
        opening = false;
      }
      if (epoch !== generation) return;
      renderChatMode();
      if (workspaceReady && chatOpen) syncBounds(false);
      if (!workspaceReady && chatErrorEl) {
        chatErrorEl.textContent = 'Chat is unavailable. Reopen AI Assistant to retry.';
        chatErrorEl.hidden = false;
      }
      void refreshRemote({ includeDot: true });
    }

    async function deactivate({ notify = false } = {}) {
      if (!active && view.hidden) return;
      active = false;
      opening = false;
      const epoch = ++generation;
      workspaceReady = false;
      chatBusy = false;
      if (layoutRaf) { cancelAnimationFrame(layoutRaf); layoutRaf = 0; }
      renderChatMode();
      view.hidden = true;
      try { await api.codexDotHide?.(true); } catch { /* ignore */ }
      if (notify && epoch === generation) onReturn();
    }

    function pauseSurface() {
      paused = true;
      if (layoutRaf) { cancelAnimationFrame(layoutRaf); layoutRaf = 0; }
      if (active && chatOpen) void api.codexDotHide?.(false);
    }

    function resumeSurface() {
      paused = false;
      if (active) syncBounds(false);
    }

    backBtn?.addEventListener('click', () => { void api.codexDotControl?.('back'); });
    reloadBtn?.addEventListener('click', () => { void api.codexDotControl?.('reload'); });
    homeBtn?.addEventListener('click', () => { void api.codexDotControl?.('home'); });
    externalBtn?.addEventListener('click', () => { void api.codexDotControl?.('external'); });
    settingsBtn?.addEventListener('click', () => { onOpenSettings('ai-assistant', settingsBtn); });
    returnBtn?.addEventListener('click', () => { onReturn(); });
    chatToggleEl?.addEventListener('click', () => { void toggleChat(); });
    pcToggleBtn?.addEventListener('click', () => { onOpenSettings('ai-assistant', pcToggleBtn); });
    connectionSettingsBtn?.addEventListener('click', () => { onOpenSettings('ai-assistant', connectionSettingsBtn); });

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
        const presGen = settingsPresentationGen;
        renderComputerSnapshot(latestComputer, 'Preparing private desktop…');
        try {
          const res = await api.codexDotComputerPreview();
          computerBusy = false;
          if (!settingsVisible || presGen !== settingsPresentationGen) {
            renderComputerSnapshot(res?.computer || latestComputer);
            return;
          }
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
    pcStartupBtn?.addEventListener('click', () => { void runRemoteAction(startupAccess.enabled ? 'startup-off' : 'startup-on'); });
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
      refreshSettings: () => refreshRemote({ includeDot: false }),
      setSettingsVisible,
    };
  };

  window.createAssistantSettingsCard = function createAssistantSettingsCard({
    api,
    makeToggleRow,
    assistantControls = null,
    onStateChange = () => {},
  }) {
    const root = el('section', 'omp-settings-browser-card assistant-settings-page');
    root.dataset.testid = 'ai-assistant-settings-card';
    root.hidden = true;

    const overviewIntro = el('p', 'omp-settings-inline-status',
      'Optional integration powered by Codex Dot. Manage app-owned connection, OMP access, and chat session preferences here; provider account settings stay with ChatGPT / Codex.');
    const enableRow = makeToggleRow(
      'settings-codex-dot-enable',
      'Show AI Assistant in left sidebar',
      'Adds the AI Assistant destination (backed by Dot) to the left sidebar without changing OMP sessions or model providers.',
      false,
    );
    const enableStatus = el('p', 'omp-settings-inline-status',
      'Disabled by default. Enabling opens no network connection until you open AI Assistant or connect this PC.');
    enableStatus.id = 'settings-codex-dot-status';
    enableStatus.setAttribute('role', 'status');

    const overviewCard = el('div', 'omp-settings-card');
    overviewCard.append(overviewIntro, enableRow.row, enableStatus);

    const pcCard = el('div', 'omp-settings-card');
    const pcGroup = assistantControls?.querySelector?.('[data-assistant-settings-group="pc"]');
    if (pcGroup) pcCard.append(pcGroup);

    const accessCard = el('div', 'omp-settings-card');
    const accessGroup = assistantControls?.querySelector?.('[data-assistant-settings-group="access"]');
    if (accessGroup) accessCard.append(accessGroup);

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

    const computerCard = el('div', 'omp-settings-card');
    const computerGroup = assistantControls?.querySelector?.('[data-assistant-settings-group="computer"]');
    if (computerGroup) computerCard.append(computerGroup);

    root.append(
      el('h3', 'omp-settings-group-label', 'Overview'),
      overviewCard,
      el('h3', 'omp-settings-group-label', 'PC connection'),
      pcCard,
      el('h3', 'omp-settings-group-label', 'OMP access'),
      accessCard,
      el('h3', 'omp-settings-group-label', 'Chat session & privacy'),
      sessionCard,
      el('h3', 'omp-settings-group-label', 'Advanced · Computer Use'),
      computerCard,
    );

    let loading = false;

    async function load() {
      if (loading) return;
      loading = true;
      try {
        const [st] = await Promise.all([
          api.codexDotStatus?.().catch(() => null),
          api.refreshAssistantSettings?.().catch(() => null),
        ]);
        if (st && st.status === 'ready') {
          enableRow.toggle.checked = Boolean(st.enabled);
          enableRow.toggle.disabled = false;
          persistRow.toggle.checked = st.persistSession !== false;
          persistRow.toggle.disabled = false;
          const dotLabel = st.dotName || 'Dot';
          enableStatus.textContent = st.enabled
            ? `AI Assistant (${dotLabel}) is shown in the left sidebar. Connect this PC and grant OMP access below, or open AI Assistant to start chatting.`
            : 'Disabled. OMP Desktop remains completely independent of Codex until you opt in.';
          onStateChange(st);
        }
      } finally {
        loading = false;
      }
    }

    enableRow.toggle.addEventListener('change', async () => {
      const want = enableRow.toggle.checked;
      enableRow.toggle.disabled = true;
      enableStatus.textContent = want ? 'Enabling AI Assistant…' : 'Disabling AI Assistant…';
      try {
        const res = await api.codexDotSetEnabled?.(want);
        if (res?.status === 'ready') {
          enableRow.toggle.checked = Boolean(res.enabled);
          enableStatus.textContent = res.enabled
            ? `AI Assistant (${res.dotName || 'Dot'}) is now available in the left sidebar.`
            : 'AI Assistant removed from the left sidebar.';
          onStateChange(res);
          void api.refreshAssistantSettings?.().catch(() => null);
        } else {
          enableRow.toggle.checked = !want;
          enableStatus.textContent = 'Could not update AI Assistant preference.';
        }
      } catch {
        enableRow.toggle.checked = !want;
        enableStatus.textContent = 'Could not update AI Assistant preference.';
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

    return { element: root, load };
  };
})();
