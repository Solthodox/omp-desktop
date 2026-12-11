window.createTodoCard = function createTodoCard() {
  const card = document.getElementById('todo-card');
  const toggleBtn = document.getElementById('todo-card-toggle');
  const summaryEl = document.getElementById('todo-card-summary');
  const bodyEl = document.getElementById('todo-card-body');
  let phases = [];
  let collapsed = false;
  let paused = false;
  let pausedReason = '';

  const statusGlyph = status => (
    status === 'completed' ? '✓'
      : status === 'in_progress' ? '●'
        : status === 'abandoned' ? '–'
          : '○'
  );

  function toRoman(num) {
    const table = [
      [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'],
      [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'],
      [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
    ];
    let n = num, out = '';
    for (const [val, sym] of table) {
      while (n >= val) { out += sym; n -= val; }
    }
    return out;
  }

  function formatPhaseName(name, index) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (/^[IVXLCDM]+\.\s/i.test(trimmed)) return trimmed;
    return `${toRoman(index + 1)}. ${trimmed || `Phase ${index + 1}`}`;
  }

  function render() {
    if (!card || !bodyEl || !summaryEl) return;
    if (!phases.length) {
      card.hidden = true;
      bodyEl.replaceChildren();
      return;
    }
    let total = 0, done = 0;
    for (const phase of phases) {
      for (const task of phase.tasks) {
        total++;
        if (task.status === 'completed' || task.status === 'abandoned') done++;
      }
    }
    if (total === 0 || done === total) {
      card.hidden = true;
      bodyEl.replaceChildren();
      return;
    }
    card.hidden = false;
    summaryEl.textContent = paused ? `${done}/${total} · ${pausedReason || 'Paused'}` : `${done}/${total}`;
    card.classList.toggle('is-paused', paused);
    card.classList.toggle('collapsed', collapsed);
    toggleBtn?.setAttribute('aria-expanded', String(!collapsed));
    bodyEl.hidden = collapsed;
    bodyEl.replaceChildren();

    phases.forEach((phase, phaseIndex) => {
      const pTotal = phase.tasks.length;
      const pDone = phase.tasks.filter(t => t.status === 'completed' || t.status === 'abandoned').length;
      const pActive = phase.tasks.some(t => t.status === 'in_progress');
      const pComplete = pTotal > 0 && pDone === pTotal;

      const phaseEl = document.createElement('div');
      phaseEl.className = `todo-phase${pActive ? ' is-active' : ''}${pComplete ? ' is-complete' : ''}`;

      const head = document.createElement('div');
      head.className = 'todo-phase-head';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'todo-phase-name';
      nameSpan.textContent = formatPhaseName(phase.name, phaseIndex);
      const countSpan = document.createElement('span');
      countSpan.className = 'todo-phase-count';
      countSpan.textContent = `${pDone}/${pTotal}`;
      head.append(nameSpan, countSpan);
      phaseEl.append(head);

      const list = document.createElement('ul');
      list.className = 'todo-task-list';
      for (const task of phase.tasks) {
        const li = document.createElement('li');
        li.className = `todo-task todo-task-${task.status}`;
        const row = document.createElement('div');
        row.className = 'todo-task-row';
        const glyph = document.createElement('span');
        glyph.className = 'todo-task-glyph';
        glyph.setAttribute('aria-hidden', 'true');
        glyph.textContent = statusGlyph(task.status);
        const text = document.createElement('span');
        text.className = 'todo-task-text';
        text.textContent = task.content;
        row.append(glyph, text);
        li.append(row);

        const subitems = [];
        if (task.details) subitems.push(task.details);
        if (Array.isArray(task.notes)) subitems.push(...task.notes);
        if (subitems.length) {
          const subList = document.createElement('ul');
          subList.className = 'todo-subitems';
          for (const sub of subitems) {
            const subLi = document.createElement('li');
            subLi.className = 'todo-subitem';
            subLi.textContent = sub;
            subList.append(subLi);
          }
          li.append(subList);
        }
        list.append(li);
      }
      phaseEl.append(list);
      bodyEl.append(phaseEl);
    });
  }

  toggleBtn?.addEventListener('click', () => {
    collapsed = !collapsed;
    render();
  });

  return {
    update(nextPhases) {
      phases = Array.isArray(nextPhases) ? nextPhases : [];
      paused = false;
      pausedReason = '';
      render();
    },
    setPaused(isPaused, reason = 'Paused') {
      paused = Boolean(isPaused);
      pausedReason = paused ? String(reason || 'Paused') : '';
      render();
    },
    clear() {
      phases = [];
      collapsed = false;
      paused = false;
      pausedReason = '';
      render();
    },
  };
};
