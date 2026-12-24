(() => {
  const builtins = [
    { text: '/autoresearch', label: 'Autoresearch', action: 'autoresearch', description: 'Optimize with OMP and review the iteration journal' },
    { text: '/plan', label: 'Plan', action: 'plan', description: 'Enter or exit planning mode' },
    { text: '/vibe', label: 'Vibe', action: 'vibe', description: 'Enter or exit Vibe mode (persistent fast/good workers)' },
    { text: '/goal', label: 'Goal', action: 'goal', description: 'Set, pause, resume, or drop a goal for this chat' },
    { text: '/guided-goal', label: 'Guided goal', action: 'guided-goal', description: 'Interview in chat to set up a goal & budget' },
    { text: '/btw', label: 'Side chat (btw)', action: 'btw', description: 'Ask an off-thread side question in the right panel' },
    { text: '/model', label: 'Model', action: 'model', description: 'Choose this chat’s model' },
    { text: '/effort', label: 'Effort', action: 'effort', description: 'Choose this model’s reasoning effort' },
    { text: '/advisor on', label: 'Advisor on', action: 'advisor', enabled: true, description: 'Enable Advisor for this chat' },
    { text: '/advisor off', label: 'Advisor off', action: 'advisor', enabled: false, description: 'Disable Advisor for this chat' },
    { text: '/extended-context on', label: 'Extended context on', action: 'extended-context', value: 'on', description: 'Allow larger windows where supported; premium pricing may apply' },
    { text: '/extended-context off', label: 'Extended context off', action: 'extended-context', value: 'off', description: 'Use OMP’s default context-window policy' },
    { text: '/compact', label: 'Compact', action: 'compact', description: 'Compact the current context' },
    { text: '/mcp', label: 'MCP', action: 'mcp', description: 'Show MCP server connection status' },
  ];
  const skillPrefix = '/skill:';
  const lower = text => text.toLowerCase();
  const unavailable = 'That command is not available here. Type / to see commands for this chat.';

  window.classifyComposerCommand = text => {
    const draft = text.trim();
    if (!draft.startsWith('/')) return;
    const normalized = lower(draft).replace(/[^\S\r\n]+/gu, ' ');
    const builtin = builtins.find(row => row.text === (normalized === '/mcp list' ? '/mcp' : normalized));
    if (builtin) return builtin;
    if (normalized === '/extended-context status') return { action: 'extended-context', value: 'status' };
    if (/^\/extended-context(?:\s|$)/iu.test(draft)) return { message: 'Choose /extended-context on or /extended-context off. Use /extended-context status to check.' };
    const research = /^\/autoresearch(?:\s+([\s\S]*))?$/iu.exec(draft);
    if (research) return research[1]?.trim() === 'off' ? { action: 'autoresearch', stop: true } : { action: 'autoresearch', objective: research[1]?.trim() };
    const guidedMatch = /^\/guided-goal(?:\s+([\s\S]*))?$/iu.exec(draft);
    if (guidedMatch) return { action: 'guided-goal', objective: (guidedMatch[1] || '').trim() };
    const btwMatch = /^\/btw(?:\s+([\s\S]*))?$/iu.exec(draft);
    if (btwMatch) return { action: 'btw', question: (btwMatch[1] || '').trim() };
    const goalSub = /^\/goal\s+(pause|resume|drop|set)(?:\s+([\s\S]*))?$/iu.exec(draft);
    if (goalSub) {
      const sub = goalSub[1].toLowerCase();
      const rest = (goalSub[2] || '').trim();
      if (sub === 'set') return rest ? { action: 'goal', goalAction: 'enter', objective: rest } : { message: 'Enter an objective after /goal set.' };
      if (!rest) return { action: 'goal', goalAction: sub };
      return { message: `Use /goal ${sub} without extra arguments.` };
    }
    if (lower(draft).startsWith(skillPrefix)) {
      const [, name, args = ''] = /^\/skill:([^\s]+)(?:\s+([\s\S]*))?$/iu.exec(draft) || [];
      if (name && /^[^\s\p{C}/\\]+(?:\/[^\s\p{C}/\\]+)?$/u.test(name) &&
          !name.split('/').some(part => part === '.' || part === '..')) return { action: 'skill', name, args };
      return { message: 'Enter a valid /skill:name. Use the command picker to see installed skills.' };
    }
    const command = /^\/(plan|vibe|goal|model|effort|advisor|compact|mcp)(?=\s|$)/iu.exec(draft)?.[1]?.toLowerCase();
    return { message: command === 'advisor' ? 'Choose /advisor on or /advisor off.' :
      command === 'mcp' ? 'Use /mcp to view server status.' :
      command ? `Use /${command} without arguments.` : unavailable };
  };

  function queryFor(text, caret) {
    const draft = text.trimStart();
    if (/^\/(?:skill:\S+|btw)\s/iu.test(draft)) return; // The rest is an explicit invocation's arguments.
    if (caret === text.length && draft.startsWith('/') && !/[\r\n]/u.test(draft)) {
      const skillsOnly = lower(draft).startsWith(skillPrefix);
      if (skillsOnly || !draft.includes('/', 1))
        return { skillsOnly, query: lower(draft.slice(skillsOnly ? skillPrefix.length : 1)).trim(), start: 0, end: caret };
    }

    let start = caret, end = caret;
    while (start > 0 && !/\s/u.test(text[start - 1])) start--;
    if (start === caret || text[start] !== '/') return;
    while (end < text.length && !/\s/u.test(text[end])) end++;
    const token = text.slice(start, end);
    const explicit = lower(token).startsWith(skillPrefix);
    // Ordinary slash queries are a single word; a namespace separator is
    // meaningful only after /skill:. Paths and URLs are not queries.
    if (!(explicit ? /^\/skill:[\p{L}\p{M}\p{N}_.-]*(?:\/[\p{L}\p{M}\p{N}_.-]*)?$/iu :
      /^\/[\p{L}\p{M}\p{N}_.-]*$/u).test(token)) return;
    return { skillsOnly: true, query: lower(text.slice(start + (explicit ? skillPrefix.length : 1), caret)), start, end };
  }

  function sameQuery(a, b) {
    return a && b && a.start === b.start && a.end === b.end && a.query === b.query && a.skillsOnly === b.skillsOnly;
  }

  function matching(rows, query) {
    if (!query) return rows;
    const ranks = [[], [], []];
    for (const row of rows) {
      const label = lower(row.text.slice(1)), name = lower(row.name || label);
      const rank = name === query || label === query ? 0 : name.startsWith(query) || label.startsWith(query) ? 1 :
        label.includes(query) || lower(row.description).includes(query) ? 2 : -1;
      if (rank >= 0) ranks[rank].push(row);
    }
    return ranks.flat();
  }

  const svg = name => document.createElementNS('http://www.w3.org/2000/svg', name);
  function optionIcon(action) {
    const icon = svg('svg');
    icon.setAttribute('class', 'icon command-icon');
    icon.setAttribute('aria-hidden', 'true');
    if (action === 'compact') {
      icon.setAttribute('viewBox', '0 0 24 24');
      for (const type of ['track', 'value']) {
        const circle = svg('circle');
        circle.setAttribute('cx', '12');
        circle.setAttribute('cy', '12');
        circle.setAttribute('r', '8');
        circle.setAttribute('class', `command-ring-${type}`);
        if (type === 'value') {
          circle.setAttribute('pathLength', '100');
          circle.setAttribute('transform', 'rotate(-90 12 12)');
        }
        icon.append(circle);
      }
    } else {
      const glyph = svg('use');
      const iconName = { 'guided-goal': 'compass', btw: 'chat', vibe: 'layers', autoresearch: 'autoresearch' }[action] || action;
      glyph.setAttribute('href', `#i-${iconName}`);
      icon.append(glyph);
    }
    return icon;
  }

  window.createComposerSkill = ({ editor, button }) => {
    const label = button.querySelector('span');
    const wrap = button.closest('.composer-input-wrap');
    const limit = editor.maxLength;
    let name, prefix = '';
    const syncScroll = () => { button.style.translate = `0 ${-editor.scrollTop}px`; };

    new ResizeObserver(([entry]) => {
      wrap.style.setProperty('--skill-width', `${entry.borderBoxSize[0].inlineSize}px`);
    }).observe(button);
    editor.addEventListener('scroll', syncScroll);

    function setSkill(next) {
      if (next === name) return;
      name = next;
      prefix = name ? `${skillPrefix}${name} ` : '';
      button.hidden = !name;
      if (name) {
        label.textContent = name.replace(/[-_]+/gu, ' ').replace(/(^|[\s/])\p{L}/gu, letter => letter.toUpperCase());
        button.title = `Remove skill: ${name}`;
        button.setAttribute('aria-label', button.title);
        editor.setAttribute('aria-label', `Message with skill ${label.textContent}`);
      } else editor.removeAttribute('aria-label');
      editor.maxLength = limit - prefix.length;
    }
    function restore(text, next) {
      setSkill(next);
      editor.value = text.slice(prefix.length);
      syncScroll();
    }
    function update(text, next, caret = editor.selectionStart) {
      setSkill(next);
      editor.value = text;
      editor.setSelectionRange(caret, caret);
      syncScroll();
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.focus();
    }
    button.addEventListener('click', () => update(editor.value));
    editor.addEventListener('keydown', event => {
      if (!name || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
          event.key !== 'Backspace' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          editor.selectionStart !== 0 || editor.selectionEnd !== 0) return;
      event.preventDefault();
      update(editor.value);
    });
    return {
      name: () => name,
      text: () => prefix + editor.value,
      restore,
      select(next, { start, end }) {
        const text = editor.value;
        // Collapse only the separator around the removed token, not the
        // user's surrounding whitespace or line breaks.
        if ((!start || /[^\S\r\n]/u.test(text[start - 1])) && /[^\S\r\n]/u.test(text[end] || '')) end++;
        if (text.length - (end - start) + skillPrefix.length + next.length + 1 > limit) return false;
        update(text.slice(0, start) + text.slice(end), next, start);
        return true;
      },
      setDisabled(disabled) { button.disabled = disabled; },
    };
  };

  window.createComposerCommands = ({ editor, list, load, pick, onOpen, hasSkill }) => {
    let scope, scopeKey, allowed, opening, selected, buttons = [], skills = [], discovery, composing = false;
    let renderedQuery;
    let usage, savedUsage, compactButton;
    const editorQuery = () => !editor.disabled && !composing && !hasSkill() && scope &&
      editor.selectionStart === editor.selectionEnd && queryFor(editor.value, editor.selectionEnd);
    function choice(row, query) {
      if (!row || !sameQuery(query, editorQuery())) return;
      return row.action === 'skill' ? { ...row, range: { start: query.start, end: query.end } } : row;
    }
    function paintUsage() {
      if (!compactButton) return;
      const known = Number.isFinite(usage) && usage >= 0;
      const ring = compactButton.querySelector('.command-ring-value');
      ring.setAttribute('stroke-dasharray', `${known ? Math.min(100, usage) : 0} 100`);
      ring.setAttribute('visibility', known && usage > 0 ? 'visible' : 'hidden');
      const detail = known ? `${savedUsage ? 'Last saved: ' : ''}${Number(usage.toFixed(1))}% of context used` : 'Context usage unavailable';
      compactButton.setAttribute('aria-description', detail);
      compactButton.title = detail;
    }
    function select(button, scroll = false) {
      selected = button?.row.text;
      for (const option of buttons) option.button.ariaSelected = String(option === button);
      if (button) {
        editor.setAttribute('aria-activedescendant', button.button.id);
        if (scroll) button.button.scrollIntoView({ block: 'nearest' });
      } else if (editor.getAttribute('aria-activedescendant')?.startsWith('composer-command-')) {
        editor.removeAttribute('aria-activedescendant');
      }
    }
    function dismiss() {
      if (!opening) return;
      opening = undefined;
      renderedQuery = undefined;
      select(undefined);
      skills = [];
      buttons = [];
      compactButton = undefined;
      list.hidePopover();
      list.hidden = true;
      list.replaceChildren();
    }
    function render(query) {
      renderedQuery = query;
      const active = selected;
      buttons = [];
      compactButton = undefined;
      list.replaceChildren();
      function group(title, rows) {
        if (!rows.length) return;
        const block = document.createElement('div'), heading = document.createElement('span');
        block.setAttribute('role', 'group');
        block.setAttribute('aria-label', title);
        heading.className = 'command-group-title';
        heading.ariaHidden = 'true';
        heading.textContent = title;
        block.append(heading);
        for (const row of rows) {
          const button = document.createElement('button'), label = document.createElement('span');
          button.type = 'button';
          button.tabIndex = -1;
          button.id = `composer-command-${buttons.length}`;
          button.setAttribute('role', 'option');
          button.dataset.command = row.text;
          if (['plan', 'vibe', 'autoresearch', 'goal', 'guided-goal'].includes(row.action)) button.dataset.mode = row.action;
          label.className = 'command-label';
          label.textContent = row.label ?? row.name;
          if (row.description) {
            button.dataset.description = row.description;
            button.setAttribute('aria-description', row.description);
          }
          button.append(optionIcon(row.action), label);
          if (row.action === 'compact') {
            compactButton = button;
            paintUsage();
          }
          button.disabled = !allowed[row.action];
          button.addEventListener('pointerdown', event => event.preventDefault());
          button.addEventListener('click', () => {
            const command = choice(row, query);
            dismiss();
            if (command) pick(command);
          });
          buttons.push({ row, button });
          block.append(button);
        }
        list.append(block);
      }
      if (!query.skillsOnly) {
        const visibleBuiltins = builtins.filter(row => row.action !== 'btw' || allowed.btw);
        group('Commands', matching(visibleBuiltins, query.query));
      }
      if (query.query !== 'advisor' || query.skillsOnly) group('Skills', matching(skills, query.query));
      const status = discovery === 'failed' ? 'Could not load skills. Reopen the command picker to retry.' :
        discovery === 'loading' && query.query !== 'advisor' ? 'Loading skills…' :
        discovery === 'ready' && !skills.length && (query.skillsOnly || !query.query) ? 'No installed skill commands in this chat.' :
        !buttons.length ? 'No matching commands.' : '';
      if (status) {
        const p = document.createElement('p');
        p.setAttribute('role', 'status');
        p.textContent = status;
        list.append(p);
      }
      if (buttons.length) {
        const hint = document.createElement('p');
        hint.className = 'command-menu-hint';
        hint.setAttribute('aria-hidden', 'true');
        hint.textContent = '↑↓ Navigate · Enter Run · Esc Dismiss';
        list.append(hint);
      }
      select(buttons.find(option => option.row.text === active && !option.button.disabled), Boolean(active));
    }
    function update() {
      const query = editorQuery();
      if (!query) { dismiss(); return; }
      if (!opening) {
        const request = opening = {};
        discovery = 'loading';
        onOpen();
        list.hidden = false;
        list.showPopover();
        void (async () => {
          try {
            const result = await load(scope);
            if (opening !== request) return;
            if (result.status !== 'ready' || !Array.isArray(result.skills)) discovery = 'failed';
            else {
              discovery = 'ready';
              skills = result.skills.map(({ name, description }) => ({ name, text: skillPrefix + name, description, action: 'skill' }))
                .sort((a, b) => a.name.localeCompare(b.name));
            }
          } catch { if (opening === request) discovery = 'failed'; }
          if (opening === request) update();
        })();
      }
      render(query);
    }
    editor.addEventListener('input', event => { if (!event.isComposing) update(); });
    editor.addEventListener('selectionchange', () => {
      if (opening && !sameQuery(renderedQuery, editorQuery())) update();
    });
    editor.addEventListener('compositionstart', () => { composing = true; dismiss(); });
    editor.addEventListener('compositionend', () => { composing = false; update(); });
    editor.addEventListener('keydown', event => {
      if (!opening || event.defaultPrevented || composing || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Tab') { dismiss(); return; }
      if (event.key === 'Escape') { event.preventDefault(); dismiss(); return; }
      if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      const options = buttons.filter(option => !option.button.disabled);
      if (!options.length) return;
      const i = options.findIndex(option => option.row.text === selected);
      select(options[event.key === 'ArrowUp' ? (i <= 0 ? options.length - 1 : i - 1) : (i + 1) % options.length], true);
      event.preventDefault();
    });
    return {
      dismiss,
      highlighted: () => choice(buttons.find(option => option.row.text === selected && !option.button.disabled)?.row, renderedQuery),
      setUsage(percent, saved = false) {
        if (percent === usage && saved === savedUsage) return;
        usage = percent;
        savedUsage = saved;
        paintUsage();
      },
      bind(nextScope, nextKey, nextAllowed) {
        if (nextKey !== scopeKey) dismiss();
        const changed = !allowed || Object.keys(nextAllowed).some(action => nextAllowed[action] !== allowed[action]);
        scope = nextScope;
        scopeKey = nextKey;
        allowed = nextAllowed;
        if (opening && changed) update();
      },
    };
  };
})();
