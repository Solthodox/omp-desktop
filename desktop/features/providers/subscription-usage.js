/* global window, document */
'use strict';

window.bindSubscriptionUsage = function bindSubscriptionUsage({ currentProfile, currentProject, currentCli, canRead, canPrefetch, read }) {
  const byId = id => document.getElementById('subscription-usage' + id);
  const panel = byId(''), trigger = byId('-trigger'), arc = byId('-arc'), ring = byId('-number');
  const body = byId('-accounts'), status = byId('-status'), refresh = byId('-refresh');
  const stamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  const selectionKey = () => JSON.stringify([currentProfile(), currentProject(), currentCli()]);
  const measurement = w => Number.isFinite(w.remainingPercent) && w.remainingPercent >= 0 && w.remainingPercent <= 100 &&
    !(Number.isFinite(w.resetsAt) && w.resetsAt <= Date.now());
  const accountsOf = result => Array.isArray(result?.accounts) ? result.accounts : [];
  const isStale = result => result?.status === 'stale' || result?.stale;
  let key, snapshot, pending = false, attempted = false, verified = false, seq = 0, expiry, retryTimer, retried = false;

  const node = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  };
  function dated(when) {
    return Number.isFinite(when) && when > 0 && !Number.isNaN(new Date(when).getTime())
      ? stamp.format(when) : '';
  }
  function placeholder(title, description) {
    const group = node('section', null, 'usage-placeholder');
    group.append(node('h3', title), node('p', description));
    body.replaceChildren(group);
  }
  function rateRow(w) {
    const row = node('div', null, 'usage-rate');
    const duration = w.kind === '5h' ? '5-hour limit' : w.kind === 'weekly' ? 'Weekly limit' : '';
    const reported = w.label || '';
    const plain = /^(?:5h|5[- ]?hours?(?: limit)?|7d|7[- ]?days?|week(?:ly)?(?: limit)?|1w|168h|reported limit)$/i.test(reported);
    const name = duration && reported && !plain ? reported + ' · ' + duration : duration || reported || 'Quota window';
    const label = node('span', name, 'usage-rate-name');
    const resetPassed = Number.isFinite(w.resetsAt) && w.resetsAt <= Date.now();
    const valid = measurement(w);
    const p = w.remainingPercent;
    const pct = valid && p > 0 && p < 0.1 ? '<0.1' : valid && p > 99.9 && p < 100 ? '>99.9' : valid ? number.format(p) : '';
    row.append(label, node('strong', valid ? pct + '% remaining' : 'Not reported',
      valid && p <= 10 ? 'usage-value usage-low' : 'usage-value'));
    const reset = dated(w.resetsAt);
    const marker = w.resetLabel === 'expires' ? 'Expires' : w.resetLabel ? 'Updates' : 'Resets';
    const note = [w.model, reset && (resetPassed ? 'Window changed. Refresh for new limits.' : marker + ' ' + reset)].filter(Boolean).join(' · ');
    if (note) row.append(node('span', note, 'usage-rate-detail'));
    return row;
  }
  function renderRing() {
    const windows = accountsOf(snapshot).flatMap(account => account.windows || []).filter(measurement);
    const min = windows.reduce((lowest, w) => Math.min(lowest, w.remainingPercent), Infinity);
    const ready = snapshot?.status === 'ready' && !isStale(snapshot) && Number.isFinite(min);
    const display = ready && min > 0 && min < 1 ? '<1%' : ready && min > 99 && min < 100 ? '>99%' :
      ready ? Math.round(min) + '%' : '–';
    const state = isStale(snapshot) ? 'stale' : ready ? min === 0 ? 'exhausted' : min <= 10 ? 'low' : 'ready' :
      pending ? 'loading' : 'unknown';
    trigger.dataset.state = state;
    ring.textContent = state === 'exhausted' ? '!' : display;
    arc.setAttribute('stroke-dasharray', state === 'loading' ? '25 100' : ready ? min + ' 100' : '0 100');
    const checked = dated(snapshot?.fetchedAt);
    const amount = min === 0 ? '0%' : display;
    const description = ready ? 'Lowest reported quota: ' + amount + ' remaining' :
      state === 'stale' ? 'Reported usage is stale' : pending ? 'Checking limits…' : 'Quota not reported';
    const tooltip = 'Subscription usage: ' + description + (checked ? '. Last checked ' + checked : '') +
      (ready && pending ? '. Refreshing…' : '');
    trigger.title = tooltip;
    trigger.setAttribute('aria-label', tooltip);
  }

  function render() {
    clearTimeout(expiry);
    renderRing();
    const result = snapshot;
    const accounts = accountsOf(result);
    const checked = dated(result?.fetchedAt);
    const checkedLabel = checked ? 'Last checked ' + checked : '';
    const stale = isStale(result);
    refresh.disabled = pending || !canRead();
    body.setAttribute('aria-busy', String(pending));
    status.classList.toggle('usage-warning', !!stale);
    if (!result || !['ready', 'stale'].includes(result.status)) {
      if (pending) placeholder('Checking usage…', 'Reading limits from OMP.');
      else if (!canRead()) placeholder('Usage unavailable', 'Complete OMP setup and select a profile.');
      else if (!result) placeholder('Usage not checked', 'Refresh to read subscription limits from OMP.');
      else placeholder('Usage unavailable', result.message || 'OMP could not check this profile. Try refreshing.');
      status.textContent = pending ? 'Checking subscription limits…' : 'No current usage report.';
      return;
    }
    if (!accounts.length) {
      placeholder('No subscription limits reported', 'OMP returned no quota windows for Codex, Antigravity or any other provider in this profile. Missing limits are unknown, not unlimited.');
    } else {
      const groups = new Map();
      for (const account of accounts) {
        const key = ['openai-codex', 'codex'].includes(account.provider) ? 'Codex' :
          ['antigravity', 'google-antigravity', 'antigravity-cli'].includes(account.provider) ? 'Antigravity' : account.providerLabel || account.provider;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(account);
      }
      const frag = document.createDocumentFragment();
      for (const [provider, rows] of groups) {
        const section = node('section', null, 'usage-group');
        section.append(node('h3', provider));
        for (const account of rows) {
          const card = node('div', null, 'usage-card');
          if (account.accountLabel) card.append(node('h4', account.accountLabel, 'usage-account-name'));
          if (!account.windows?.length) card.append(node('p', 'No quota windows reported for this account.', 'usage-empty-note'));
          else for (const w of account.windows) card.append(rateRow(w));
          section.append(card);
        }
        frag.append(section);
      }
      for (const provider of ['Codex', 'Antigravity']) {
        if (!groups.has(provider)) frag.append(node('p', provider + ': No quota reported by OMP.', 'usage-missing'));
      }
      body.replaceChildren(frag);
      // An open or closed ring can outlive a provider's reported boundary.
      // Re-evaluate locally, without polling or assuming the new period is full.
      const now = Date.now();
      let next = Infinity;
      for (const account of accounts) for (const w of account.windows || []) {
        if (Number.isFinite(w.resetsAt) && w.resetsAt > now) next = Math.min(next, w.resetsAt);
      }
      if (Number.isFinite(next)) expiry = setTimeout(() => {
        scopeChanged();
        render();
      }, Math.min(next - now + 1, 2_147_483_647));
    }
    status.textContent = (pending ? 'Refreshing… ' : stale ? 'Stale usage. ' : '') +
      (checkedLabel || (pending ? '' : stale ? 'Refresh failed.' : 'Checked with OMP.'));
  }

  function clear(skipPrefetch) {
    ++seq;
    clearTimeout(retryTimer);
    retried = false;
    snapshot = undefined;
    pending = false;
    attempted = skipPrefetch;
    if (panel.matches(':popover-open')) panel.hidePopover();
    render();
  }

  function scopeChanged() {
    const nextKey = canRead() ? selectionKey() : null;
    if (key === nextKey) return;
    key = nextKey;
    verified = false;
    clear(false);
  }

  function authChanged() {
    scopeChanged();
    clear(true); // only the next deliberate open/refresh may query after auth changes
  }

  async function load(force = false, startup = false) {
    scopeChanged();
    if (!key || pending) return;
    const id = ++seq;
    attempted = pending = true;
    render();
    let result;
    try { result = await read({ profile: currentProfile(), refresh: force }); }
    catch { result = null; }
    scopeChanged();
    if (id !== seq) return; // a former profile/rescan/auth request must not repopulate the ring
    snapshot = result || { status: 'unavailable', message: 'OMP could not read subscription limits.' };
    pending = false;
    render();
    // OMP writer initialization can replace the host generation after session
    // metadata is ready. Retry a transient selection change once, never an
    // ordinary provider/CLI failure or repeated generation churn.
    if (startup && result?.selectionChanged === true && !retried) {
      retried = true;
      retryTimer = setTimeout(() => {
        if (seq !== id || !verified || !key) return;
        attempted = false;
        refreshReadiness();
      }, 180);
    }
  }

  function refreshReadiness() {
    scopeChanged();
    if (verified && key && !attempted && canPrefetch()) void load(false, true);
  }

  function scopeReady(verifiedKey) {
    scopeChanged();
    if (key && key === verifiedKey) verified = true;
    refreshReadiness();
  }

  panel.addEventListener('beforetoggle', event => {
    if (event.newState !== 'open') return;
    if (!trigger.getClientRects().length) { event.preventDefault(); return; }
    scopeChanged();
    render();
    void load();
  });
  refresh.addEventListener('click', () => void load(true));
  // Responsive rail switches can remove the anchor entirely while the popover
  // is open; dismiss instead of leaving a floating panel at the viewport edge.
  new ResizeObserver(() => {
    if (!trigger.getClientRects().length && panel.matches(':popover-open')) panel.hidePopover();
  }).observe(trigger);
  // Sleep/resume can delay timers; never leave an already expired arc visible.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { scopeChanged(); render(); } });
  return { scopeChanged, scopeReady, selectionKey, authChanged, refreshReadiness };
};
