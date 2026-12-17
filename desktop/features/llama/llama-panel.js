(function installLlamaPanel(global) {
  'use strict';

  const LLAMA_PROVIDER = 'llama';

  function createLlamaPanel({ api, onOpen, pollMs = 1500 } = {}) {
    const byId = id => document.getElementById(id);
    const panel = byId('llama-panel');
    const list = byId('llama-list');
    const status = byId('llama-status');
    const rootNote = byId('llama-root');
    const refreshButton = byId('llama-refresh');
    const badge = byId('llama-summary-badge');
    const notice = byId('llama-notice');
    const pill = byId('llama-server-pill');
    const pillOpen = byId('llama-server-open');
    const pillStop = byId('llama-server-stop');
    const dialog = byId('llama-prompt-dialog');
    const promptIcon = byId('llama-prompt-icon');
    const promptHeading = byId('llama-prompt-heading');
    const promptModel = byId('llama-prompt-model');
    const promptMessage = byId('llama-prompt-message');
    const promptDetail = byId('llama-prompt-detail');
    const promptStatus = byId('llama-prompt-status');
    const promptCancel = byId('llama-prompt-cancel');
    const promptServe = byId('llama-prompt-serve');

    if (!panel || !api) return {
      show() {}, hide() {}, refresh: async () => null, ensureModelSelected: async () => true,
    };

    let snapshot = { status: 'loading', available: false, models: [], active: [] };
    let operation = null;
    let noticeValue = null;
    let refreshing = false;
    let renderKey = '';
    let lastRefresh = 0;
    let promptState = null;

    const formatContext = value => {
      const number = Number(value);
      if (!Number.isFinite(number) || number < 1) return '';
      if (number >= 1024) return `${Math.round(number / 1024)}K`;
      return String(number);
    };

    const displayName = model => model.alias || model.key;
    const activeModel = () => (snapshot.models || []).find(model => model.state === 'running' || model.state === 'starting') || null;

    function setNotice(text, tone = 'info') {
      noticeValue = text ? { text, tone } : null;
      if (notice) {
        notice.textContent = text || '';
        notice.dataset.tone = tone;
        notice.hidden = !text;
      }
    }

    function applySnapshot(next) {
      if (!next || typeof next !== 'object') return;
      if (next.snapshot && typeof next.snapshot === 'object' && !next.models) next = next.snapshot;
      snapshot = next;
      lastRefresh = Date.now();
      render();
    }

    function renderChip() {
      if (!pill || !pillOpen || !pillStop) return;
      const current = activeModel();
      if (!current) {
        pill.hidden = true;
        pill.dataset.state = '';
        return;
      }
      pill.hidden = false;
      pill.dataset.state = current.state;
      pillOpen.textContent = current.state === 'starting'
        ? `Llama · ${current.key} starting…`
        : `Llama · ${current.key} :${current.port}`;
      pillOpen.title = current.state === 'starting'
        ? `${displayName(current)} is loading on 127.0.0.1:${current.port}`
        : `Open Llama utility · ${displayName(current)} is serving on 127.0.0.1:${current.port}`;
      pillStop.disabled = Boolean(operation);
      pillStop.title = `Stop local llama model ${current.key}`;
    }

    function modelCard(model) {
      const li = document.createElement('li');
      li.className = 'llama-model-card';
      li.dataset.llamaModel = model.key;
      li.dataset.state = model.state || 'stopped';

      const head = document.createElement('div');
      head.className = 'llama-model-head';
      const title = document.createElement('strong');
      title.className = 'llama-model-name';
      title.textContent = displayName(model);
      title.title = model.modelFile || model.alias || model.key;
      const key = document.createElement('span');
      key.className = 'llama-model-key';
      key.textContent = model.key;
      head.append(title, key);

      const meta = document.createElement('p');
      meta.className = 'llama-model-meta';
      const context = formatContext(model.serveContextWindow ?? model.contextWindow);
      meta.textContent = `127.0.0.1:${model.port}${context ? ` · ${context} context` : ''}${model.alias && model.alias !== model.key ? ` · ${model.alias}` : ''}`;

      const row = document.createElement('div');
      row.className = 'llama-model-row';
      const stateWrap = document.createElement('span');
      stateWrap.className = 'llama-model-state';
      stateWrap.dataset.state = model.state || 'stopped';
      const dot = document.createElement('span');
      dot.className = 'llama-state-dot';
      dot.setAttribute('aria-hidden', 'true');
      const stateText = document.createElement('span');
      if (model.state === 'running') stateText.textContent = `Serving · pid ${model.pid ?? '—'}`;
      else if (model.state === 'starting') stateText.textContent = `Starting…${model.pid ? ` · pid ${model.pid}` : ''}`;
      else stateText.textContent = 'Stopped';
      stateWrap.append(dot, stateText);

      const actions = document.createElement('div');
      actions.className = 'llama-model-actions';
      const busy = Boolean(operation);
      if (model.state === 'stopped') {
        const serve = document.createElement('button');
        serve.type = 'button';
        serve.className = 'primary llama-serve';
        serve.dataset.llamaAction = 'serve';
        serve.dataset.llamaKey = model.key;
        serve.textContent = operation?.type === 'start' && operation.key === model.key ? 'Starting…' : 'Serve';
        const someActive = Boolean(activeModel());
        serve.disabled = busy || someActive;
        if (someActive && !busy) serve.title = `Stop ${activeModel().key} before serving another local model.`;
        actions.append(serve);
      } else {
        const stop = document.createElement('button');
        stop.type = 'button';
        stop.className = 'llama-stop';
        stop.dataset.llamaAction = 'stop';
        stop.dataset.llamaKey = model.key;
        stop.textContent = operation?.type === 'stop' && operation.key === model.key ? 'Stopping…' : 'Stop';
        stop.disabled = busy;
        stop.title = `Stop local llama model ${model.key}`;
        actions.append(stop);
      }

      row.append(stateWrap, actions);
      li.append(head, meta, row);
      return li;
    }

    function render() {
      const key = JSON.stringify({
        status: snapshot.status, available: snapshot.available, root: snapshot.root,
        message: snapshot.message, models: snapshot.models, active: snapshot.active,
        operation, noticeValue,
      });
      if (key === renderKey) {
        renderChip();
        return;
      }
      renderKey = key;

      const models = Array.isArray(snapshot.models) ? snapshot.models : [];
      const available = Boolean(snapshot.available);
      rootNote.textContent = available && snapshot.root ? `llama.cpp setup · ${snapshot.root}` : '';
      rootNote.hidden = !rootNote.textContent;
      badge.textContent = available ? `${models.length} local` : 'Unavailable';

      if (badge) badge.dataset.state = available ? 'ready' : 'unavailable';
      if (operation?.type === 'start') status.textContent = `Starting ${operation.key}… waiting for llama-server.`;
      else if (operation?.type === 'stop') status.textContent = `Stopping ${operation.key}…`;
      else if (!available) status.textContent = snapshot.message || 'Local llama.cpp utility is unavailable.';
      else {
        const active = activeModel();
        status.textContent = active
          ? `${models.length} local model${models.length === 1 ? '' : 's'} · ${active.key} is ${active.state === 'starting' ? 'starting' : 'serving'} on 127.0.0.1:${active.port}.`
          : `${models.length} local model${models.length === 1 ? '' : 's'} · all stopped.`;
      }
      if (notice) {
        const value = noticeValue;
        notice.textContent = value?.text || '';
        notice.dataset.tone = value?.tone || 'info';
        notice.hidden = !value;
      }

      list.replaceChildren();
      if (available) {
        for (const model of models) list.append(modelCard(model));
      }
      panel.dataset.available = String(available);
      renderChip();
    }

    async function refresh({ force = false } = {}) {
      if (refreshing) return snapshot;
      refreshing = true;
      try {
        const next = force && typeof api.llamaRefresh === 'function'
          ? await api.llamaRefresh()
          : await api.llamaStatus();
        applySnapshot(next);
      } catch {
        applySnapshot({ status: 'unavailable', available: false, models: [], active: [], message: 'Could not read the local llama.cpp status.' });
      } finally {
        refreshing = false;
        render();
      }
      return snapshot;
    }

    function setOperation(op) {
      operation = op;
      render();
    }

    async function runModelAction(type, key) {
      if (!key || operation) return;
      setNotice(null);
      setOperation({ type, key });
      let result;
      try {
        result = type === 'start'
          ? await api.llamaStart(key, { replace: false })
          : await api.llamaStop(key);
      } catch (error) {
        result = { status: 'error', message: error?.message || 'The local llama model operation failed.' };
      }
      operation = null;
      if (result?.snapshot) applySnapshot(result.snapshot);
      if (result?.status === 'ready') {
        setNotice(type === 'start' ? `${key} is now serving.` : `${key} has stopped.`, 'ok');
        await refresh();
      } else {
        setNotice(result?.message || 'The local llama model operation did not complete.', 'error');
        await refresh();
      }
    }

    async function stopActive() {
      const active = activeModel();
      if (active) await runModelAction('stop', active.key);
    }

    function closePrompt() {
      if (!dialog) return;
      if (dialog.open) dialog.close();
      if (promptState) {
        const state = promptState;
        promptState = null;
        state.finish(false);
      }
    }

    function setPromptStatus(text, tone = 'info') {
      if (!promptStatus) return;
      promptStatus.textContent = text || '';
      promptStatus.dataset.tone = tone;
      promptStatus.hidden = !text;
    }

    function setPromptBusy(busy) {
      if (!dialog) return;
      dialog.dataset.busy = String(Boolean(busy));
    }

    function showPrompt({ heading, modelLine = '', message = '', detail = '', serveLabel = 'Serve model', allowServe = true, cancelLabel = 'Cancel', tone = 'warning', onServe }) {
      if (!dialog) return Promise.resolve(false);
      closePrompt();
      return new Promise(resolve => {
        const state = { finished: false, running: false, finish: null };
        state.finish = value => {
          if (state.finished) return;
          state.finished = true;
          if (promptState === state) promptState = null;
          if (dialog.open) dialog.close();
          resolve(value);
        };
        promptState = state;
        dialog.dataset.tone = tone;
        dialog.dataset.busy = 'false';
        if (promptIcon) promptIcon.dataset.tone = tone;
        promptHeading.textContent = heading;
        promptModel.textContent = modelLine;
        promptModel.hidden = !modelLine;
        promptMessage.textContent = message;
        promptDetail.textContent = detail;
        promptDetail.hidden = !detail;
        setPromptStatus('');
        promptServe.hidden = !allowServe;
        promptServe.disabled = false;
        promptServe.textContent = serveLabel;
        promptCancel.textContent = cancelLabel;
        promptCancel.disabled = false;
        promptCancel.onclick = () => {
          if (state.running) {
            state.finish(false);
          } else state.finish(false);
        };
        promptServe.onclick = () => {
          if (state.running || typeof onServe !== 'function') return;
          state.running = true;
          dialog.dataset.tone = tone;
          if (promptIcon) promptIcon.dataset.tone = tone;
          setPromptBusy(true);
          promptServe.disabled = true;
          promptCancel.textContent = 'Hide';
          onServe({
            state,
            setStatus: setPromptStatus,
            finish: value => { promptCancel.onclick = null; promptServe.onclick = null; state.finish(value); },
            reset: (errorText) => {
              state.running = false;
              setPromptBusy(false);
              promptServe.disabled = false;
              promptServe.textContent = allowServe ? 'Try again' : serveLabel;
              promptCancel.textContent = cancelLabel;
              if (errorText) {
                setPromptStatus(errorText, 'error');
                dialog.dataset.tone = 'error';
                if (promptIcon) promptIcon.dataset.tone = 'error';
              }
            },
          });
        };
        dialog.oncancel = event => {
          event.preventDefault();
          state.finish(false);
        };
        if (!dialog.open) dialog.showModal();
        (allowServe ? promptServe : promptCancel).focus({ preventScroll: true });
      });
    }

    async function ensureModelSelected(choice) {
      if (!choice || choice.provider !== LLAMA_PROVIDER) return true;
      if (!dialog) return true;
      const latest = await refresh();
      const models = Array.isArray(latest?.models) ? latest.models : [];
      const model = models.find(item => item.alias === choice.id || item.key === choice.id);
      const requested = choice.name || choice.id || 'This local model';
      if (!latest?.available) {
        await showPrompt({
          heading: 'Llama utility unavailable',
          modelLine: requested,
          message: latest?.message || 'No local llama.cpp setup was found.',
          detail: 'Check the local-llm installation and bin/llm executable, then choose the model again.',
          allowServe: false, cancelLabel: 'Close', tone: 'error',
        });
        return false;
      }
      if (!model) {
        await showPrompt({
          heading: 'Unknown local model',
          modelLine: requested,
          message: `${requested} is configured in OMP, but its alias does not match any model reported by llm list.`,
          detail: 'Update the local llama setup or OMP models.yml so the alias matches, then try again.',
          allowServe: false, cancelLabel: 'Close', tone: 'error',
        });
        return false;
      }
      if (model.state === 'running' && model.healthy) return true;

      const starting = model.state === 'starting';
      const other = models.find(item => item.key !== model.key && (item.state === 'running' || item.state === 'starting'));
      const detail = starting
        ? `Wait for llama-server on 127.0.0.1:${model.port} to become ready, then switch this chat to it.`
        : `Serve ${model.key} on 127.0.0.1:${model.port}?${other ? ` This will stop ${other.key} first so only one local model is loaded.` : ''}`;
      const serveLabel = starting ? 'Wait and switch' : other ? 'Switch model' : 'Serve model';
      const result = await showPrompt({
        heading: starting ? 'Local model is still loading' : 'Local model is not serving',
        modelLine: `${requested} · ${model.alias}`,
        message: starting
          ? `${requested} is currently starting and is not ready to answer yet.`
          : `${requested} is currently not serving.`,
        detail,
        serveLabel,
        tone: starting ? 'info' : 'warning',
        onServe: async ({ state, setStatus, finish, reset }) => {
          setStatus(`Starting ${model.key} on 127.0.0.1:${model.port}… waiting for the model to load.`, 'loading');
          let pollTimer;
          let pollBusy = false;
          const poll = async () => {
            if (state.finished || pollBusy) return;
            pollBusy = true;
            try {
              const next = await api.llamaStatus();
              if (state.finished) return;
              applySnapshot(next);
              const fresh = (next?.models || []).find(item => item.key === model.key);
              if (fresh?.state === 'starting') setStatus(`Loading ${model.key} on 127.0.0.1:${model.port}… waiting for llama-server health.`, 'loading');
              else if (fresh?.state === 'running' && fresh.healthy) setStatus(`${model.key} is ready. Applying to this chat…`, 'ready');
            } catch { /* keep waiting for the start promise */ }
            finally { pollBusy = false; }
          };
          pollTimer = setInterval(poll, 700);
          let result;
          try {
            result = await api.llamaStart(model.key, { replace: Boolean(other) });
          } catch (error) {
            result = { status: 'error', message: error?.message || 'Could not start the local model.' };
          }
          clearInterval(pollTimer);
          if (result?.snapshot) applySnapshot(result.snapshot);
          if (state.finished) {
            if (result?.status === 'error') {
              setNotice(result.message || 'Could not start the local model.', 'error');
              render();
            } else {
              await refresh();
            }
            return;
          }
          if (result?.status === 'ready') {
            if (result.snapshot) applySnapshot(result.snapshot);
            else await refresh();
            setStatus(`${model.key} is serving on 127.0.0.1:${model.port}.`, 'ready');
            finish(true);
          } else {
            if (result?.snapshot) applySnapshot(result.snapshot);
            const text = result?.message || 'The local model could not be started.';
            setStatus(text, 'error');
            reset(text);
            if (dialog) {
              dialog.dataset.tone = 'error';
              if (promptIcon) promptIcon.dataset.tone = 'error';
            }
          }
        },
      });
      if (result) setNotice(null);
      else void refresh();
      return result;
    }

    list?.addEventListener('click', event => {
      const button = event.target.closest?.('button[data-llama-action]');
      if (!button || button.disabled) return;
      const action = button.dataset.llamaAction;
      const key = button.dataset.llamaKey;
      if (action === 'serve') void runModelAction('start', key);
      else if (action === 'stop') void runModelAction('stop', key);
    });
    refreshButton?.addEventListener('click', () => void refresh({ force: true }));
    pillOpen?.addEventListener('click', () => onOpen?.());
    pillStop?.addEventListener('click', () => void stopActive());

    const poll = setInterval(() => {
      if (document.hidden || refreshing || operation || promptState?.running) return;
      void refresh();
    }, pollMs);
    const onVisibility = () => {
      if (!document.hidden && Date.now() - lastRefresh > pollMs) void refresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    void refresh();
    render();

    return {
      show: () => {
        if (Date.now() - lastRefresh > 400) void refresh();
        else render();
      },
      hide: () => {},
      refresh,
      dispose: () => { clearInterval(poll); document.removeEventListener('visibilitychange', onVisibility); closePrompt(); },
      ensureModelSelected,
    };
  }

  global.createLlamaPanel = createLlamaPanel;
})(window);
