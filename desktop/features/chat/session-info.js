function compactUsageNumber(value) {
  for (const [scale, suffix] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) {
    if (value < scale) continue;
    const scaled = value / scale;
    return `${scaled < 10 ? Number(scaled.toFixed(1)) : Math.round(scaled)}${suffix}`;
  }
  return String(value);
}

const sessionUsageUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const sessionUsageNumber = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 });
const usagePercent = value => `${value.toFixed(1)}%`;
const usageValue = value => value == null ? '—' : sessionUsageNumber.format(value);

window.formatSessionContextUsage = function ({ tokens, percent, capacity } = {}) {
  return capacity != null ? `${percent == null ? '?' : usagePercent(percent)}/${compactUsageNumber(capacity)}` :
    tokens == null ? '—' : `${compactUsageNumber(tokens)}/?`;
};

window.formatCompactSessionUsage = function ({ context, stats } = {}) {
  return `${window.formatSessionContextUsage(context)} · ${stats?.cost == null ? '—' : sessionUsageUsd.format(stats.cost)}`;
};

window.createSessionInfo = function createSessionInfo({ read, copyJournal, onContextUsage }) {
  const button = document.getElementById('session-usage');
  const dialog = document.getElementById('session-info-dialog');
  const content = document.getElementById('session-info-body');
  const message = document.getElementById('session-info-status');
  const copy = document.getElementById('copy-journal-path');
  const copyStatus = document.getElementById('journal-copy-status');
  const interval = 750;
  let owner, supported = false, blocked = false, deferred = false, data, previewData, pending = false, timer, dirty = false;
  let epoch = 0, lastRead = -Infinity;

  function section(title, rows) {
    const group = document.createElement('section');
    const heading = document.createElement('h3');
    heading.textContent = title;
    const values = document.createElement('dl');
    for (const [key, name, value] of rows) {
      if (value === undefined) continue;
      const term = document.createElement('dt'), detail = document.createElement('dd');
      term.textContent = name;
      detail.textContent = value;
      detail.dataset.usage = key;
      values.append(term, detail);
    }
    group.append(heading, values);
    content.append(group);
    return group;
  }

  function flags(values) {
    return values.map(([key, name]) => [key, name, typeof data.activity[key] === 'boolean' ? data.activity[key] ? 'On' : 'Off' : undefined]);
  }

  function usageLevel(percent) {
    if (!Number.isFinite(percent)) return 'unknown';
    if (percent >= 80) return 'high';
    if (percent >= 60) return 'warn';
    return 'normal';
  }

  function render() {
    const active = data || previewData;
    const context = active?.context;
    const pct = context?.capacity > 0 && Number.isFinite(context?.percent) ? context.percent : undefined;
    button.hidden = pct === undefined;
    button.textContent = window.formatCompactSessionUsage(active);
    button.dataset.usageLevel = usageLevel(pct);
    if (pct === undefined) button.style.removeProperty('--usage-percent');
    else button.style.setProperty('--usage-percent', String(Math.max(0, Math.min(100, pct))));
    onContextUsage?.(pct);
    button.title = !supported && !previewData ? 'Session usage requires a verified OMP chat.' :
      `${context?.tokens == null ? 'Unknown' : usageValue(context.tokens)} of ${context?.capacity == null ? 'unknown' : usageValue(context.capacity)} tokens · ${active?.stats?.cost == null ? 'Session cost unavailable' : `OMP cost estimate: ${sessionUsageUsd.format(active.stats.cost)}`}`;
    button.setAttribute('aria-label', `Session info: ${button.textContent}`);
    if (!dialog.open) return;
    content.replaceChildren();
    copy.hidden = !data?.journal;
    copy.disabled = deferred;
    message.textContent = !supported ? 'Session usage requires a verified OMP chat.' :
      blocked ? 'Waiting for the current chat to be verified.' : !data ? 'Session usage is not available yet.' : '';
    if (!data) return;
    const { activity, profile, stats } = data;
    section('Session', [
      ['name', 'Title', data.name ?? 'Untitled chat'], ['id', 'Session ID', data.id], ['cwd', 'Project', data.cwd],
      ['profile', 'Profile', profile?.mode === 'named' ? profile.name : 'Default'], ['journal', 'Journal', data.journal ?? 'Not written yet'],
    ]);
    section('Model & modes', [
      ['model', 'Model', data.model ?? '—'], ['effort', 'Selected effort', data.effort],
      ['effectiveEffort', 'Effective effort', data.effectiveEffort], ['version', 'Installed OMP', data.version],
      data.mode === 'interactive' ? ['surface', 'Connection', 'Interactive OMP'] :
        ['protocol', 'RPC', `v${data.protocolVersion} · ${data.mode === 'tools' ? 'Configured tools' : 'Tools off'}`],
      ['steeringMode', 'Steering', activity.steeringMode], ['followUpMode', 'Follow-ups', activity.followUpMode],
      ['interruptMode', 'Interrupts', activity.interruptMode], ['slowModeScope', 'Slow mode scope', activity.slowModeScope],
      ...flags([['autoCompactionEnabled', 'Automatic compaction'], ['fastModeEnabled', 'Fast mode enabled'], ['fastModeActive', 'Fast mode active'],
        ['slowModeSupported', 'Slow mode supported'], ['slowModeEnabled', 'Slow mode enabled']]),
    ]);
    const usage = section('Context', [
      ['tokensUsed', 'Used tokens', usageValue(context.tokens)], ['capacity', 'Capacity', usageValue(context.capacity)],
      ['percent', 'Occupancy', context.percent == null ? '—' : usagePercent(context.percent)],
    ]);
    if (context.percent != null) {
      const meter = document.createElement('meter');
      meter.max = 100;
      meter.value = Math.min(100, context.percent);
      meter.setAttribute('aria-label', `Context occupancy ${usagePercent(context.percent)}`);
      usage.append(meter);
    }
    if (stats?.messages && Object.values(stats.messages).some(value => value !== null))
      section('Messages', [['userMessages', 'User'], ['assistantMessages', 'Assistant'], ['toolCalls', 'Tool calls'],
      ['toolResults', 'Tool results'], ['totalMessages', 'Total']].map(([key, name]) => [key, name, usageValue(stats?.messages[key])]));
    section('Tokens', [['input', 'Input'], ['output', 'Output'], ['reasoning', 'Reasoning (included in output)'], ['cacheRead', 'Cache read'],
      ['cacheWrite', 'Cache write'], ['total', 'Total']].map(([key, name]) => [key, name, usageValue(stats?.tokens[key])]));
    section('Cost & credits', [
      ['cost', 'Cost estimate', stats?.cost == null ? 'Session cost unavailable' : sessionUsageUsd.format(stats.cost)],
      ['premiumRequests', 'Premium requests', usageValue(stats?.premiumRequests)],
      ...(stats?.credits ? [['credits', 'Credits', usageValue(stats.credits.cost)], ['committedCredits', 'Committed credits', usageValue(stats.credits.committedCost)],
        ['acu', 'ACU', usageValue(stats.credits.acuCost)]] : []),
      ...(stats?.aiu ? [['aiu', 'AI credits', stats.aiu.nano == null ? '—' : new Intl.NumberFormat('en-US', { maximumFractionDigits: 9 }).format(stats.aiu.nano / 1e9)],
        ['unknownAiu', 'Calls without credit data', usageValue(stats.aiu.unknownCalls)]] : []),
    ]);
    if (stats?.routedModels?.length) section('Served models', stats.routedModels.map(row => ['servedModel', row.name, usageValue(row.count)]));
    if (stats?.editRejections?.length) section('Rejected edits', stats.editRejections.map(row => ['editRejection', row.name, usageValue(row.count)]));
    section('Activity', [
      ...flags([['isStreaming', 'Streaming'], ['isCompacting', 'Compacting'], ['isSettled', 'Settled'], ['hasPendingAsyncWork', 'Pending background work']]),
      ['queued', 'Items queued in OMP', usageValue(activity.queuedMessageCount)], ['rate', 'Tokens per second', usageValue(activity.tokensPerSecond)],
    ]);
  }

  function schedule() {
    if (owner === undefined || !supported || blocked || deferred || pending || timer !== undefined || !dirty) return;
    timer = setTimeout(async () => {
      timer = undefined;
      if (blocked || deferred || owner === undefined || !supported) return;
      const key = owner, requested = epoch;
      pending = true;
      dirty = false;
      lastRead = performance.now();
      try {
        const result = await read(key);
        if (key === owner && requested === epoch && !blocked) {
          if (result.status === 'ready') data = result.info;
          render();
        }
      } catch { /* A disconnected optional read must not disturb chat controls. */ }
      finally { pending = false; schedule(); }
    }, Math.max(0, interval - (performance.now() - lastRead)));
  }

  function refresh(clear = false) {
    if (clear) {
      ++epoch;
      data = undefined;
      copyStatus.textContent = '';
      render();
    }
    dirty = true;
    schedule();
  }

  button.addEventListener('click', () => {
    if (owner === undefined || dialog.open) return;
    dialog.showModal();
    render();
    refresh();
  });
  dialog.addEventListener('close', () => {
    content.replaceChildren();
    if (!button.hidden) button.focus();
  });
  copy.addEventListener('click', async () => {
    const key = owner, request = epoch;
    if (!data?.journal || blocked || deferred || key === undefined) return;
    try {
      const result = await copyJournal(key);
      if (owner === key && epoch === request) copyStatus.textContent = result.status === 'done' ? 'Copied journal path.' : 'Could not copy the journal path.';
    } catch { if (owner === key && epoch === request) copyStatus.textContent = 'Could not copy the journal path.'; }
  });

  return {
    refresh,
    setPreview(saved) {
      previewData = saved ? {
        context: saved.context,
        stats: saved.cost != null ? { cost: saved.cost } : undefined,
      } : undefined;
      render();
    },
    currentUsageText() {
      const active = data || previewData;
      return active ? window.formatCompactSessionUsage(active) : '';
    },
    openDialog() {
      if (owner === undefined || dialog.open) return false;
      dialog.showModal();
      render();
      refresh();
      return true;
    },
    bind(next, enabled, waitForIdentity, waitForDialog) {
      const changed = next !== owner || supported !== enabled || blocked !== waitForIdentity;
      const disconnect = next !== owner && next === undefined;
      owner = next;
      supported = enabled;
      blocked = waitForIdentity;
      deferred = waitForDialog;
      if (next !== undefined) previewData = undefined;
      if (disconnect && dialog.open) dialog.close();
      if (changed) refresh(true);
      else schedule();
    },
  };
};
