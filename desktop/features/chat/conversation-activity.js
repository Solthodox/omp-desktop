(function installConversationActivity(global) {
  'use strict';

  function createConversationActivity({ turns, onImage }) {
    let current, timer;
    function stopClock() { clearInterval(timer); timer = undefined; }
    const elapsed = duration => {
      if (duration < 1000) return '<1s';
      const seconds = Math.round(duration / 1000);
      return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
    };
    const precisionElapsed = duration => {
      if (!Number.isFinite(duration) || duration < 0) return '';
      if (duration < 1000) return '<1s';
      if (duration < 10000) return `${(duration / 1000).toFixed(1)}s`;
      if (duration < 60000) return `${Math.round(duration / 1000)}s`;
      return `${Math.floor(duration / 60000)}m ${String(Math.round(duration % 60000 / 1000)).padStart(2, '0')}s`;
    };
    const traceState = state => ({
      requested: 'Queued', running: 'Running', completed: 'Done', denied: 'Denied',
      failed: 'Failed', interrupted: 'Interrupted',
    }[state] || state);
    const terminalState = state => !['requested', 'running'].includes(state);
    function traceTiming(entry) {
      if (terminalState(entry.state)) return entry.duration;
      return entry.timed ? Math.max(0, performance.now() - entry.startedAt) : undefined;
    }
    function paintTraceRow(group, entry) {
      if (!entry?.stateNode) return;
      const state = traceState(entry.state);
      const timing = traceTiming(entry);
      const detail = entry.target || entry.intent || '';
      entry.nameNode.textContent = entry.name;
      entry.targetNode.textContent = detail;
      entry.targetNode.title = detail;
      entry.targetNode.hidden = !detail;
      entry.stateNode.textContent = state;
      entry.stateNode.dataset.state = entry.state;
      entry.timeNode.textContent = precisionElapsed(timing);
      entry.timeNode.hidden = timing === undefined;
      entry.button.dataset.state = entry.state;
      entry.button.setAttribute('aria-label', `${entry.name}${detail ? ` · ${detail}` : ''}: ${state}${timing === undefined ? '' : ` in ${precisionElapsed(timing)}`}. Show in details`);
      if (group.traceBox) group.traceBox.hidden = group.trace.size === 0;
    }
    function paintLiveTrace(group) {
      for (const entry of group.trace.values()) {
        if (!terminalState(entry.state) && entry.timed) paintTraceRow(group, entry);
      }
    }
    function traceTool(group, card, node) {
      if (!card?.toolCallId || !card.name || !group.traceBox) return;
      let entry = group.trace.get(card.toolCallId);
      if (!entry) {
        const row = document.createElement('li');
        row.className = 'tool-trace-item';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'tool-trace-row';
        const marker = document.createElement('span');
        marker.className = 'tool-trace-marker';
        marker.setAttribute('aria-hidden', 'true');
        const copy = document.createElement('span');
        copy.className = 'tool-trace-copy';
        const head = document.createElement('span');
        head.className = 'tool-trace-head';
        const name = document.createElement('span');
        name.className = 'tool-trace-name';
        const target = document.createElement('span');
        target.className = 'tool-trace-target';
        head.append(name, target);
        const meta = document.createElement('span');
        meta.className = 'tool-trace-meta';
        const state = document.createElement('span');
        state.className = 'tool-trace-state';
        const time = document.createElement('span');
        time.className = 'tool-trace-time';
        meta.append(state, time);
        copy.append(head, meta);
        button.append(marker, copy);
        row.append(button);
        group.traceBox.append(row);
        const recordedAt = Number.isFinite(card.at) ? card.at : undefined;
        const terminal = terminalState(card.state);
        entry = {
          id: card.toolCallId, name: card.name, target: '', intent: '', state: card.state, node,
          button, nameNode: name, targetNode: target, stateNode: state, timeNode: time,
          duration: undefined, startedAt: performance.now(), startAt: recordedAt,
          timed: !terminal && recordedAt === undefined,
        };
        button.addEventListener('click', () => {
          if (!entry.node?.isConnected) return;
          const focus = entry.node.querySelector?.('.tool-card-details > summary') || entry.node;
          focus.scrollIntoView?.({ block: 'nearest' });
          focus.focus?.({ preventScroll: true });
        });
        group.trace.set(card.toolCallId, entry);
      }
      entry.node = node || entry.node;
      entry.name = card.name;
      if (typeof card.primaryTarget === 'string') entry.target = card.primaryTarget;
      if (typeof card.intent === 'string') entry.intent = card.intent;
      entry.state = card.state;
      if (terminalState(entry.state) && entry.duration === undefined) {
        if (entry.startAt !== undefined && Number.isFinite(card.at)) entry.duration = Math.max(0, card.at - entry.startAt);
        else if (entry.timed) entry.duration = Math.max(0, performance.now() - entry.startedAt);
      }
      paintTraceRow(group, entry);
    }
    function label(group) {
      if (!group.root.isConnected) { stopClock(); return; }
      if (group.finished) {
        group.title.textContent = group.duration === undefined ? 'Processed' : `Processed for ${elapsed(group.duration)}`;
        group.clock.textContent = '';
      } else {
        const tool = group.tool;
        group.title.textContent = tool ? `${tool.name}${tool.primaryTarget ? ` · ${tool.primaryTarget}` : ''}` : group.phase;
        group.clock.textContent = ` · ${elapsed(performance.now() - group.started)}`;
      }
      paintLiveTrace(group);
    }
    function disclosure(group) {
      if (group.details) return;
      const details = document.createElement('details');
      details.className = 'processing-activity';
      const summary = document.createElement('summary');
      summary.append(group.title, group.clock);
      details.append(summary, group.traceBox, group.body);
      group.line.replaceWith(details);
      group.details = details;
      group.body.hidden = false;
    }
    function addImageActivity(images, key, labelText) {
      if (!Array.isArray(images) || !images.length) return;
      const group = !current || current.finished ? start() : current;
      if (key && group.images.has(key)) return;
      if (key) group.images.add(key);
      const row = document.createElement('li');
      const details = document.createElement('details');
      details.className = 'activity-vision';
      const summary = document.createElement('summary');
      summary.textContent = `${labelText} ${images.length} ${images.length === 1 ? 'image' : 'images'}`;
      details.append(summary);
      const gallery = document.createElement('div');
      gallery.className = 'activity-gallery';
      for (const [index, image] of images.entries()) {
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(image?.mimeType) || typeof image.data !== 'string') continue;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'activity-image';
        button.setAttribute('aria-label', `Open ${labelText.toLowerCase()} image ${index + 1}`);
        const thumbnail = document.createElement('img');
        thumbnail.loading = 'lazy';
        thumbnail.decoding = 'async';
        thumbnail.src = `data:${image.mimeType};base64,${image.data}`;
        thumbnail.alt = '';
        if (labelText === 'Generated') {
          button.dataset.generatedImage = 'true';
          thumbnail.dataset.generatedImage = 'true';
        }
        button.append(thumbnail);
        button.addEventListener('click', () => onImage(image, index, { generated: labelText === 'Generated', element: thumbnail }));
        gallery.append(button);
      }
      if (!gallery.childElementCount) return;
      details.append(gallery);
      row.append(details);
      group.body.append(row);
      disclosure(group);
    }
    function start(userNode, { startedAt } = {}) {
      if (current && !current.finished) {
        if (userNode) userNode.after(current.root);
        return current;
      }
      stopClock();
      const root = document.createElement('li');
      root.className = 'activity-row';
      const line = document.createElement('div');
      line.className = 'processing-status';
      const title = document.createElement('span');
      title.className = 'activity-title';
      const clock = document.createElement('span');
      clock.className = 'activity-clock';
      line.append(title, clock);
      const body = document.createElement('ul');
      body.className = 'activity-body';
      body.hidden = true;
      const traceBox = document.createElement('ol');
      traceBox.className = 'tool-trace';
      traceBox.setAttribute('aria-label', 'Tool activity timeline');
      traceBox.hidden = true;
      root.append(line, body);
      if (userNode) userNode.after(root);
      else turns.append(root);
      current = { root, line, body, title, clock, started: performance.now(), startedAt,
        duration: undefined, finished: false, tool: null, tools: new Map(), phase: 'Waiting',
        trace: new Map(), traceBox, lastAssistant: null, trailingEvents: [], images: new Set() };
      label(current);
      timer = setInterval(() => label(current), 1000);
      return current;
    }
    function phase(value) {
      if (!current || current.finished) return;
      const labels = { waiting: 'Waiting', working: 'Working', reasoning: 'Thinking', responding: 'Responding' };
      const nextPhase = labels[value] || 'Working';
      if (current.phase === nextPhase) return;
      current.phase = nextPhase;
      label(current);
    }
    function archiveTail(group) {
      if (group.lastAssistant?.isConnected) group.body.append(group.lastAssistant);
      group.body.append(...group.trailingEvents);
      group.lastAssistant = null;
      group.trailingEvents.length = 0;
      if (group.body.childElementCount) disclosure(group);
    }
    function tool(card, node) {
      const group = !current || current.finished ? start() : current;
      if (node.parentElement !== group.body) {
        archiveTail(group);
        group.body.append(node);
      }
      traceTool(group, card, node);
      if (['requested', 'running'].includes(card.state)) group.tools.set(card.toolCallId, card);
      else group.tools.delete(card.toolCallId);
      group.tool = null;
      for (const active of group.tools.values()) group.tool = active;
      if (!group.tool && group.phase !== 'Responding') group.phase = 'Working';
      disclosure(group);
      label(group);
    }
    function event(node) {
      const group = current;
      if (!group || group.finished) { turns.append(node); return; }
      // An advisory after a final answer must not hide that answer. If more
      // work follows, archive the answer and trailing events together in order.
      if (group.lastAssistant?.isConnected) {
        group.trailingEvents.push(node);
        turns.append(node);
        return;
      }
      group.body.append(node);
      disclosure(group);
    }
    function assistant(node) {
      const group = current;
      if (!group || group.finished) return;
      if (group.lastAssistant === node && group.phase === 'Responding') return;
      if (group.lastAssistant !== node) archiveTail(group);
      group.lastAssistant = node;
      group.phase = 'Responding';
      label(group);
    }
    function vision(images, key) { addImageActivity(images, key, 'Saw'); }
    function generated(images, key) { addImageActivity(images, key, 'Generated'); }
    function finish(duration, saved = false) {
      if (!current || current.finished) return;
      stopClock();
      current.duration = saved ? duration : duration ?? performance.now() - current.started;
      current.finished = true;
      if (current.body.childElementCount) disclosure(current);
      else {
        current.body.remove();
        current.traceBox.remove();
      }
      current.tools.clear();
      current.tool = null;
      label(current);
    }
    function reset() { stopClock(); current = undefined; }
    function discard() { current?.root.remove(); reset(); }
    return { start, phase, tool, event, assistant, vision, generated, finish, reset, discard, get current() { return current; } };
  }

  global.createConversationActivity = createConversationActivity;
})(window);
