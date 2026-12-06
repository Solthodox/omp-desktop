window.createModelOptions = function createModelOptions({ onChanging, onSelection }) {
  const trigger = document.getElementById('model-options-trigger');
  const label = document.getElementById('model-options-label');
  const popup = document.getElementById('model-options');
  const search = document.getElementById('model-search');
  const models = document.getElementById('model-choice');
  const efforts = document.getElementById('effort-choice');
  const status = document.getElementById('model-options-status');
  let owner, enabled = false, revision = 0, timer, confirmed, changing = false;
  const modelKey = ({ provider, id }) => JSON.stringify([provider, id]);
  const levelName = value => ({ xhigh: 'Extra high', off: 'Off' })[value] || (value[0].toUpperCase() + value.slice(1));

  function pill(model, effort) {
    label.textContent = [model || 'Model & effort', effort && levelName(effort)].filter(Boolean).join(' · ');
    trigger.setAttribute('aria-label', `Model and effort: ${label.textContent}`);
  }
  function clearChoices() {
    models.replaceChildren(); efforts.replaceChildren();
    models.disabled = efforts.disabled = true;
  }
  function show(result) {
    confirmed = result;
    const current = modelKey(result.current);
    let found = false;
    const choices = result.models.map(row => {
      const key = modelKey(row), identity = `${row.provider}/${row.id}`;
      found ||= key === current;
      return new Option(row.name && row.name !== row.id ? `${row.name} · ${identity}` : identity, key);
    });
    if (!found) choices.unshift(new Option(`${result.current.provider}/${result.current.id} (current)`, current));
    models.replaceChildren(...choices);
    models.value = current;
    models.disabled = result.models.length === 0;
    const levels = result.levels.map(level => new Option(levelName(level), level));
    if (!result.levels.includes(result.effort)) {
      const actual = new Option(result.effort ? levelName(result.effort) : 'Not reported', '');
      actual.disabled = true;
      levels.unshift(actual);
    }
    efforts.replaceChildren(...levels);
    efforts.value = result.levels.includes(result.effort) ? result.effort : '';
    efforts.disabled = !result.levels.some(level => level !== result.effort);
    pill(result.current.id, result.effort);
    onSelection(`${result.current.provider}/${result.current.id}`);
  }
  function usable() { return enabled && owner !== undefined && popup.matches(':popover-open'); }
  async function load(token) {
    if (!usable() || token !== revision) return;
    const currentOwner = owner;
    try {
      const result = await window.ompDesktop.getChatOptions(currentOwner, search.value.trim());
      if (owner !== currentOwner || token !== revision || !usable()) return;
      if (result.status !== 'ready') { status.textContent = result.message; return; }
      show(result);
      status.textContent = !result.models.length ? 'No matching models.' : result.total > result.models.length ?
        `Showing ${result.models.length} of ${result.total}. Search to narrow the list.` : '';
    } catch { if (token === revision) status.textContent = 'Could not load choices from OMP. Reopen to retry.'; }
  }
  function request(debounce) {
    clearTimeout(timer);
    const token = ++revision;
    clearChoices();
    status.textContent = 'Loading choices from OMP…';
    if (debounce) timer = setTimeout(() => void load(token), 150);
    else void load(token);
  }
  async function apply(choice) {
    if (!usable() || !confirmed || changing) return;
    const currentOwner = owner;
    ++revision; clearTimeout(timer);
    changing = true; onChanging(true);
    models.disabled = efforts.disabled = search.disabled = true;
    status.textContent = 'Applying to this chat…';
    try {
      const result = await window.ompDesktop.setChatOption(currentOwner, choice);
      if (owner !== currentOwner) return;
      if (result.status === 'ready') {
        search.value = '';
        show(result);
        status.textContent = 'Applied to this chat.';
      } else {
        clearChoices(); confirmed = undefined;
        status.textContent = result.message || 'OMP did not confirm the change. Reopen to refresh.';
      }
    } catch {
      if (owner === currentOwner) { clearChoices(); status.textContent = 'Could not confirm the change. Reopen to refresh.'; }
    } finally {
      if (owner === currentOwner) { changing = false; search.disabled = false; onChanging(false); }
    }
  }
  popup.addEventListener('keydown', event => {
    // Chromium gives Escape to a nonempty search field before light-dismiss.
    // In this picker it always means "back to the composer", never apply.
    if (event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    popup.hidePopover();
    trigger.focus();
  });
  popup.addEventListener('toggle', () => {
    clearTimeout(timer); ++revision;
    if (!usable() || changing) return;
    search.value = ''; search.focus(); request(false);
  });
  search.addEventListener('input', () => request(true));
  models.addEventListener('change', () => {
    const row = confirmed?.models.find(model => modelKey(model) === models.value);
    if (row) void apply({ provider: row.provider, id: row.id });
  });
  efforts.addEventListener('change', () => { if (confirmed?.levels.includes(efforts.value)) void apply({ effort: efforts.value }); });
  return {
    session(generation, model, effort) {
      if (owner !== generation) {
        owner = generation; ++revision; clearTimeout(timer); confirmed = undefined;
        changing = false; search.disabled = false; clearChoices(); popup.hidePopover();
      }
      pill(model?.replace(/^[^/]+\//, ''), effort);
    },
    enable(value) {
      enabled = value; trigger.disabled = !value;
      if (!value && popup.matches(':popover-open')) { ++revision; popup.hidePopover(); }
    },
  };
};
