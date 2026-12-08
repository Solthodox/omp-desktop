window.createSubagentsView = function createSubagentsView({ listChildren, readChild, steerChild, stopChild, onOpen = () => {}, onPlanOpen = () => {}, onSourceOpen = () => {} }) {
  const status = document.getElementById('subagents-status');
  const list = document.getElementById('subagents-list');
  const detail = document.getElementById('subagent-detail');
  const task = document.getElementById('subagent-task');
  const progress = document.getElementById('subagent-progress');
  const transcript = document.getElementById('subagent-transcript');
  const more = document.getElementById('subagent-more');
  const result = document.getElementById('subagent-result');
  const form = document.getElementById('subagent-steer-form');
  const text = document.getElementById('subagent-steer-text');
  const stop = document.getElementById('subagent-stop');
  const floatTrigger = document.getElementById('activity-trigger');
  const float = document.getElementById('activity-popover');
  const floatSummary = document.getElementById('activity-summary');
  const floatList = document.getElementById('activity-list');
  const dismiss = float?.querySelector('.activity-dismiss');
  let scope, available = false, revision = 0, rows = [], selected, selectedKey, selectedStatus,
    selectedTranscriptAvailable = false, busy = false, transcriptBusy, unavailableReason,
    summary = {}, workspaceOpen = false, dismissed = false, narrowOpen = false;
  const activityHeading = document.getElementById('activity-subagents-heading');
  const displayName = row => row.name || row.task;
  const terminal = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled', 'stopped']);
  const agentHue = row => {
    let hash = 0;
    for (const char of `${row.key || ''}\0${row.name}\0${row.task}`) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    return hash % 360;
  };
  const rowKey = row => row.key || row.token;
  let historyRows = [];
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
    compact = entry.borderBoxSize[0].inlineSize < 900;
    syncFloat();
  }).observe(timeline, { box: 'border-box' });
  syncFloat();
  function announce(message) { status.textContent = message; }
  function paintSummary() {
    if (!floatSummary) return;
    floatSummary.replaceChildren();
    function section(label) { floatSummary.append(element('h4', 'activity-section', label)); }
    if (summary.project || summary.branch) section('Workspace');
    if (summary.project) floatSummary.append(element('p', 'activity-project', summary.project));
    if (summary.branch) floatSummary.append(element('p', '', `${summary.branch} · ${summary.changedFiles ?? 0} changed`));
    if (summary.plan?.title) {
      section('Plan');
      const button = element('button', '', `${summary.plan.title} · ${summary.plan.status}`);
      button.type = 'button'; button.addEventListener('click', onPlanOpen); floatSummary.append(button);
    }
    for (const [key, name] of [['sources', 'Sources'], ['results', 'Results']]) {
      if (!summary[key]?.length) continue;
      section(name);
      for (const item of summary[key]) {
        const button = element('button', 'activity-reference', item.label);
        button.type = 'button';
        button.title = item.label;
        button.addEventListener('click', () => {
          if (compact) { narrowOpen = false; syncFloat(); }
          onSourceOpen(item.target);
        });
        floatSummary.append(button);
      }
    }
  }
  async function loadTranscript(current, token) {
    if (!token || transcriptBusy?.revision === current && transcriptBusy.token === token) return;
    const attempt = { revision: current, token };
    transcriptBusy = attempt;
    more.hidden = true;
    try {
      const response = await readChild(scope, token);
      if (current !== revision || selected !== token) return;
      if (!response || response.status === 'unavailable' || !Array.isArray(response.entries)) {
        transcript.textContent = 'Transcript unavailable for this task.';
        return;
      }
      transcript.replaceChildren();
      for (const entry of response.entries) {
        if (typeof entry?.text === 'string') transcript.append(element('p', `subagent-entry ${entry.role || ''}`, entry.text));
      }
      more.hidden = response.more !== true;
    } catch {
      if (current === revision && selected === token) transcript.textContent = 'Transcript unavailable for this task.';
    } finally { if (transcriptBusy === attempt) transcriptBusy = undefined; }
  }
  more?.addEventListener('click', () => void loadTranscript(revision, selected));

  function updateDetail(row) {
    detail.hidden = false;
    task.textContent = row.task;
    progress.textContent = row.progress?.text || row.status;
    const canStop = available && !busy && row.canStop;
    const canSteer = available && !busy && row.canSteer;
    stop.hidden = !canStop;
    if (result) { result.hidden = !row.result; result.textContent = row.result || ''; }
    stop.disabled = !canStop;
    form.hidden = !canSteer;
    text.disabled = !canSteer;
  }
  function selectRow(row) {
    selected = row.token || row.key;
    selectedKey = row.key || row.token;
    selectedStatus = row.status;
    selectedTranscriptAvailable = row.transcriptAvailable;
    updateDetail(row);
    transcript.replaceChildren();
    more.hidden = true;
    onOpen(row.token);
    if (row.token && row.transcriptAvailable) void loadTranscript(revision, row.token);
  }
  function paint() {
    list.replaceChildren(); floatList?.replaceChildren();
    rows.forEach(row => {
      const name = displayName(row);
      const task = row.name && row.name !== row.task ? element('span', '', row.task) : null;
      const color = `hsl(${agentHue(row)} 62% 46%)`;
      const button = element('button', 'subagent-row');
      button.type = 'button';
      button.style.setProperty('--agent-color', color);
      button.append(element('span', 'agent-glyph', '✦'), element('strong', '', name),
        element('span', 'agent-status', `${row.status}${row.progress?.text ? ` · ${row.progress.text}` : ''}`));
      if (task) button.append(task);
      button.addEventListener('click', () => selectRow(row));
      const item = element('li'); item.append(button); list.append(item);
      if (floatList) {
        const compactRow = element('button', 'activity-row');
        compactRow.type = 'button';
        compactRow.title = row.task;
        compactRow.setAttribute('aria-label',
          `${name}: ${row.task}. ${row.status}${row.progress?.text ? `; ${row.progress.text}` : ''}`);
        compactRow.style.setProperty('--agent-color', color);
        compactRow.append(element('span', 'agent-glyph', '✦'), element('strong', '', name),
          element('span', 'agent-status', `${row.status}${row.progress?.text ? ` · ${row.progress.text}` : ''}`),
          element('span', 'activity-task', row.task));
        compactRow.addEventListener('click', () => {
          selectRow(row); narrowOpen = false; syncFloat();
        });
        const line = element('li'); line.append(compactRow); floatList.append(line);
      }
    });
    const active = rows.filter(row => !terminal.has(row.status)).length;
    if (floatTrigger) floatTrigger.textContent = `Activity · ${active}`;
    paintSummary();
    if (!rows.length) announce(available ? 'No background tasks for this chat.' :
      unavailableReason || 'Background tasks are unavailable.');
    else announce(`${active} running background ${active === 1 ? 'task' : 'tasks'}.`);
    if (selected) {
      let row = rows.find(item => item.token === selected);
      if (!row && selectedKey)
        row = rows.find(item => (item.key || item.token) === selectedKey);
      if (!row) {
        selected = undefined; selectedKey = undefined; selectedStatus = undefined;
        selectedTranscriptAvailable = false; detail.hidden = true; transcript.replaceChildren();
      } else {
        const tokenChanged = selected !== row.token;
        const refresh = tokenChanged || row.transcriptAvailable &&
          (!selectedTranscriptAvailable || !terminal.has(selectedStatus) && terminal.has(row.status));
        if (tokenChanged) {
          selected = row.token;
          transcriptBusy = undefined;
          transcript.replaceChildren();
          more.hidden = true;
        }
        selectedKey = row.key || row.token;
        selectedStatus = row.status;
        selectedTranscriptAvailable = row.transcriptAvailable;
        updateDetail(row);
        if (refresh && row.transcriptAvailable) void loadTranscript(revision, row.token);
      }
    }
  }
  async function refresh() {
    const current = revision;
    if (!available) { paint(); return; }
    try {
      const result = await listChildren(scope);
      if (current !== revision) return;
      if (result?.status === 'unavailable') {
        available = false;
        unavailableReason = result.message || 'OMP does not expose a verified subagent list for this chat.';
        rows = rows.filter(row => terminal.has(row.status));
        paint();
        return;
      }
      const snapshot = Array.isArray(result) ? result : Array.isArray(result?.children) ? result.children : [];
      rows = mergeRows(rows, snapshot);
      paint();
    } catch { if (current === revision) announce('Could not load background tasks.'); }
  }
  form?.addEventListener('submit', async event => {
    event.preventDefault();
    const message = text.value;
    if (busy || !message.trim() || !selected) return;
    busy = true;
    try {
      const result = await steerChild(scope, selected, message);
      if (result?.status === 'accepted' || result?.status === 'completed') {
        text.value = '';
        announce(result.status === 'completed' ? 'Steer completed.' : 'Steer accepted by OMP.');
      } else announce('OMP did not confirm the steer. Check task status before retrying.');
    } catch { announce('OMP could not steer this task. Check task status before retrying.'); }
    finally { busy = false; void refresh(); }
  });
  stop?.addEventListener('click', async () => {
    if (busy || !selected) return;
    busy = true;
    try {
      const result = await stopChild(scope, selected);
      announce(result?.status === 'accepted' || result?.status === 'completed' ?
        'Stop accepted by OMP.' : 'OMP did not confirm the stop. Check task status before retrying.');
    } catch { announce('OMP could not stop this task. Check task status before retrying.'); }
    finally { busy = false; void refresh(); }
  });
  floatTrigger.addEventListener('click', () => {
    dismissed = false; narrowOpen = true; syncFloat(); dismiss.focus();
  });
  function closeFloat() {
    dismissed = true; narrowOpen = false; syncFloat(); floatTrigger.focus();
  }
  dismiss.addEventListener('click', closeFloat);
  float.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); closeFloat(); }
  });
  return {
    show() { void refresh(); },
    setScope(nextScope, nextAvailable, reason) {
      const sameSession = typeof scope?.sessionId === 'string' &&
        scope.sessionId === nextScope?.sessionId;
      const sameScope = sameSession && scope?.handle === nextScope?.handle &&
        scope?.owner === nextScope?.owner;
      revision++;
      scope = nextScope;
      available = nextAvailable === true;
      unavailableReason = typeof reason === 'string' ? reason : '';
      if (!sameSession) historyRows = [];
      if (!sameSession) {
        rows = []; selected = undefined; selectedKey = undefined; selectedStatus = undefined;
        selectedTranscriptAvailable = false; detail.hidden = true;
        transcript.replaceChildren();
      } else if (!sameScope) {
        rows = rows.filter(row => terminal.has(row.status));
        if (!available && selected && !rows.some(row =>
          row.token === selected || selectedKey && (row.key || row.token) === selectedKey)) {
          selected = undefined; selectedKey = undefined; selectedStatus = undefined;
          selectedTranscriptAvailable = false;
          detail.hidden = true; transcript.replaceChildren();
        }
      }
      paint();
      transcriptBusy = undefined;
      if (available) void refresh();
    },
    setHistory(sessionId, children) {
      if (scope?.sessionId !== sessionId) return;
      historyRows = (Array.isArray(children) ? children : []).filter(row =>
        typeof row?.key === 'string' && terminal.has(row.status)).map(row => ({
          key: row.key, name: row.name || row.key, task: row.task || row.name || row.key,
          status: row.status, result: row.result || '', durationMs: row.durationMs, saved: true,
          transcriptAvailable: false, canStop: false, canSteer: false,
        }));
      rows = mergeRows([], rows.filter(row => !row.saved));
      paint();
    },
    setWorkspaceOpen(open) {
      workspaceOpen = open === true;
      narrowOpen = false;
      if (!workspaceOpen) dismissed = false;
      syncFloat();
    },
    update(children, expectedScope) {
      if (expectedScope?.handle !== scope?.handle || expectedScope?.owner !== scope?.owner ||
          expectedScope?.sessionId !== scope?.sessionId) return;
      rows = mergeRows(rows, children);
      paint();
    },
    updateSummary(nextSummary) { summary = nextSummary && typeof nextSummary === 'object' ? nextSummary : {}; paintSummary(); },
  };
};
