window.createSideChatPanel = function createSideChatPanel({
  onAsk,
  onCancel,
  onLoadHistory,
  onCompleteFiles,
  onInjectToMain,
  onCopy,
}) {
  const topicSelect = document.getElementById('side-chat-topic-select');
  const newTopicBtn = document.getElementById('side-chat-new-topic');
  const statusEl = document.getElementById('side-chat-status');
  const feedEl = document.getElementById('side-chat-feed');
  const filesEl = document.getElementById('side-chat-files');
  const fileMenuEl = document.getElementById('side-chat-file-menu');
  const inputEl = document.getElementById('side-chat-input');
  const attachBtn = document.getElementById('side-chat-attach');
  const sendBtn = document.getElementById('side-chat-send');
  const stopBtn = document.getElementById('side-chat-stop');

  let records = [];
  let activeRecordId = null;
  let available = false;
  let runningRecordId = null;
  let attachedFiles = [];
  let filePickerOpen = false;
  let fileQuerySeq = 0;

  function setStatus(message = '', isError = false) {
    statusEl.textContent = message;
    statusEl.classList.toggle('error', Boolean(isError));
    statusEl.hidden = !message;
  }

  function isRunning() {
    if (runningRecordId) return true;
    const active = records.find(r => r.id === activeRecordId);
    if (!active) return false;
    const latest = active.followUps?.length ? active.followUps[active.followUps.length - 1] : active;
    return latest.status === 'running';
  }

  function syncControls() {
    const busy = isRunning();
    inputEl.disabled = !available || busy;
    attachBtn.disabled = !available || busy;
    newTopicBtn.disabled = !available || busy;
    sendBtn.hidden = busy;
    sendBtn.disabled = !available || (!inputEl.value.trim() && attachedFiles.length === 0);
    stopBtn.hidden = !busy;
    stopBtn.disabled = !busy;
    inputEl.placeholder = !available
      ? 'Start a conversation in the main chat first…'
      : activeRecordId
        ? 'Ask a follow-up in this side chat… (@ to attach file)'
        : 'Ask a side question… (@ to attach file)';
  }

  function renderAttachedFiles() {
    filesEl.replaceChildren();
    filesEl.hidden = attachedFiles.length === 0;
    for (const file of attachedFiles) {
      const chip = document.createElement('span');
      chip.className = 'side-chat-file-chip';
      const displayName = file.split(/[\\/]/).pop() || file;
      const meta = typeof window.classifyAttachmentFile === 'function'
        ? window.classifyAttachmentFile(displayName)
        : { category: 'file', badge: 'FILE' };
      const badge = document.createElement('span');
      badge.className = `side-chat-file-badge file-cat-${meta.category}`;
      badge.textContent = meta.badge;
      const label = document.createElement('span');
      label.textContent = file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file) ? displayName : `@${file}`;
      label.title = file;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', `Remove ${displayName}`);
      remove.addEventListener('click', () => {
        attachedFiles = attachedFiles.filter(item => item !== file);
        renderAttachedFiles();
        syncControls();
      });
      chip.append(badge, label, remove);
      filesEl.append(chip);
    }
  }

  function renderTopicSelector() {
    topicSelect.replaceChildren();
    topicSelect.hidden = records.length === 0;
    for (const rec of records) {
      const opt = document.createElement('option');
      opt.value = rec.id;
      const label = (rec.question || 'Side topic').replace(/\s+/g, ' ').trim();
      opt.textContent = label.length > 34 ? `${label.slice(0, 33)}…` : label;
      opt.selected = rec.id === activeRecordId;
      topicSelect.append(opt);
    }
  }

  function renderTurn(turn, record) {
    const wrapper = document.createElement('div');
    wrapper.className = 'side-chat-turn';

    const q = document.createElement('div');
    q.className = 'side-chat-question';
    q.textContent = turn.question || '';
    wrapper.append(q);

    const a = document.createElement('div');
    a.className = 'side-chat-answer';
    if (turn.status === 'running') a.classList.add('is-running');
    if (turn.status === 'error') a.classList.add('is-error');

    const body = document.createElement('div');
    if (turn.answer) {
      window.renderMessageText(body, turn.answer);
    } else if (turn.status === 'running') {
      body.textContent = 'Thinking…';
    } else if (turn.status === 'cancelled') {
      body.textContent = 'Cancelled.';
    } else if (turn.status === 'error') {
      body.textContent = turn.error || 'Side question failed.';
    }
    a.append(body);

    if (turn.status !== 'running' && (turn.answer || record.inject)) {
      const meta = document.createElement('div');
      meta.className = 'side-chat-answer-meta';
      const stateLabel = document.createElement('span');
      stateLabel.textContent = turn.status === 'complete' ? 'Off-thread reply' : turn.status;
      meta.append(stateLabel);

      if (turn.answer) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.textContent = 'Copy';
        copyBtn.addEventListener('click', () => {
          onCopy?.(turn.answer);
          copyBtn.textContent = 'Copied';
          setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
        });
        meta.append(copyBtn);
      }

      const injectText = record.inject || turn.answer;
      if (injectText) {
        const injectBtn = document.createElement('button');
        injectBtn.type = 'button';
        injectBtn.textContent = 'Use in chat';
        injectBtn.title = 'Insert into main chat composer';
        injectBtn.addEventListener('click', () => onInjectToMain?.(injectText));
        meta.append(injectBtn);
      }
      a.append(meta);
    }

    wrapper.append(a);
    return wrapper;
  }

  function renderFeed() {
    renderTopicSelector();
    feedEl.replaceChildren();
    const active = records.find(r => r.id === activeRecordId);
    if (!active) {
      const empty = document.createElement('div');
      empty.className = 'side-chat-empty';
      const title = document.createElement('strong');
      title.textContent = available ? 'Off-thread Side chat (/btw)' : 'Side chat unavailable';
      const desc = document.createElement('span');
      desc.textContent = available
        ? 'Ask quick side questions with full context of the main conversation without adding them to the main thread. You can attach project files with @.'
        : 'Start a conversation in the main chat first to unlock Side chat (/btw).';
      empty.append(title, desc);
      feedEl.append(empty);
      syncControls();
      return;
    }

    feedEl.append(renderTurn(active, active));
    for (const follow of active.followUps || []) {
      feedEl.append(renderTurn(follow, active));
    }
    feedEl.scrollTop = feedEl.scrollHeight;
    syncControls();
  }

  function closeFileMenu() {
    filePickerOpen = false;
    fileMenuEl.hidden = true;
    fileMenuEl.replaceChildren();
  }

  const sideFilePicker = document.createElement('input');
  sideFilePicker.type = 'file';
  sideFilePicker.multiple = true;
  sideFilePicker.hidden = true;
  filesEl.parentElement?.append(sideFilePicker);

  function addLocalFiles(fileList) {
    if (!available || isRunning() || !fileList?.length) return;
    let added = false;
    for (const file of fileList) {
      const localPath = typeof window.ompDesktop?.getPathForFile === 'function'
        ? window.ompDesktop.getPathForFile(file) : (typeof file.path === 'string' ? file.path : '');
      const ref = localPath || file.name;
      if (ref && !attachedFiles.includes(ref) && attachedFiles.length < 16) {
        attachedFiles.push(ref);
        added = true;
      }
    }
    if (added) {
      renderAttachedFiles();
      syncControls();
      inputEl.focus();
    }
  }

  sideFilePicker.addEventListener('change', () => {
    addLocalFiles([...sideFilePicker.files]);
    sideFilePicker.value = '';
  });

  const sidePanelEl = filesEl.closest('#side-chat-panel') || filesEl.parentElement;
  if (sidePanelEl) {
    let sideDragDepth = 0;
    const hasFiles = event => Boolean(event.dataTransfer?.types && [...event.dataTransfer.types].includes('Files'));
    const resetSideDrag = () => { sideDragDepth = 0; sidePanelEl.classList.remove('drop-active'); };
    sidePanelEl.addEventListener('dragenter', event => {
      if (!hasFiles(event) || !available || isRunning()) return;
      event.preventDefault();
      event.stopPropagation();
      sideDragDepth++;
      sidePanelEl.classList.add('drop-active');
    });
    sidePanelEl.addEventListener('dragover', event => {
      if (!hasFiles(event) || !available || isRunning()) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      sidePanelEl.classList.add('drop-active');
    });
    sidePanelEl.addEventListener('dragleave', event => {
      if (!hasFiles(event)) return;
      sideDragDepth = Math.max(0, sideDragDepth - 1);
      if (sideDragDepth === 0) sidePanelEl.classList.remove('drop-active');
    });
    sidePanelEl.addEventListener('drop', event => {
      if (!event.dataTransfer?.files?.length) { resetSideDrag(); return; }
      event.preventDefault();
      event.stopPropagation();
      resetSideDrag();
      addLocalFiles([...event.dataTransfer.files]);
    });
  }

  async function openFileMenu(query = '') {
    if (!available || isRunning()) return;
    const seq = ++fileQuerySeq;
    filePickerOpen = true;
    fileMenuEl.hidden = false;
    fileMenuEl.replaceChildren();
    const loading = document.createElement('button');
    loading.type = 'button';
    loading.disabled = true;
    loading.textContent = 'Searching project files…';
    fileMenuEl.append(loading);
    const items = await onCompleteFiles?.(query);
    if (seq !== fileQuerySeq || !filePickerOpen) return;
    fileMenuEl.replaceChildren();
    if (!query) {
      const browseBtn = document.createElement('button');
      browseBtn.type = 'button';
      browseBtn.className = 'side-chat-browse-btn';
      browseBtn.textContent = 'Browse computer…';
      browseBtn.addEventListener('click', () => {
        closeFileMenu();
        sideFilePicker.click();
      });
      fileMenuEl.append(browseBtn);
    }
    if (!Array.isArray(items) || items.length === 0) {
      const none = document.createElement('button');
      none.type = 'button';
      none.disabled = true;
      none.textContent = query ? `No files matching "${query}"` : 'No project files found';
      fileMenuEl.append(none);
      return;
    }
    for (const entry of items.slice(0, 12)) {
      const filePath = typeof entry === 'string' ? entry : entry?.relative || entry?.path || entry?.relativePath || '';
      if (!filePath) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = filePath;
      btn.addEventListener('click', () => {
        if (!attachedFiles.includes(filePath)) attachedFiles.push(filePath);
        // Strip trailing @query token if user triggered via typing @
        inputEl.value = inputEl.value.replace(/(^|\s)@[^\s]*$/, '$1');
        renderAttachedFiles();
        closeFileMenu();
        syncControls();
        inputEl.focus();
      });
      fileMenuEl.append(btn);
    }
  }

  async function submitQuestion(rawQuestion, { newTopic = false } = {}) {
    if (!available || isRunning()) return;
    const question = typeof rawQuestion === 'string' ? rawQuestion.trim() : inputEl.value.trim();
    const files = newTopic ? [] : attachedFiles.slice();
    if (!question && files.length === 0) return;

    setStatus('');
    closeFileMenu();
    if (!newTopic) {
      inputEl.value = '';
      attachedFiles = [];
      renderAttachedFiles();
    }
    const targetRecordId = newTopic ? undefined : activeRecordId || undefined;
    runningRecordId = targetRecordId || '__starting__';
    syncControls();

    const result = await onAsk?.({ question, recordId: targetRecordId, files });
    if (result?.status === 'started') {
      if (result.record) {
        ingestRecord(result.record);
        activeRecordId = result.record.id;
        runningRecordId = result.record.id;
        renderFeed();
      }
    } else {
      runningRecordId = null;
      setStatus(result?.message || 'Could not run side question.', true);
      syncControls();
    }
  }

  function ingestRecord(record) {
    if (!record || typeof record.id !== 'string') return;
    const idx = records.findIndex(r => r.id === record.id);
    if (idx >= 0) {
      const prev = records[idx];
      records[idx] = { ...record, ...(!record.inject && prev.inject ? { inject: prev.inject } : {}) };
    } else {
      records.unshift(record);
    }
    records.sort((a, b) => (b.createdAt - a.createdAt) || a.id.localeCompare(b.id));
    if (!activeRecordId) activeRecordId = record.id;
    const latest = record.followUps?.length ? record.followUps[record.followUps.length - 1] : record;
    if (latest.status === 'running') {
      runningRecordId = record.id;
    } else if (runningRecordId === record.id || runningRecordId === '__starting__') {
      runningRecordId = null;
    }
    renderFeed();
  }

  function ingestDelta(recordId, delta) {
    if (typeof recordId !== 'string' || typeof delta !== 'string' || !delta) return;
    const rec = records.find(r => r.id === recordId);
    if (!rec) return;
    if (rec.followUps && rec.followUps.length > 0) {
      const last = rec.followUps[rec.followUps.length - 1];
      last.answer = (last.answer || '') + delta;
      last.status = 'running';
    } else {
      rec.answer = (rec.answer || '') + delta;
      rec.status = 'running';
    }
    runningRecordId = recordId;
    if (activeRecordId === recordId) renderFeed();
  }

  topicSelect.addEventListener('change', () => {
    activeRecordId = topicSelect.value || null;
    renderFeed();
  });

  newTopicBtn.addEventListener('click', () => {
    activeRecordId = null;
    setStatus('');
    renderFeed();
    inputEl.focus();
  });

  attachBtn.addEventListener('click', () => {
    if (filePickerOpen) closeFileMenu();
    else void openFileMenu('');
  });

  sendBtn.addEventListener('click', () => void submitQuestion());

  stopBtn.addEventListener('click', async () => {
    const id = runningRecordId && runningRecordId !== '__starting__' ? runningRecordId : activeRecordId;
    await onCancel?.(id || undefined);
    runningRecordId = null;
    syncControls();
  });

  inputEl.addEventListener('input', () => {
    syncControls();
    const match = /(?:^|\s)@([^\s]*)$/.exec(inputEl.value.slice(0, inputEl.selectionStart));
    if (match) void openFileMenu(match[1]);
    else if (filePickerOpen) closeFileMenu();
  });

  inputEl.addEventListener('keydown', event => {
    if (event.key === 'Escape' && filePickerOpen) {
      event.preventDefault();
      closeFileMenu();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void submitQuestion();
    }
  });

  return {
    show() {
      renderFeed();
      if (available) void this.refreshHistory();
    },
    hide() {
      closeFileMenu();
    },
    setAvailable(nextAvailable) {
      const next = Boolean(nextAvailable);
      if (next === available) return;
      available = next;
      if (!available) {
        records = [];
        activeRecordId = null;
        runningRecordId = null;
        attachedFiles = [];
        renderAttachedFiles();
        closeFileMenu();
        setStatus('');
      }
      renderFeed();
    },
    reset() {
      records = [];
      activeRecordId = null;
      runningRecordId = null;
      attachedFiles = [];
      renderAttachedFiles();
      closeFileMenu();
      setStatus('');
      renderFeed();
    },
    async refreshHistory() {
      if (!available) return;
      const result = await onLoadHistory?.();
      if (result?.status === 'ready' && Array.isArray(result.records)) {
        records = result.records;
        if (activeRecordId && !records.some(r => r.id === activeRecordId)) {
          activeRecordId = records[0]?.id || null;
        } else if (!activeRecordId && records.length > 0 && !runningRecordId) {
          activeRecordId = records[0].id;
        }
        renderFeed();
      }
    },
    askNewTopic(question) {
      activeRecordId = null;
      return submitQuestion(question, { newTopic: true });
    },
    ingestRecord,
    ingestDelta,
    showNotice(message) {
      setStatus(message, true);
    },
    focusInput() {
      if (!inputEl.disabled) inputEl.focus();
    },
  };
};
