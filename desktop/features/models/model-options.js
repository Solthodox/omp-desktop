window.createModelOptions = function createModelOptions({ onChanging, onSelection, onBeforeSelect }) {
  const byId = id => document.getElementById(id);
  const trigger = byId('model-options-trigger'), label = byId('model-options-label');
  const popup = byId('model-options'), summary = byId('model-options-summary'), detail = byId('model-options-detail');
  const modelButton = byId('browse-models'), effortButton = byId('browse-efforts');
  const modelValue = byId('model-summary-value'), effortValue = byId('effort-summary-value');
  const back = byId('model-options-back'), title = byId('model-options-title'), search = byId('model-search');
  const list = byId('model-options-list'), status = byId('model-options-status');
  let owner, enabled = false, revision = 0, timer, choices, unfiltered, pending = false, confirming = false, view = 'summary';
  let openingView, onApplied, lastModel;
  const open = () => popup.matches(':popover-open');
  const usable = () => enabled && owner !== undefined && open();
  const levelName = value => value === 'xhigh' ? 'Extra high' : value[0].toUpperCase() + value.slice(1);

  function values(model, effort, identity) {
    modelValue.textContent = model || 'Model unavailable';
    modelValue.title = identity || '';
    effortValue.textContent = effort ? levelName(effort) : model ? 'Model default' : 'Unavailable';
    label.textContent = [model || 'Model & effort', effort && effortValue.textContent].filter(Boolean).join(' · ');
    trigger.setAttribute('aria-label', `Model and effort: ${label.textContent}`);
  }
  function accept(result, fullCatalog, levelsLoaded = false) {
    choices = { ...result, levelsLoaded };
    if (fullCatalog) unfiltered = choices;
    if (result.current) {
      const { provider, id } = result.current;
      lastModel = provider + '/' + id;
      values(id, result.effort, lastModel);
      onSelection(lastModel);
    } else {
      // No verified live identity: keep the saved label but never claim the
      // first catalog row was selected. An explicit replacement is still possible.
      values(lastModel?.replace(/^[^/]+\//, ''), null, lastModel);
    }
    // Failure to discover offers never erases a confirmed model or current effort.
  }
  function invalidate() { ++revision; clearTimeout(timer); }

  function item(index, checked) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'menuitemradio');
    button.setAttribute('aria-checked', String(checked));
    button.tabIndex = -1;
    button.value = index;
    return button;
  }
  function modelItem(model, index, checked) {
    const button = item(index, checked);
    const name = document.createElement('span'), identity = document.createElement('small');
    name.textContent = model.name || model.id;
    identity.textContent = `${model.provider}/${model.id}`;
    button.title = `${name.textContent} · ${identity.textContent}`;
    button.append(name, identity);
    return button;
  }
  function render() {
    list.replaceChildren();
    if (!choices) return;
    status.textContent = choices.catalogUnavailable ? 'The OMP model list is unavailable. Reopen to retry.' : '';
    if (view === 'summary') return;
    const { current, models, levels, effort, total } = choices;
    const rows = document.createDocumentFragment();
    if (view === 'model') {
      let hasCurrent = false;
      for (const [index, model] of models.entries()) {
        const checked = current && model.provider === current.provider && model.id === current.id;
        hasCurrent ||= checked;
        rows.append(modelItem(model, index, checked));
      }
      if (current && !hasCurrent && !search.value.trim()) {
        // The RPC caps the catalog. Display the verified model without inventing a selectable offer.
        const pinned = modelItem(current, -1, true);
        pinned.disabled = true;
        pinned.setAttribute('aria-description', 'Current model, not in the returned list.');
        rows.prepend(pinned);
      }
      if (!models.length && !choices.catalogUnavailable) status.textContent = search.value.trim() ? 'No matching models.' : 'No models offered.';
      else if (total > models.length) status.textContent = `Showing ${models.length} of ${total}. Search to narrow the list.`;
    } else {
      if (!levels.length) status.textContent = choices.effortUnavailable ? 'OMP did not report adjustable efforts. This chat keeps its current setting.' : 'OMP offers no adjustable effort for this model.';
      for (const [index, level] of levels.entries()) {
        const button = item(index, level === effort);
        button.textContent = levelName(level);
        rows.append(button);
      }
    }
    list.append(rows);
    const active = list.querySelector('[aria-checked="true"]:enabled') || list.querySelector(':enabled');
    if (active) active.tabIndex = 0;
    list.scrollTop = 0;
  }
  function request(debounce = false) {
    invalidate();
    const token = revision, currentOwner = owner, query = search.value.trim(), requestedView = view;
    const fresh = () => token === revision && currentOwner === owner && usable();
    choices = undefined;
    list.replaceChildren();
    status.textContent = 'Loading choices from OMP…';
    async function load() {
      try {
        const result = await window.ompDesktop.getChatOptions(currentOwner, { query, view: requestedView });
        if (!fresh()) return;
        if (result.status !== 'ready') { status.textContent = result.message; return; }
        accept(result, !query && requestedView !== 'effort', requestedView === 'effort');
        render();
      } catch {
        if (fresh()) status.textContent = 'Could not load choices from OMP. Reopen to retry.';
      }
    }
    if (debounce) timer = setTimeout(load, 150);
    else void load();
  }

  function stage(next) {
    view = next;
    summary.hidden = next !== 'summary';
    detail.hidden = next === 'summary';
    search.hidden = next !== 'model';
    title.textContent = next === 'effort' ? 'Effort' : 'Model';
  }
  function enter(next) {
    if (!usable()) return;
    stage(next);
    if (!choices || (next === 'effort' ? !choices.levelsLoaded : choices.catalogOmitted || choices.catalogUnavailable)) request();
    else render();
    (next === 'model' && !pending ? search : list.querySelector('[tabindex="0"]') || back).focus();
  }
  function goBack() {
    const from = view === 'model' ? modelButton : effortButton;
    stage('summary');
    from.focus();
    if ((search.value || choices?.catalogOmitted || !choices) && !pending) {
      search.value = '';
      invalidate();
      choices = unfiltered;
      if (!choices) { request(); return; }
    }
    render();
  }
  async function apply(choice, { confirmed = false } = {}) {
    if ((!confirmed && !usable()) || pending) return;
    if (!confirmed && !choices) return;
    const currentOwner = owner;
    const complete = onApplied;
    pending = true;
    invalidate();
    choices = unfiltered = undefined;
    if (usable()) back.focus();
    list.replaceChildren();
    search.disabled = true;
    onChanging(true);
    status.textContent = 'Applying to this chat…';
    try {
      const result = await window.ompDesktop.setChatOption(currentOwner, choice);
      if (currentOwner !== owner) return;
      if (result.status !== 'ready') {
        status.textContent = result.message || 'OMP did not confirm the change. Reopen to refresh.';
        if (!usable()) trigger.focus({ preventScroll: true });
        return;
      }
      accept(result, true, true); // A verified receipt still updates the pill after a light-dismiss.
      complete?.();
      onApplied = undefined;
      search.value = '';
      if (usable()) {
        const restore = detail.contains(document.activeElement);
        stage('summary');
        if (restore) (Object.hasOwn(choice, 'effort') ? effortButton : modelButton).focus();
        status.textContent = '';
      } else if (confirmed) {
        trigger.focus({ preventScroll: true });
      }
    } catch {
      if (currentOwner === owner) status.textContent = 'Could not confirm the change. Reopen to refresh.';
    } finally {
      if (currentOwner === owner) {
        pending = false;
        search.disabled = false;
        onChanging(false);
      }
    }
  }
  modelButton.addEventListener('click', () => enter('model'));
  effortButton.addEventListener('click', () => enter('effort'));
  back.addEventListener('click', goBack);
  search.addEventListener('input', () => { if (usable() && !pending) request(true); });
  list.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button || !choices || confirming) return;
    if (button.getAttribute('aria-checked') === 'true') { goBack(); return; }
    if (view === 'model') {
      const model = choices.models[button.value];
      if (!model) return;
      const choice = { provider: model.provider, id: model.id };
      if (typeof onBeforeSelect === 'function') {
        const currentOwner = owner;
        confirming = true;
        let allow = false;
        try {
          allow = await onBeforeSelect({ ...model });
        } catch {
          allow = false;
        } finally {
          confirming = false;
        }
        if (!allow || currentOwner !== owner || pending) return;
        await apply(choice, { confirmed: true });
        return;
      }
      void apply(choice);
    } else if (choices.levels[button.value]) void apply({ effort: choices.levels[button.value] });
  });

  // One tab stop per menu; keep pointer and keyboard focus in sync.
  modelButton.tabIndex = 0;
  effortButton.tabIndex = -1;
  popup.addEventListener('focusin', event => {
    const group = event.target.parentElement;
    if ((group === summary || group === list) && event.target.tabIndex !== 0) {
      const previous = group.querySelector('[tabindex="0"]');
      if (previous) previous.tabIndex = -1;
      event.target.tabIndex = 0;
    }
  });
  popup.addEventListener('keydown', event => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    const { key, target } = event;
    if (key === 'Escape' || (key === 'ArrowLeft' && view !== 'summary' && target !== search)) {
      event.preventDefault();
      if (view !== 'summary') goBack();
      else { popup.hidePopover(); trigger.focus(); }
      return;
    }
    if (key === 'ArrowRight' && view === 'summary') { event.preventDefault(); target.click(); return; }
    if (target === search) {
      if (key === 'Enter') { event.preventDefault(); list.querySelector(':enabled')?.click(); return; }
      if (key !== 'ArrowUp' && key !== 'ArrowDown') return; // Preserve normal search-field editing.
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
    event.preventDefault();
    const rows = view === 'summary' ? summary.children : list.querySelectorAll('button:enabled');
    if (!rows.length) return;
    const i = Array.prototype.indexOf.call(rows, target);
    const next = key === 'Home' ? 0 : key === 'End' ? rows.length - 1 :
      key === 'ArrowDown' ? (i + 1) % rows.length : (i <= 0 ? rows.length : i) - 1;
    rows[next].focus();
  });
  popup.addEventListener('beforetoggle', event => {
    if (event.newState === 'closed') onApplied = undefined;
    invalidate();
    choices = unfiltered = undefined;
    list.replaceChildren();
    if (event.newState === 'closed') return;
    if (!enabled || owner === undefined) { event.preventDefault(); return; }
    stage(openingView ?? 'summary');
    search.value = '';
    status.textContent = pending ? 'Applying to this chat…' : 'Loading choices from OMP…';
  });
  popup.addEventListener('toggle', () => {
    if (!usable()) return;
    (view === 'summary' ? modelButton : view === 'model' ? search : back).focus();
    if (!pending) request();
  });
  return {
    async refresh() {
      if (pending || owner === undefined) return;
      if (usable()) { request(); return; }
      const token = ++revision, currentOwner = owner;
      const result = await window.ompDesktop.getChatOptions(currentOwner, { query: '', view: 'summary' }).catch(() => null);
      if (result?.status === 'ready' && token === revision && currentOwner === owner) accept(result, true);
    },
    openView(next, complete) {
      if (!['model', 'effort'].includes(next) || !enabled || owner === undefined || pending) return false;
      onApplied = complete;
      if (open()) enter(next);
      else {
        openingView = next;
        try { popup.showPopover(); }
        finally { openingView = undefined; }
      }
      return open();
    },
    session(generation, model, effort) {
      if (owner !== generation) {
        owner = generation;
        choices = unfiltered = undefined;
        invalidate();
        popup.hidePopover();
        if (pending) { pending = false; search.disabled = false; onChanging(false); }
      }
      lastModel = model;
      values(model?.replace(/^[^/]+\//, ''), effort, model);
    },
    preview(model, effort) {
      if (owner !== undefined) return;
      lastModel = model;
      values(model?.replace(/^[^/]+\//, ''), effort, model);
    },
    enable(value) {
      enabled = value;
      trigger.disabled = !value;
      if (!value && open()) popup.hidePopover();
    },
  };
};

// A missing model can make OMP exit before its RPC picker exists. Browse the
// profile's read-only catalog, then ask the host to validate the explicit pick.
window.offerModelRetry = function({ container, from, list, retry, current }) {
  const button = document.createElement('button');
  button.type = 'button'; button.id = 'choose-replacement-model';
  button.textContent = from ? 'Replace unavailable model: ' + from : 'Choose a model for this chat';
  container.append(' ', button);
  button.onclick = () => {
    if (!current()) return;
    const dialog = document.createElement('dialog'), title = document.createElement('h3'), status = document.createElement('p');
    dialog.setAttribute('aria-label','Choose a replacement model');
    title.textContent = 'Choose a model for this chat';
    status.textContent = 'Loading eligible models…'; status.setAttribute('role','status');
    const entry = document.createElement('input'), suggestions = document.createElement('datalist');
    entry.placeholder = 'provider/model'; entry.setAttribute('aria-label','Replacement provider/model');
    suggestions.id = 'replacement-model-list'; entry.setAttribute('list',suggestions.id);
    const cancel = document.createElement('button'), apply = document.createElement('button');
    cancel.type = apply.type = 'button'; cancel.textContent = 'Cancel'; cancel.onclick = () => dialog.close();
    apply.textContent = 'Use for this chat'; apply.disabled = true;
    entry.oninput = () => { apply.disabled = !entry.value.includes('/') || entry.value === from; };
    apply.onclick = () => { const value = entry.value.trim(); dialog.close(); if (current()) void retry(value); };
    dialog.append(title, status, entry, suggestions, cancel, apply); document.body.append(dialog);
    dialog.addEventListener('close', () => dialog.remove(), {once:true}); dialog.showModal(); entry.focus();
    void Promise.resolve().then(list).then(result => {
      if (!dialog.open) return;
      const disabled = new Set([from]);
      for (const choice of result?.choices || []) {
        if (choice.disabled || !choice.label?.includes('/') || disabled.has(choice.label)) continue;
        disabled.add(choice.label);
        const option = document.createElement('option'); option.value = choice.label; suggestions.append(option);
      }
      status.textContent = (suggestions.children.length ? 'Choose a suggested model or enter an exact provider/model.' :
        'Enter the exact provider/model from your profile.') + ' This changes only this chat and does not send your draft.';
    }, () => { status.textContent = 'Catalog unavailable. Enter the exact provider/model from your profile.'; });
  };
};
