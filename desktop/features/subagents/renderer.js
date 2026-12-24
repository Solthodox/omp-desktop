window.createSubagentsView = function createSubagentsView({
  listChildren, readChild, steerChild, stopChild, onOpenChild = () => {},
  onRemoveChild = () => {}, onPlanOpen = () => {}, onSourceOpen = () => {},
  onWorkspaceTab = () => {}, onOpenVibeWorker = () => {}, onKillVibeWorker = () => {},
}) {
  const status = document.getElementById('subagents-status');
  const list = document.getElementById('subagents-list');
  const template = document.getElementById('subagent-detail-template');
  const floatTrigger = document.getElementById('activity-trigger');
  const float = document.getElementById('activity-popover');
  const floatSummary = document.getElementById('activity-summary');
  const environment = document.getElementById('activity-environment');
  const agents = document.getElementById('activity-agents');
  const floatList = document.getElementById('activity-list');
  const dismiss = float?.querySelector('.activity-dismiss');
  let scope, available = false, rosterReady = false, revision = 0, rows = [], historyRows = [],
    vibeWorkers = [], unavailableReason, summary = {}, workspaceOpen = false, dismissed = false, narrowOpen = false,
    pushRevision = 0, listRequestSerial = 0;
  // Read-only identities from the most recent native roster for this retained writer.
  // This is not a workspace-panel lease and cannot authorize a transcript read, steer or stop.
  let sourceTokens = new Set();
  const tokensOf = snapshot => new Set(snapshot.slice(0,256).map(row => row?.token)
    .filter(t => typeof t === 'string' && t.length > 0 && t.length <= 512));
  const details = new Map();
  const reads = new Map();
  let detailSerial = 0;
  const displayName = row => row.name || row.task;
  const rowKey = row => row.key || row.token;
  const terminal = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled', 'stopped']);
  const parentKey = value => value?.workspaceKey || value?.sessionId;
  const agentHue = row => {
    let hash = 0;
    for (const char of `${row.key || ''}\0${row.name}\0${row.task}`) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    return hash % 360;
  };
  const mergeRows = (current, incoming) => {
    const merged = new Map(historyRows.map(row => [rowKey(row), row]));
    for (const row of Array.isArray(incoming) ? incoming : []) {
      const key = rowKey(row), saved = merged.get(key);
      merged.set(key, saved ? { ...saved, ...row, result: row.result || saved.result, saved: false } : row);
    }
    for (const prior of current) {
      if (prior.saved || !terminal.has(prior.status)) continue;
      const key = rowKey(prior), next = merged.get(key);
      if (!next || next.saved || !terminal.has(next.status)) merged.set(key, prior);
      else if (!next.result && prior.result) merged.set(key, { ...next, result: prior.result });
    }
    return [...merged.values()];
  };
  const element = (tag, cls, value) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (value !== undefined) node.textContent = value;
    return node;
  };
  const timeline = float.closest('.timeline');
  let compact = true;
  function syncFloat() {
    const open = !workspaceOpen && (compact ? narrowOpen : !dismissed);
    float.hidden = !open;
    floatTrigger.hidden = workspaceOpen || open;
    floatTrigger.setAttribute('aria-expanded', String(open));
    timeline.classList.toggle('activity-gutter', open && !compact);
  }
  new ResizeObserver(([entry]) => {
    compact = entry.borderBoxSize[0].inlineSize < 1000;
    float.style.setProperty('--activity-height', Math.max(0, entry.contentRect.height - 24) + 'px');
    syncFloat();
  }).observe(timeline, { box: 'border-box' });
  syncFloat();
  function announce(message) { status.textContent = message; }
  const svgIcon = id => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#i-${id}`);
    svg.append(use);
    return svg;
  };
  function reference(icon, label, action) {
    const button = element('button', 'activity-reference');
    button.type = 'button';
    button.title = label;
    button.append(svgIcon(icon), element('span', 'activity-ref-label', label));
    button.addEventListener('click', () => {
      if (compact) { narrowOpen = false; syncFloat(); }
      action();
    });
    return button;
  }
  function disclosure(key, label, icon) {
    const group = element('details');
    group.dataset.section = key;
    const heading = element('summary', 'activity-reference');
    heading.append(svgIcon(icon), element('span', 'activity-ref-label', label));
    group.append(heading);
    return group;
  }
  function paintSummary() {
    const scroll = float.scrollTop;
    const expanded = [...float.querySelectorAll('details[data-section][open]')].map(group => group.dataset.section);
    const focus = document.activeElement;
    const focusIndex = [...float.querySelectorAll('.activity-reference')].indexOf(focus);
    environment.replaceChildren();
    floatSummary.replaceChildren();
    if (summary.branch) {
      const changes = reference('layers', 'Changes', () => onWorkspaceTab('git'));
      changes.id = 'activity-changes';
      changes.title = summary.changedFiles + ' changed files · Tracked lines compared with HEAD';
      if (Number.isSafeInteger(summary.additions) && Number.isSafeInteger(summary.deletions)) {
        changes.append(element('span', 'activity-added', '+' + summary.additions.toLocaleString()),
          element('span', 'activity-removed', '-' + summary.deletions.toLocaleString()));
      } else changes.append(element('span', '', String(summary.changedFiles)));
      environment.append(changes);
    }
    if (summary.project) {
      const local = disclosure('local', 'Local', 'terminal');
      local.append(element('p', 'activity-meta-row', summary.project));
      environment.append(local);
    }
    if (summary.branch) {
      const branch = disclosure('branch', summary.branch, 'git');
      branch.append(reference('folder', summary.changedFiles + ' changed files', () => onWorkspaceTab('git')));
      environment.append(branch);
    }
    if (summary.plan?.title) floatSummary.append(reference('plan',
      summary.plan.title + ' · ' + summary.plan.status, onPlanOpen));
    for (const [key, name, icon] of [['sources', 'Sources', 'file'], ['results', 'Results', 'layers']]) {
      const items = summary[key];
      if (!items?.length) continue;
      const group = disclosure(key, name + ' · ' + items.length, icon);
      for (const item of items) group.append(reference(icon, item.label, item.onOpen || (() => onSourceOpen(item.target))));
      floatSummary.append(group);
    }
    for (const group of float.querySelectorAll('details[data-section]')) group.open = expanded.includes(group.dataset.section);
    if (focusIndex >= 0 && !focus.isConnected)
      float.querySelectorAll('.activity-reference')[focusIndex]?.focus({ preventScroll: true });
    float.scrollTop = scroll;
  }
  function detailRow(key) { return rows.find(row => rowKey(row) === key); }
  function refreshDetailData(previous, next) {
    for (const instance of details.values()) {
      const before = previous.find(row => rowKey(row) === instance.key);
      const after = next.find(row => rowKey(row) === instance.key);
      if (!after) continue;
      if (before?.token !== after.token || after.transcriptAvailable &&
          (!before?.transcriptAvailable || !terminal.has(before.status) && terminal.has(after.status))) {
        instance.transcriptLoaded = false;
        instance.reading = false;
        instance.readingToken = undefined;
        instance.fields.transcript.replaceChildren();
        instance.fields.more.hidden = true;
      }
    }
  }
  function renderDetail(instance) {
    const { key, fields } = instance;
    const row = instance.workspaceKey === parentKey(scope) ? detailRow(key) : undefined;
    const validScope = available && rosterReady && scope && instance.scopeRevision === revision &&
      instance.workspaceKey === parentKey(scope);
    if (!row) {
      fields.task.textContent = 'This task is no longer available.';
      fields.progress.textContent = '';
      fields.transcript.replaceChildren();
      fields.result.hidden = true;
      fields.stop.hidden = true; fields.form.hidden = true;
      return;
    }
    fields.task.textContent = row.task || displayName(row) || 'Subagent task';
    const progress = row.progress?.text || row.status || '';
    fields.progress.textContent = !available && sourceTokens.has(row.token)
      ? [progress, 'Live status only. Transcript and controls require a verified chat.'].filter(Boolean).join(' · ') : progress;
    fields.result.hidden = !row.result;
    fields.result.textContent = row.result || '';
    const canStop = validScope && !instance.busy && !row.saved && !!row.token && row.canStop;
    const canSteer = validScope && !instance.busy && !row.saved && !!row.token && row.canSteer;
    fields.stop.hidden = !canStop;
    fields.stop.disabled = !canStop;
    fields.form.hidden = !canSteer;
    fields.text.disabled = !canSteer;
    fields.text.value = instance.draft;
    fields.transcript.setAttribute('aria-label', `${displayName(row)} transcript`);
    if (validScope && row.token && row.transcriptAvailable && !instance.transcriptLoaded && !instance.reading) {
      void loadTranscript(instance, row);
    } else if (!row.transcriptAvailable && !instance.transcriptLoaded) {
      fields.transcript.replaceChildren();
      instance.transcriptLoaded = true;
    }
  }
  function makeDetail(key, panel) {
    const content = template.content.cloneNode(true);
    const wrapper = content.querySelector('.subagent-detail') || content.firstElementChild;
    if (!wrapper) throw new Error('Subagent detail template is missing its wrapper.');
    const fields = {
      task: wrapper.querySelector('.subagent-task'),
      progress: wrapper.querySelector('.subagent-progress'),
      result: wrapper.querySelector('.subagent-result'),
      transcript: wrapper.querySelector('.subagent-transcript'),
      more: wrapper.querySelector('.subagent-more'),
      form: wrapper.querySelector('.subagent-steer-form'),
      text: wrapper.querySelector('.subagent-steer-text'),
      stop: wrapper.querySelector('.subagent-stop'),
    };
    const instance = {
      key, panel, wrapper, fields, workspaceKey: parentKey(scope), scopeRevision: revision, draft: '', busy: false,
      transcriptLoaded: false, reading: false, disposed: false,
    };
    const inputId = `subagent-steer-${++detailSerial}`;
    fields.text.id = inputId;
    wrapper.querySelector('label[for]')?.setAttribute('for', inputId);
    panel.append(wrapper);
    fields.text.addEventListener('input', () => { instance.draft = fields.text.value; });
    fields.more.addEventListener('click', () => {
      const row = detailRow(key);
      if (row) void loadTranscript(instance, row);
    });
    fields.form.addEventListener('submit', event => { void steer(instance, event); });
    fields.stop.addEventListener('click', () => { void stop(instance); });
    return instance;
  }
  function loadTranscript(instance, row) {
    const token = row.token;
    const currentScope = scope;
    const currentRevision = revision;
    if (!available || !rosterReady || !scope || instance.scopeRevision !== revision ||
        instance.workspaceKey !== parentKey(scope) || !token || instance.disposed || instance.reading ||
        detailRow(instance.key)?.token !== token || !row.transcriptAvailable) return;
    const readKey = `${parentKey(currentScope)}\0${currentScope?.owner}\0${token}`;
    let promise = reads.get(readKey);
    if (!promise) {
      promise = Promise.resolve().then(() => readChild(currentScope, token));
      reads.set(readKey, promise);
      promise.finally(() => { if (reads.get(readKey) === promise) reads.delete(readKey); }).catch(() => {});
    }
    instance.reading = true;
    instance.readingToken = token;
    instance.fields.more.hidden = true;
    promise.then(response => {
      if (instance.disposed || instance.workspaceKey !== parentKey(currentScope) ||
          revision !== currentRevision || scope !== currentScope ||
          detailRow(instance.key)?.token !== token) return;
      instance.transcriptLoaded = true;
      const { transcript, more } = instance.fields;
      if (!response || response.status === 'unavailable' || !Array.isArray(response.entries)) {
        transcript.textContent = 'Transcript unavailable for this task.';
        return;
      }
      transcript.replaceChildren();
      for (const entry of response.entries) {
        if (typeof entry?.text === 'string') transcript.append(element('p', `subagent-entry ${entry.role || ''}`, entry.text));
      }
      more.hidden = response.more !== true;
    }).catch(() => {
      if (!instance.disposed && instance.workspaceKey === parentKey(currentScope) &&
          revision === currentRevision && scope === currentScope &&
          detailRow(instance.key)?.token === token) {
        instance.transcriptLoaded = true;
        instance.fields.transcript.textContent = 'Transcript unavailable for this task.';
      }
    }).finally(() => {
      if (instance.readingToken === token) {
        instance.reading = false;
        instance.readingToken = undefined;
      }
    });
  }
  async function steer(instance, event) {
    event.preventDefault();
    const row = detailRow(instance.key), token = row?.token, authored = instance.fields.text.value;
    if (instance.workspaceKey !== parentKey(scope) || instance.scopeRevision !== revision ||
        !rosterReady || instance.busy || !available || !row?.canSteer || !token || !authored.trim()) return;
    const currentScope = scope, currentRevision = revision;
    instance.busy = true; instance.draft = authored; renderDetail(instance);
    try {
      const result = await steerChild(currentScope, token, authored);
      if (revision !== currentRevision || scope !== currentScope || instance.disposed ||
          instance.workspaceKey !== parentKey(scope) || detailRow(instance.key)?.token !== token ||
          instance.fields.text.value !== authored) return;
      if (result?.status === 'accepted' || result?.status === 'completed') {
        instance.draft = '';
        announce(result.status === 'completed' ? 'Steer completed.' : 'Steer accepted by OMP.');
      } else announce('OMP did not confirm the steer. Check task status before retrying.');
    } catch {
      if (revision === currentRevision && scope === currentScope && !instance.disposed)
        announce('OMP could not steer this task. Check task status before retrying.');
    } finally {
      instance.busy = false;
      if (!instance.disposed) renderDetail(instance);
      void refresh();
    }
  }
  async function stop(instance) {
    const row = detailRow(instance.key), token = row?.token;
    if (instance.workspaceKey !== parentKey(scope) || instance.scopeRevision !== revision ||
        !rosterReady || instance.busy || !available || !row?.canStop || !token) return;
    const currentScope = scope, currentRevision = revision;
    instance.busy = true; renderDetail(instance);
    try {
      const result = await stopChild(currentScope, token);
      if (revision === currentRevision && scope === currentScope && !instance.disposed &&
          instance.workspaceKey === parentKey(scope) && detailRow(instance.key)?.token === token) announce(
        result?.status === 'accepted' || result?.status === 'completed' ?
          'Stop accepted by OMP.' : 'OMP did not confirm the stop. Check task status before retrying.');
    } catch {
      if (revision === currentRevision && scope === currentScope && !instance.disposed)
        announce('OMP could not stop this task. Check task status before retrying.');
    } finally {
      instance.busy = false;
      if (!instance.disposed) renderDetail(instance);
      void refresh();
    }
  }
  function requestOpen(row) {
    const key = rowKey(row);
    if (typeof key !== 'string' || !key) return;
    onOpenChild({ key, label: displayName(row) || row.task || key });
  }
  function paintVibeWorkerCard(worker, compactView) {
    const cli = worker.cli === 'good' ? 'good' : 'fast';
    const card = element('div', `vibe-worker-card vibe-worker-card-${cli} vibe-state-${worker.state}${compactView ? ' compact' : ''}`);
    const head = element('div', 'vibe-worker-card-head');
    const dot = element('span', `vibe-worker-dot vibe-state-${worker.state}`);
    const badge = element('span', `vibe-tier-badge vibe-tier-${cli}`, cli === 'good' ? '◆ Good' : '⚡ Fast');
    const name = element('strong', 'vibe-worker-card-name', worker.id);
    const turns = worker.turns ? element('span', 'vibe-worker-card-turns', `${worker.turns}t`) : null;
    head.append(dot, badge, name);
    if (turns) head.append(turns);

    const meta = element('div', 'vibe-worker-card-meta');
    const statusText = worker.state === 'dead'
      ? (worker.killed ? 'Killed' : 'Ended')
      : worker.state === 'running'
        ? (worker.currentTool ? `Running · ${worker.currentTool}` : 'Running…')
        : worker.state === 'starting'
          ? 'Starting…'
          : 'Idle · Ready';
    meta.textContent = worker.model ? `${statusText} · ${worker.model}` : statusText;

    const previewText = worker.lastIntent || worker.currentToolArgs || worker.turnMessage || worker.outputTail?.at(-1) || '';
    const preview = previewText ? element('div', 'vibe-worker-card-preview', previewText) : null;

    const actions = element('div', 'vibe-worker-card-actions');
    const chatBtn = element('button', 'vibe-worker-card-chat', 'Chat →');
    chatBtn.type = 'button';
    chatBtn.addEventListener('click', event => {
      event.stopPropagation();
      if (compactView) { narrowOpen = false; syncFloat(); }
      onOpenVibeWorker(worker);
    });
    actions.append(chatBtn);
    if (worker.state !== 'dead') {
      const killBtn = element('button', 'vibe-worker-card-kill', 'Kill');
      killBtn.type = 'button';
      killBtn.title = `Terminate ${worker.id}`;
      killBtn.addEventListener('click', event => {
        event.stopPropagation();
        onKillVibeWorker(worker);
      });
      actions.append(killBtn);
    }

    card.append(head, meta);
    if (preview) card.append(preview);
    card.append(actions);
    card.addEventListener('click', () => {
      if (compactView) { narrowOpen = false; syncFloat(); }
      onOpenVibeWorker(worker);
    });
    return card;
  }

  function paint() {
    list.replaceChildren(); floatList?.replaceChildren();
    const vibeIds = new Set(vibeWorkers.map(w => w.id));
    if (vibeWorkers.length) {
      const sectionHead = element('li', 'vibe-workers-section-head');
      sectionHead.append(element('span', '', 'Vibe Workers'), element('span', 'vibe-workers-section-count', String(vibeWorkers.length)));
      list.append(sectionHead);
      if (floatList) {
        const floatHead = element('li', 'vibe-workers-section-head');
        floatHead.append(element('span', '', 'Vibe Workers'), element('span', 'vibe-workers-section-count', String(vibeWorkers.length)));
        floatList.append(floatHead);
      }
      for (const worker of vibeWorkers) {
        const li = element('li', 'vibe-worker-item');
        li.append(paintVibeWorkerCard(worker, false));
        list.append(li);
        if (floatList) {
          const fli = element('li', 'vibe-worker-item');
          fli.append(paintVibeWorkerCard(worker, true));
          floatList.append(fli);
        }
      }
    }
    const regularRows = rows.filter(row => !vibeIds.has(row.key) && !vibeIds.has(row.name));
    regularRows.forEach(row => {
      const name = displayName(row);
      const task = row.name && row.name !== row.task ? element('span', '', row.task) : null;
      const color = `hsl(${agentHue(row)} 38% 65%)`;
      const button = element('button', 'subagent-row');
      button.type = 'button'; button.style.setProperty('--agent-color', color);
      button.append(element('span', 'agent-glyph', '✦'), element('strong', '', name),
        element('span', 'agent-status', `${row.status}${row.progress?.text ? ` · ${row.progress.text}` : ''}`));
      if (task) button.append(task);
      button.addEventListener('click', () => requestOpen(row));
      const item = element('li'); item.append(button); list.append(item);
      if (floatList) {
        const compactRow = element('button', 'activity-row');
        compactRow.type = 'button'; compactRow.title = row.task;
        compactRow.setAttribute('aria-label',
          `${name}: ${row.task}. ${row.status}${row.progress?.text ? `; ${row.progress.text}` : ''}`);
        compactRow.style.setProperty('--agent-color', color);
        compactRow.append(element('span', 'agent-glyph', '✦'), element('strong', '', name),
          element('span', 'agent-status', `${row.status}${row.progress?.text ? ` · ${row.progress.text}` : ''}`),
          element('span', 'activity-task', row.task));
        compactRow.addEventListener('click', () => {
          requestOpen(row); narrowOpen = false; syncFloat();
        });
        const line = element('li'); line.append(compactRow); floatList.append(line);
      }
    });
    const activeVibe = vibeWorkers.filter(w => w.state === 'running' || w.state === 'starting').length;
    const active = regularRows.filter(row => !terminal.has(row.status)).length + activeVibe;
    agents.hidden = !regularRows.length && !vibeWorkers.length;
    floatTrigger.textContent = active ? 'Activity · ' + active : 'Activity';
    if (!regularRows.length && !vibeWorkers.length) announce(available ? 'No background tasks for this chat.' :
      unavailableReason || 'Background tasks are unavailable.');
    else if (vibeWorkers.length && !regularRows.length) announce(`${vibeWorkers.length} Vibe ${vibeWorkers.length === 1 ? 'worker' : 'workers'} (${activeVibe} running).`);
    else announce(`${active} running background ${active === 1 ? 'task' : 'tasks'}.`);
    for (const instance of details.values()) if (instance.shown) renderDetail(instance);
  }
  async function refresh() {
    const current = revision, currentScope = scope, currentPush = pushRevision;
    const request = ++listRequestSerial;
    if (!available) { paint(); return; }
    rosterReady = false;
    paint();
    try {
      const result = await listChildren(currentScope);
      if (request !== listRequestSerial || current !== revision || scope !== currentScope ||
          currentPush !== pushRevision) return;
      if (result?.status === 'unavailable') {
        available = false;
        rosterReady = false;
        sourceTokens.clear();
        unavailableReason = result.message || 'OMP does not expose a verified subagent list for this chat.';
        paint();
        return;
      }
      const snapshot = Array.isArray(result) ? result : Array.isArray(result?.children) ? result.children : [];
      sourceTokens = tokensOf(snapshot);
      const previous = rows;
      const next = mergeRows(previous, snapshot);
      refreshDetailData(previous, next);
      const nextKeys = new Set(next.map(rowKey));
      for (const prior of previous) {
        const key = rowKey(prior);
        if (key && !nextKeys.has(key)) onRemoveChild(key);
      }
      rows = next;
      rosterReady = true;
      paint();
    } catch {
      if (request === listRequestSerial && current === revision && currentPush === pushRevision)
        announce('Could not load background tasks.');
    }
  }
  floatTrigger.addEventListener('click', () => {
    dismissed = false; narrowOpen = true; syncFloat(); dismiss.focus();
  });
  function closeFloat() {
    dismissed = true; narrowOpen = false; syncFloat(); floatTrigger.focus();
  }
  dismiss.addEventListener('click', closeFloat);
  document.getElementById('activity-add').addEventListener('click', () => onWorkspaceTab('new'));
  document.addEventListener('pointerdown', event => {
    if (compact && narrowOpen && !float.parentElement.contains(event.target)) {
      narrowOpen = false;
      syncFloat();
    }
  });
  float.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); closeFloat(); }
  });
  return {
    reveal(token) {
      if (typeof token !== 'string' || !sourceTokens.has(token)) return false;
      const live = rows.find(row => !row.saved && row.token === token);
      if (!live) return false;
      requestOpen(live);
      return true;
    },
    show() { void refresh(); },
    createDetail(key, panel) {
      if (typeof key !== 'string' || !key || !panel) throw new TypeError('A child key and panel are required.');
      const previous = details.get(key);
      if (previous) previous.dispose();
      const instance = makeDetail(key, panel);
      details.set(key, instance);
      instance.show = () => {
        if (instance.disposed) return;
        instance.shown = true;
        instance.scopeRevision = revision;
        instance.wrapper.hidden = false;
        if (available) {
          rosterReady = false;
          void refresh();
        }
        renderDetail(instance);
      };
      instance.dispose = () => {
        if (instance.disposed) return;
        instance.disposed = true;
        if (details.get(key) === instance) details.delete(key);
        instance.wrapper.remove();
      };
      return { show: instance.show, dispose: instance.dispose };
    },
    setScope(nextScope, nextAvailable, reason) {
      const oldParentKey = parentKey(scope);
      const wasAvailable = available;
      const sameParent = !!(oldParentKey && oldParentKey === parentKey(nextScope) ||
        scope?.sessionId && scope.sessionId === nextScope?.sessionId &&
        (!scope?.workspaceKey || !nextScope?.workspaceKey));
      const sameScope = sameParent && scope?.handle === nextScope?.handle && scope?.owner === nextScope?.owner;
      if (!sameParent || !scope?.sessionId || scope.sessionId !== nextScope?.sessionId || scope.owner !== nextScope?.owner)
        sourceTokens.clear();
      revision++;
      scope = nextScope;
      available = nextAvailable === true;
      rosterReady = available && wasAvailable && sameScope;
      pushRevision = 0;
      listRequestSerial++;
      unavailableReason = typeof reason === 'string' ? reason : '';
      if (!sameParent) {
        agents.open = true;
        narrowOpen = false;
        syncFloat();
        environment.replaceChildren();
        floatSummary.replaceChildren();
        rows = [];
        historyRows = [];
        vibeWorkers = [];
        // The workspace-tab controller removes old-parent instances during bind.
      } else if (available && !sameScope) rows = rows.filter(row => terminal.has(row.status));
      for (const instance of details.values()) {
        instance.workspaceKey = sameParent || !oldParentKey ? parentKey(scope) : undefined;
        instance.scopeRevision = revision;
        instance.transcriptLoaded = false;
        instance.reading = false;
        instance.readingToken = undefined;
        instance.fields.more.hidden = true;
        renderDetail(instance);
      }
      paint();
      if (available) void refresh();
    },
    setHistory(sessionId, children) {
      if (scope?.sessionId !== sessionId) return;
      const previousHistory = historyRows;
      historyRows = (Array.isArray(children) ? children : []).filter(row =>
        typeof row?.key === 'string' && terminal.has(row.status)).map(row => ({
          key: row.key, name: row.name || row.key, task: row.task || row.name || row.key,
          status: row.status, result: row.result || '', durationMs: row.durationMs, saved: true,
          transcriptAvailable: false, canStop: false, canSteer: false,
        }));
      const previousRows = rows;
      rows = mergeRows([], rows.filter(row => !row.saved));
      const nextKeys = new Set(rows.map(rowKey));
      for (const prior of previousHistory) if (!nextKeys.has(rowKey(prior))) onRemoveChild(rowKey(prior));
      refreshDetailData(previousRows, rows);
      paint();
    },
    setWorkspaceOpen(open) {
      workspaceOpen = open === true; narrowOpen = false;
      if (!workspaceOpen) dismissed = false;
      syncFloat();
    },
    update(children, expectedScope) {
      if (expectedScope?.handle !== scope?.handle || expectedScope?.owner !== scope?.owner ||
          expectedScope?.sessionId !== scope?.sessionId ||
          expectedScope?.workspaceKey != null && scope?.workspaceKey != null &&
          expectedScope.workspaceKey !== scope.workspaceKey) return;
      const previous = rows;
      sourceTokens = Number.isSafeInteger(scope?.owner) && scope?.sessionId && Array.isArray(children) ? tokensOf(children) : new Set();
      const next = mergeRows(previous, children);
      const nextKeys = new Set(next.map(rowKey));
      for (const prior of previous) {
        const key = rowKey(prior);
        if (key && !nextKeys.has(key)) onRemoveChild(key);
      }
      rows = next;
      rosterReady = available;
      pushRevision++;
      refreshDetailData(previous, rows);
      paint();
    },
    updateVibeWorkers(workers) {
      vibeWorkers = Array.isArray(workers) ? workers : [];
      paint();
    },
    updateSummary(nextSummary) {
      summary = nextSummary && typeof nextSummary === 'object' ? nextSummary : {};
      paintSummary();
    },
  };
};
