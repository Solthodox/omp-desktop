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
    const terminalState = state => !['requested', 'running'].includes(state);
    function paintCallTime(entry) {
      const timeNode = entry?.timeNode;
      if (!timeNode) return;
      let timing;
      if (terminalState(entry.state)) timing = entry.duration;
      else if (entry.timed) timing = Math.max(0, performance.now() - entry.startedAt);
      const formatted = timing === undefined ? '' : precisionElapsed(timing);
      timeNode.textContent = formatted;
      timeNode.hidden = !formatted;
      const summary = timeNode.parentElement;
      if (summary?.dataset?.baseLabel) {
        summary.setAttribute('aria-label', formatted ? `${summary.dataset.baseLabel}, ${formatted}` : summary.dataset.baseLabel);
      }
    }
    function paintActiveTimes(group) {
      for (const entry of group.calls.values()) {
        if (!terminalState(entry.state) && entry.timed) paintCallTime(entry);
      }
    }
    function label(group) {
      if (!group.root.isConnected) { stopClock(); return; }
      if (group.finished) {
        group.title.textContent = group.duration === undefined ? 'Processed' : `Processed for ${elapsed(group.duration)}`;
        group.clock.textContent = '';
        group.clock.hidden = true;
      } else {
        const activeTool = group.tool;
        const detail = activeTool ? (activeTool.primaryTarget || activeTool.intent || '') : '';
        group.title.textContent = activeTool ? `${activeTool.name}${detail ? ` · ${detail}` : ''}` : group.phase;
        group.clock.textContent = ` · ${elapsed(performance.now() - group.started)}`;
        group.clock.hidden = false;
      }
      const callCount = group.calls.size;
      group.count.textContent = callCount ? ` · ${callCount} ${callCount === 1 ? 'call' : 'calls'}` : '';
      group.count.hidden = !callCount;
      const { failed, denied, interrupted } = group.issueCounts;
      const issueTotal = failed + denied + interrupted;
      group.issues.textContent = issueTotal ? ` · ${issueTotal} ${issueTotal === 1 ? 'issue' : 'issues'}` : '';
      group.issues.hidden = !issueTotal;
      if (issueTotal) {
        const parts = [];
        if (failed) parts.push(`Failed: ${failed}`);
        if (denied) parts.push(`Denied: ${denied}`);
        if (interrupted) parts.push(`Interrupted: ${interrupted}`);
        group.issues.title = parts.join(', ');
      } else {
        group.issues.title = '';
      }
      if (!group.finished && group.details?.open) paintActiveTimes(group);
    }
    function disclosure(group) {
      if (group.details) return;
      const details = document.createElement('details');
      details.className = 'processing-activity';
      const summary = document.createElement('summary');
      summary.append(group.title, group.count, group.issues, group.clock);
      details.append(summary, group.body);
      details.addEventListener?.('toggle', () => {
        if (details.open) paintActiveTimes(group);
      });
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
      const count = document.createElement('span');
      count.className = 'activity-count';
      count.hidden = true;
      const issues = document.createElement('span');
      issues.className = 'activity-issues';
      issues.hidden = true;
      const clock = document.createElement('span');
      clock.className = 'activity-clock';
      clock.setAttribute('aria-hidden', 'true');
      line.append(title, count, issues, clock);
      const body = document.createElement('ul');
      body.className = 'activity-body';
      body.hidden = true;
      root.append(line, body);
      if (userNode) userNode.after(root);
      else turns.append(root);
      current = { root, line, body, title, count, issues, clock, started: performance.now(), startedAt,
        duration: undefined, finished: false, tool: null, tools: new Map(), calls: new Map(),
        issueCounts: { failed: 0, denied: 0, interrupted: 0 }, phase: 'Waiting',
        lastAssistant: null, trailingEvents: [], images: new Set() };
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
      if (card?.toolCallId) {
        const timeNode = node.querySelector?.('.tool-card-time') || null;
        let entry = group.calls.get(card.toolCallId);
        const prevState = entry?.state;
        if (!entry) {
          const active = !terminalState(card.state);
          entry = {
            state: card.state,
            startedAt: active ? performance.now() : undefined,
            timed: active,
            duration: undefined,
            timeNode,
          };
          group.calls.set(card.toolCallId, entry);
        } else {
          entry.state = card.state;
          entry.timeNode = timeNode;
        }
        if (prevState !== card.state) {
          if (prevState && prevState in group.issueCounts) group.issueCounts[prevState]--;
          if (card.state in group.issueCounts) group.issueCounts[card.state]++;
        }
        if (terminalState(entry.state)) {
          if (entry.timed && entry.duration === undefined) {
            entry.duration = Math.max(0, performance.now() - entry.startedAt);
          }
          paintCallTime(entry);
        } else if (group.details?.open) {
          paintCallTime(entry);
        }
      }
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
      for (const entry of current.calls.values()) {
        if (entry.timed && entry.duration === undefined && !terminalState(entry.state)) {
          entry.duration = Math.max(0, performance.now() - entry.startedAt);
          paintCallTime(entry);
        }
      }
      if (current.body.childElementCount) disclosure(current);
      else current.body.remove();
      current.tools.clear();
      current.tool = null;
      label(current);
    }
    function withHistoryChunk(render) {
      const saved = current;
      stopClock();
      current = undefined;
      try {
        return render();
      } finally {
        stopClock();
        current = saved;
        if (current && !current.finished && current.root.isConnected) {
          label(current);
          timer = setInterval(() => label(current), 1000);
        }
      }
    }
    function reset() { stopClock(); current = undefined; }
    function discard() { current?.root.remove(); reset(); }
    return { start, phase, tool, event, assistant, vision, generated, finish, withHistoryChunk, reset, discard, get current() { return current; } };
  }

  global.createConversationActivity = createConversationActivity;
})(window);
