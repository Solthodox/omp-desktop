window.createVibeWorkerPanels = function createVibeWorkerPanels({
  readWorker,
  sendWorker,
  killWorker,
  renderMarkdown,
  onWorkerUpdated = () => {},
}) {
  const instances = new Map();
  let workersById = new Map();

  function formatStatus(worker) {
    if (!worker) return 'Unavailable';
    if (worker.state === 'dead') return worker.killed ? 'Killed' : 'Ended';
    if (worker.state === 'starting') return 'Starting…';
    if (worker.state === 'running') {
      return worker.currentTool ? `Running · ${worker.currentTool}` : 'Running…';
    }
    return 'Idle · Ready';
  }

  function renderEntries(feed, entries, worker) {
    const pinnedBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 48;
    feed.replaceChildren();
    if (!entries.length && (!worker?.outputTail?.length)) {
      const empty = document.createElement('div');
      empty.className = 'vibe-worker-empty';
      empty.textContent = worker?.state === 'running' || worker?.state === 'starting'
        ? 'Worker is working on its first turn…'
        : 'No messages yet. Send a message below to chat directly with this worker.';
      feed.append(empty);
      return;
    }
    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = `vibe-worker-msg vibe-worker-msg-${entry.role}`;
      const head = document.createElement('div');
      head.className = 'vibe-worker-msg-head';
      head.textContent = entry.role === 'user' ? 'Instruction' : (worker?.id || 'Worker');
      row.append(head);
      if (entry.tools?.length) {
        const toolsBar = document.createElement('div');
        toolsBar.className = 'vibe-worker-msg-tools';
        for (const t of entry.tools) {
          const pill = document.createElement('span');
          pill.className = 'vibe-worker-tool-pill';
          pill.textContent = t;
          toolsBar.append(pill);
        }
        row.append(toolsBar);
      }
      if (entry.text) {
        const body = document.createElement('div');
        body.className = 'vibe-worker-msg-body';
        if (entry.role === 'assistant' && typeof renderMarkdown === 'function') {
          body.append(renderMarkdown(entry.text));
        } else {
          body.textContent = entry.text;
        }
        row.append(body);
      }
      feed.append(row);
    }
    if (worker?.state === 'running' && worker.outputTail?.length) {
      const live = document.createElement('div');
      live.className = 'vibe-worker-live-tail';
      const label = document.createElement('div');
      label.className = 'vibe-worker-live-label';
      label.textContent = worker.currentTool
        ? `Live · ${worker.currentTool}${worker.currentToolArgs ? ` (${worker.currentToolArgs})` : ''}`
        : 'Live output';
      const pre = document.createElement('pre');
      pre.textContent = worker.outputTail.join('\n');
      live.append(label, pre);
      feed.append(live);
    }
    if (pinnedBottom) feed.scrollTop = feed.scrollHeight;
  }

  function createPanel(workerId, container) {
    container.className = 'vibe-worker-panel';
    const initial = workersById.get(workerId) || { id: workerId, cli: 'fast', state: 'idle', turns: 0, queued: 0, trace: [], outputTail: [] };

    const header = document.createElement('div');
    header.className = 'vibe-worker-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'vibe-worker-title-wrap';
    const tierBadge = document.createElement('span');
    tierBadge.className = `vibe-tier-badge vibe-tier-${initial.cli}`;
    tierBadge.textContent = initial.cli === 'good' ? '◆ Good' : '⚡ Fast';
    const title = document.createElement('strong');
    title.className = 'vibe-worker-name';
    title.textContent = workerId;
    const modelEl = document.createElement('span');
    modelEl.className = 'vibe-worker-model';
    titleWrap.append(tierBadge, title, modelEl);

    const actions = document.createElement('div');
    actions.className = 'vibe-worker-header-actions';
    const statusPill = document.createElement('span');
    statusPill.className = 'vibe-worker-status-pill';
    const turnsEl = document.createElement('span');
    turnsEl.className = 'vibe-worker-turns';
    const killBtn = document.createElement('button');
    killBtn.type = 'button';
    killBtn.className = 'vibe-worker-kill';
    killBtn.textContent = 'Kill';
    killBtn.title = 'Terminate this Vibe worker';
    actions.append(statusPill, turnsEl, killBtn);
    header.append(titleWrap, actions);

    const traceBar = document.createElement('div');
    traceBar.className = 'vibe-worker-trace';
    traceBar.hidden = true;

    const feed = document.createElement('div');
    feed.className = 'vibe-worker-feed';

    const statusLine = document.createElement('div');
    statusLine.className = 'vibe-worker-feedback';

    const form = document.createElement('form');
    form.className = 'vibe-worker-composer';
    const input = document.createElement('textarea');
    input.className = 'vibe-worker-input';
    input.rows = 2;
    input.maxLength = 16000;
    const sendBtn = document.createElement('button');
    sendBtn.type = 'submit';
    sendBtn.className = 'vibe-worker-send';
    sendBtn.textContent = 'Send';
    form.append(input, sendBtn);

    container.append(header, traceBar, feed, statusLine, form);

    const state = {
      workerId,
      worker: initial,
      entries: [],
      visible: false,
      busy: false,
      pollTimer: null,
      disposed: false,
    };

    function paintMeta() {
      const w = state.worker;
      const cli = w?.cli === 'good' ? 'good' : 'fast';
      tierBadge.className = `vibe-tier-badge vibe-tier-${cli}`;
      tierBadge.textContent = cli === 'good' ? '◆ Good' : '⚡ Fast';
      modelEl.textContent = w?.model || '';
      modelEl.hidden = !w?.model;
      const st = w?.state || 'dead';
      statusPill.className = `vibe-worker-status-pill vibe-state-${st}`;
      statusPill.textContent = formatStatus(w);
      turnsEl.textContent = w?.turns ? `${w.turns} ${w.turns === 1 ? 'turn' : 'turns'}` : '';
      turnsEl.hidden = !w?.turns;
      const dead = st === 'dead';
      killBtn.hidden = dead;
      killBtn.disabled = dead || state.busy;
      input.disabled = dead || state.busy;
      sendBtn.disabled = dead || state.busy || !input.value.trim();
      input.placeholder = dead
        ? 'This worker has ended.'
        : (st === 'running' || st === 'starting'
          ? `Steer ${workerId} mid-turn…`
          : `Message ${workerId} directly…`);
      sendBtn.textContent = (st === 'running' || st === 'starting') ? 'Steer' : 'Send';
      if (w?.trace?.length && (st === 'running' || st === 'starting')) {
        traceBar.hidden = false;
        traceBar.textContent = w.trace.slice(-3).join(' · ');
      } else {
        traceBar.hidden = true;
      }
    }

    async function refresh() {
      if (state.disposed) return;
      try {
        const res = await readWorker(workerId);
        if (state.disposed) return;
        if (res?.status === 'ready' && res.worker) {
          state.worker = res.worker;
          workersById.set(workerId, res.worker);
          state.entries = Array.isArray(res.entries) ? res.entries : state.entries;
          paintMeta();
          renderEntries(feed, state.entries, state.worker);
          onWorkerUpdated(res.worker);
        }
      } catch { /* ignore transient read failures */ }
    }

    function syncPoll() {
      if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
      if (!state.visible || state.disposed) return;
      if (state.worker?.state === 'running' || state.worker?.state === 'starting') {
        state.pollTimer = setInterval(() => { void refresh(); }, 1200);
      }
    }

    async function submit() {
      const text = input.value.trim();
      if (!text || state.busy || state.worker?.state === 'dead') return;
      state.busy = true;
      statusLine.className = 'vibe-worker-feedback';
      statusLine.textContent = '';
      paintMeta();
      try {
        const res = await sendWorker(workerId, text);
        if (state.disposed) return;
        if (res?.status === 'sent') {
          input.value = '';
          statusLine.textContent = res.mode === 'steered'
            ? 'Steered worker mid-turn.'
            : res.mode === 'queued'
              ? 'Queued for worker’s next turn.'
              : 'Started new turn on worker.';
          state.entries = [...state.entries, { role: 'user', text }];
          renderEntries(feed, state.entries, state.worker);
          void refresh();
        } else {
          statusLine.className = 'vibe-worker-feedback error';
          statusLine.textContent = res?.message || 'Could not send message to worker.';
        }
      } catch {
        if (!state.disposed) {
          statusLine.className = 'vibe-worker-feedback error';
          statusLine.textContent = 'Could not send message to worker.';
        }
      } finally {
        if (!state.disposed) {
          state.busy = false;
          paintMeta();
          syncPoll();
        }
      }
    }

    input.addEventListener('input', paintMeta);
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void submit();
      }
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      void submit();
    });
    killBtn.addEventListener('click', async () => {
      if (state.busy || state.worker?.state === 'dead') return;
      state.busy = true;
      paintMeta();
      try {
        const res = await killWorker(workerId);
        if (!state.disposed) {
          if (res?.status === 'killed') {
            statusLine.className = 'vibe-worker-feedback';
            statusLine.textContent = 'Worker terminated.';
            await refresh();
          } else {
            statusLine.className = 'vibe-worker-feedback error';
            statusLine.textContent = res?.message || 'Could not terminate worker.';
          }
        }
      } finally {
        if (!state.disposed) {
          state.busy = false;
          paintMeta();
          syncPoll();
        }
      }
    });

    paintMeta();
    renderEntries(feed, state.entries, state.worker);

    const api = {
      show() {
        state.visible = true;
        void refresh();
        syncPoll();
      },
      hide() {
        state.visible = false;
        syncPoll();
      },
      ingestWorker(worker) {
        if (!worker || state.disposed) return;
        const prevState = state.worker?.state;
        const prevTurns = state.worker?.turns;
        state.worker = worker;
        paintMeta();
        if (state.visible && (prevState !== worker.state || prevTurns !== worker.turns || worker.state === 'running')) {
          void refresh();
        } else {
          renderEntries(feed, state.entries, state.worker);
        }
        syncPoll();
      },
      dispose() {
        state.disposed = true;
        if (state.pollTimer) clearInterval(state.pollTimer);
        instances.delete(workerId);
      },
    };
    instances.set(workerId, api);
    return api;
  }

  return {
    createPanel,
    updateWorkers(workers) {
      workersById = new Map((Array.isArray(workers) ? workers : []).map(w => [w.id, w]));
      for (const [id, api] of instances) {
        const w = workersById.get(id);
        if (w) api.ingestWorker(w);
      }
    },
    clear() {
      workersById.clear();
    },
  };
};
