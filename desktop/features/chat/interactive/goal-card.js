(function installGoalCard(global) {
  'use strict';

  function formatTokens(n) {
    if (!Number.isFinite(n) || n < 0) return '0';
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e3) return `${n >= 1e4 ? Math.round(n / 1e3) : (n / 1e3).toFixed(1)}K`;
    return String(n);
  }

  function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    const s = Math.round(seconds);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    if (m < 60) return rem ? `${m}m ${rem}s` : `${m}m`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }

  function createGoalCard({ root, onEdit, onTogglePause, onDrop }) {
    const statusBadge = root.querySelector('#goal-card-status');
    const metaEl = root.querySelector('#goal-card-meta');
    const objectiveEl = root.querySelector('#goal-card-objective');
    const progressWrap = root.querySelector('#goal-card-progress');
    const progressFill = root.querySelector('#goal-card-progress-fill');
    const editBtn = root.querySelector('#goal-card-edit');
    const toggleBtn = root.querySelector('#goal-card-toggle');
    const toggleIcon = root.querySelector('#goal-card-toggle-icon');
    const dropBtn = root.querySelector('#goal-card-drop');
    const dismissBtn = root.querySelector('#goal-card-dismiss');

    let current = null;
    let busy = false;
    let expanded = false;

    const STATUS_LABELS = {
      active: 'Active',
      paused: 'Paused',
      completed: 'Completed',
      'budget-limited': 'Budget limit',
    };

    function paint() {
      if (!current) {
        root.hidden = true;
        delete root.dataset.status;
        return;
      }
      const st = current.status || 'active';
      const terminal = st === 'completed' || st === 'budget-limited';
      const paused = st === 'paused';
      root.hidden = false;
      root.dataset.status = st;

      statusBadge.textContent = STATUS_LABELS[st] || st;
      objectiveEl.textContent = current.objective || (terminal ? 'Goal finished.' : '');
      objectiveEl.classList.toggle('is-expanded', expanded);

      const parts = [];
      if (current.tokenBudget) {
        parts.push(`${formatTokens(current.tokensUsed || 0)} / ${formatTokens(current.tokenBudget)} tokens`);
      } else if (current.tokensUsed > 0) {
        parts.push(`${formatTokens(current.tokensUsed)} tokens`);
      }
      const dur = formatDuration(current.timeUsedSeconds);
      if (dur) parts.push(dur);
      metaEl.textContent = parts.join(' · ');

      if (current.tokenBudget > 0) {
        const pct = Math.min(100, Math.round(((current.tokensUsed || 0) / current.tokenBudget) * 100));
        progressWrap.hidden = false;
        progressFill.style.width = `${pct}%`;
        progressFill.dataset.level = pct >= 100 || st === 'budget-limited' ? 'high' : pct >= 70 ? 'warn' : 'normal';
      } else {
        progressWrap.hidden = true;
      }

      editBtn.hidden = terminal;
      toggleBtn.hidden = terminal;
      dropBtn.hidden = terminal;
      dismissBtn.hidden = !terminal;

      editBtn.disabled = busy;
      toggleBtn.disabled = busy;
      dropBtn.disabled = busy;

      if (!terminal) {
        toggleBtn.title = paused ? 'Resume goal' : 'Pause goal';
        toggleBtn.setAttribute('aria-label', toggleBtn.title);
        toggleIcon.setAttribute('href', paused ? '#i-play' : '#i-pause');
      }
    }

    objectiveEl.addEventListener('click', () => {
      expanded = !expanded;
      objectiveEl.classList.toggle('is-expanded', expanded);
    });
    editBtn.addEventListener('click', () => { if (current && !busy) onEdit?.(current); });
    toggleBtn.addEventListener('click', () => { if (current && !busy) onTogglePause?.(current); });
    dropBtn.addEventListener('click', () => { if (current && !busy) onDrop?.(current); });
    dismissBtn.addEventListener('click', () => { current = null; expanded = false; paint(); });

    return {
      update(goal) {
        current = goal && typeof goal === 'object' ? { ...goal } : null;
        if (!current) expanded = false;
        paint();
      },
      setBusy(next) {
        busy = Boolean(next);
        paint();
      },
      clear() {
        current = null;
        expanded = false;
        paint();
      },
      get current() { return current; },
    };
  }

  global.createGoalCard = createGoalCard;
})(window);
