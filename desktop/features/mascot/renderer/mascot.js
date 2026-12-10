(() => {
  'use strict';

  const PIP_SIZE = 96;
  const IDLE_COLS = {
    'frames/idle/00-neutral.png': 0,
    'frames/idle/01-inhale.png': 1,
    'frames/idle/02-look-left.png': 2,
    'frames/idle/03-half-blink.png': 3,
    'frames/idle/04-blink.png': 4,
    'frames/idle/05-reopen.png': 5,
    'frames/idle/06-look-right.png': 6,
    'frames/idle/07-happy.png': 7,
  };
  const HOVER_COLS = {
    'frames/hover/00-neutral.png': 0,
    'frames/hover/01-crouch.png': 1,
    'frames/hover/02-takeoff.png': 2,
    'frames/hover/03-apex.png': 3,
    'frames/hover/04-wave.png': 4,
    'frames/hover/05-descent.png': 5,
    'frames/hover/06-landing.png': 6,
    'frames/hover/07-recover.png': 7,
  };

  const root = document.getElementById('mascot-root');
  const bubbleEl = document.getElementById('mascot-bubble');
  const bubbleTitle = document.getElementById('mascot-bubble-title');
  const bubbleText = document.getElementById('mascot-bubble-text');
  const bubbleOpenBtn = document.getElementById('mascot-bubble-open');
  const bubbleCloseBtn = document.getElementById('mascot-bubble-close');
  const followupForm = document.getElementById('mascot-followup');
  const followupInput = document.getElementById('mascot-followup-input');
  const followupSend = document.getElementById('mascot-followup-send');
  const pipStage = document.getElementById('pip-stage');
  const pipSprite = document.getElementById('pip-sprite');
  const workingBadge = document.getElementById('pip-working-badge');
  const unreadDot = document.getElementById('pip-unread-dot');

  let player = null;
  let currentState = null;
  let lastJumpSeq = 0;
  let hoverLeaveTimer = null;
  let currentLayoutMode = 'compact';
  let sendingFollowUp = false;

  function renderFrame(file) {
    let row = 0;
    let col = 0;
    if (Object.prototype.hasOwnProperty.call(HOVER_COLS, file)) {
      row = 1;
      col = HOVER_COLS[file];
    } else if (Object.prototype.hasOwnProperty.call(IDLE_COLS, file)) {
      row = 0;
      col = IDLE_COLS[file];
    }
    pipSprite.style.backgroundPosition = `${-col * PIP_SIZE}px ${-row * PIP_SIZE}px`;
  }

  function createPlayer(manifest) {
    let timer = null;
    let running = false;
    let mode = 'idle';
    let index = 0;

    function draw() {
      const animation = manifest.animations[mode];
      const step = animation.steps[index];
      renderFrame(step.file);
      timer = window.setTimeout(() => {
        index += 1;
        if (index === animation.steps.length) {
          index = 0;
          if (!animation.loop) mode = 'idle';
        }
        draw();
      }, step.durationMs);
    }

    return {
      start() {
        if (running) return;
        running = true;
        draw();
      },
      jump() {
        if (!running || mode === 'hover') return false;
        window.clearTimeout(timer);
        mode = 'hover';
        index = 0;
        draw();
        return true;
      },
      stop() {
        window.clearTimeout(timer);
        timer = null;
        running = false;
        mode = 'idle';
        index = 0;
        renderFrame(manifest.defaultFrame);
      },
    };
  }

  function syncLayoutMode() {
    const bubbleVisible = !bubbleEl.hidden;
    const hoverOrInput = root.classList.contains('is-hover') || root.classList.contains('is-input-active');
    const nextMode = bubbleVisible ? 'bubble' : hoverOrInput ? 'hover' : 'compact';
    if (nextMode !== currentLayoutMode) {
      currentLayoutMode = nextMode;
      window.ompMascot?.setLayoutMode(nextMode);
    }
  }

  function updateInputActiveClass() {
    const active = document.activeElement === followupInput || followupInput.value.trim().length > 0;
    root.classList.toggle('is-input-active', active);
    syncLayoutMode();
  }

  function setHover(isHovering) {
    if (hoverLeaveTimer) {
      window.clearTimeout(hoverLeaveTimer);
      hoverLeaveTimer = null;
    }
    if (isHovering) {
      root.classList.add('is-hover');
      syncLayoutMode();
    } else {
      hoverLeaveTimer = window.setTimeout(() => {
        hoverLeaveTimer = null;
        root.classList.remove('is-hover');
        syncLayoutMode();
      }, 320);
    }
  }

  function applyState(state) {
    if (!state) return;
    currentState = state;

    if (!player && state.manifest) {
      player = createPlayer(state.manifest);
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      if (reduced) {
        renderFrame(state.manifest.defaultFrame);
      } else {
        player.start();
      }
    }

    const isWorking = state.status === 'working' || state.busyCount > 0;
    workingBadge.hidden = !isWorking;

    const note = state.latestNotification;
    const showBubble = Boolean(state.notificationVisible && note);
    bubbleEl.hidden = !showBubble;
    bubbleEl.classList.toggle('is-error', note?.kind === 'error');
    if (note) {
      bubbleTitle.textContent = note.workspaceName
        ? `${note.chatTitle} · ${note.workspaceName}`
        : note.chatTitle;
      bubbleText.textContent = note.text;
    }

    unreadDot.hidden = isWorking || showBubble || !state.unreadNotification;

    const targetName = state.activeChat?.chatTitle || note?.chatTitle || '';
    followupInput.placeholder = isWorking
      ? 'Working… send follow-up'
      : targetName
        ? `Follow up (${targetName.slice(0, 18)})…`
        : 'Follow up…';

    if (typeof state.jumpSeq === 'number' && state.jumpSeq > lastJumpSeq) {
      lastJumpSeq = state.jumpSeq;
      player?.jump();
    }

    syncLayoutMode();
  }

  // Hover management across the mascot window
  root.addEventListener('pointerenter', () => setHover(true));
  root.addEventListener('pointerleave', () => setHover(false));

  // Pip hover jump & right-click context menu (left-click drag is handled natively via -webkit-app-region: drag)
  pipStage.addEventListener('pointerenter', () => {
    setHover(true);
    player?.jump();
  });

  pipStage.addEventListener('contextmenu', event => {
    event.preventDefault();
    window.ompMascot?.showContextMenu();
  });

  // Bubble actions
  bubbleOpenBtn.addEventListener('click', () => {
    window.ompMascot?.openMainWindow(currentState?.latestNotification?.sessionId || '');
  });

  bubbleCloseBtn.addEventListener('click', () => {
    bubbleEl.hidden = true;
    window.ompMascot?.dismissNotification();
    syncLayoutMode();
  });

  // Follow-up input bar
  followupInput.addEventListener('focus', updateInputActiveClass);
  followupInput.addEventListener('blur', updateInputActiveClass);
  followupInput.addEventListener('input', updateInputActiveClass);
  followupInput.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      followupInput.value = '';
      followupInput.blur();
      updateInputActiveClass();
    }
  });

  followupForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (sendingFollowUp) return;
    const text = followupInput.value.trim();
    if (!text) return;
    sendingFollowUp = true;
    followupSend.disabled = true;
    try {
      const result = await window.ompMascot?.sendFollowUp(text);
      if (result?.status === 'sent' || result?.status === 'ok') {
        followupInput.value = '';
        followupInput.blur();
        updateInputActiveClass();
        player?.jump();
      } else if (result?.message) {
        bubbleTitle.textContent = 'OMP Mascot';
        bubbleText.textContent = result.message;
        bubbleEl.classList.add('is-error');
        bubbleEl.hidden = false;
        syncLayoutMode();
      }
    } finally {
      sendingFollowUp = false;
      followupSend.disabled = false;
    }
  });

  // Bootstrap state & subscribe to updates
  if (window.ompMascot) {
    window.ompMascot.onState(applyState);
    void window.ompMascot.getState().then(applyState);
  }
})();
