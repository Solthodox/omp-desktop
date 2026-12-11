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
    }
    function disclosure(group) {
      if (group.details) return;
      const details = document.createElement('details');
      details.className = 'processing-activity';
      const summary = document.createElement('summary');
      summary.append(group.title, group.clock);
      details.append(summary, group.body);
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
      root.append(line, body);
      if (userNode) userNode.after(root);
      else turns.append(root);
      current = { root, line, body, title, clock, started: performance.now(), startedAt,
        duration: undefined, finished: false, tool: null, tools: new Map(), phase: 'Waiting',
        lastAssistant: null, trailingEvents: [], images: new Set() };
      label(current);
      timer = setInterval(() => label(current), 1000);
      return current;
    }
    function phase(value) {
      if (!current || current.finished) return;
      const labels = { waiting: 'Waiting', working: 'Working', reasoning: 'Thinking', responding: 'Responding' };
      current.phase = labels[value] || 'Working';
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
      else current.body.remove();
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
