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
        const status = group.tool ? group.tool.intent : group.phase;
        group.title.textContent = status || '';
        group.clock.textContent = status ? ` · ${elapsed(performance.now() - group.started)}` : '';
      }
    }
    function showCurrent(group, running) {
      if (group.currentNode !== running?.node) {
        if (group.currentNode) {
          group.anchor.replaceWith(group.currentNode);
          group.currentNode = group.anchor = undefined;
        }
        if (running) {
          group.anchor = document.createComment('current tool');
          running.node.replaceWith(group.anchor);
          if (!group.live) {
            group.live = document.createElement('details');
            group.live.className = 'live-tool';
            group.liveTitle = document.createElement('summary');
            group.liveList = document.createElement('ul');
            group.liveList.className = 'activity-body';
            group.live.append(group.liveTitle, group.liveList);
            group.line.after(group.live);
          }
          group.liveList.append(running.node);
          group.live.open = false;
          group.live.hidden = false;
          group.currentNode = running.node;
        } else if (group.live) {
          group.live.hidden = true;
          group.live.open = false;
        }
      }
      group.tool = running?.card;
      if (running) group.liveTitle.textContent = running.card.name +
        (running.card.primaryTarget ? ` · ${running.card.primaryTarget}` : '');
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
        thumbnail.src = `data:${image.mimeType};base64,${image.data}`;
        thumbnail.alt = '';
        button.append(thumbnail);
        button.addEventListener('click', () => onImage(image, index));
        gallery.append(button);
      }
      if (!gallery.childElementCount) return;
      details.append(gallery);
      row.append(details);
      group.body.append(row);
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
        duration: undefined, finished: false, active: new Map(), phase: 'Waiting', lastAssistant: null, images: new Set() };
      label(current);
      timer = setInterval(() => label(current), 1000);
      return current;
    }
    function phase(value) {
      if (!current || current.finished) return;
      if (value === 'working' && current.phase === 'Waiting') return;
      const labels = { waiting: 'Waiting', reasoning: 'Thinking', responding: 'Responding' };
      current.phase = labels[value] || '';
      label(current);
    }
    function tool(card, node) {
      const group = !current || current.finished ? start() : current;
      if (node !== group.currentNode && node.parentElement !== group.body) group.body.append(node);
      if (['requested', 'running'].includes(card.state)) group.active.set(card.toolCallId, { node, card });
      else group.active.delete(card.toolCallId);
      group.phase = '';
      if (group.lastAssistant?.isConnected) {
        group.body.insertBefore(group.lastAssistant, node === group.currentNode ? group.anchor : node);
        group.lastAssistant = null;
      }
      let latest;
      for (const entry of group.active.values()) latest = entry;
      showCurrent(group, latest);
      label(group);
    }
    function assistant(node) {
      const group = current;
      if (!group || group.finished) return;
      if (group.lastAssistant?.isConnected && group.lastAssistant !== node) group.body.append(group.lastAssistant);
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
      current.active.clear();
      showCurrent(current);
      current.live?.remove();
      if (current.body.childElementCount) disclosure(current);
      else current.body.remove();
      label(current);
    }
    function reset() { stopClock(); current = undefined; }
    function discard() { current?.root.remove(); reset(); }
    return { start, phase, tool, assistant, vision, generated, finish, reset, discard, get current() { return current; } };
  }

  global.createConversationActivity = createConversationActivity;
})(window);
