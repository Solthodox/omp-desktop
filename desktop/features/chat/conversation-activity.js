(function installConversationActivity(global) {
  'use strict';

  function createConversationActivity({ turns, onImage }) {
    let current, timer;
    const elapsed = duration => {
      if (duration < 1000) return '<1s';
      const seconds = Math.round(duration / 1000);
      return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
    };
    function stopClock() { clearInterval(timer); timer = undefined; }
    function label(group) {
      if (!group.root.isConnected) { stopClock(); return; }
      if (group.finished) {
        group.title.textContent = group.duration === undefined ? 'Processed' : `Processed for ${elapsed(group.duration)}`;
        group.clock.textContent = '';
      } else {
        group.title.textContent = group.tool ? `${group.tool.name}${group.tool.primaryTarget ? ` · ${group.tool.primaryTarget}` : ''}` : 'Thinking';
        group.clock.textContent = ` · ${elapsed(performance.now() - group.started)}`;
      }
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
        duration: undefined, finished: false, tool: null, lastAssistant: null, images: new Set() };
      label(current);
      timer = setInterval(() => label(current), 1000);
      return current;
    }
    function tool(card, node) {
      const group = !current || current.finished ? start() : current;
      if (node.parentElement !== group.body) group.body.append(node);
      group.tool = ['requested', 'running'].includes(card.state) ? card : null;
      if (group.lastAssistant?.isConnected) {
        group.body.insertBefore(group.lastAssistant, node);
        group.lastAssistant = null;
      }
      label(group);
    }
    function assistant(node) {
      const group = current;
      if (!group || group.finished) return;
      if (group.lastAssistant?.isConnected && group.lastAssistant !== node) group.body.append(group.lastAssistant);
      group.lastAssistant = node;
      group.tool = null;
      label(group);
    }
    function vision(images, key) {
      if (!Array.isArray(images) || !images.length) return;
      const group = !current || current.finished ? start() : current;
      if (key && group.images.has(key)) return;
      if (key) group.images.add(key);
      const row = document.createElement('li');
      const details = document.createElement('details');
      details.className = 'activity-vision';
      const summary = document.createElement('summary');
      summary.textContent = `Saw ${images.length} ${images.length === 1 ? 'image' : 'images'}`;
      details.append(summary);
      const gallery = document.createElement('div');
      gallery.className = 'activity-gallery';
      for (const [index, image] of images.entries()) {
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(image?.mimeType) || typeof image.data !== 'string') continue;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'activity-image';
        button.setAttribute('aria-label', `Open seen image ${index + 1}`);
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
    function finish(duration, saved = false) {
      if (!current || current.finished) return;
      stopClock();
      current.duration = saved ? duration : duration ?? performance.now() - current.started;
      current.finished = true;
      if (current.body.childElementCount) {
        const details = document.createElement('details');
        details.className = 'processing-activity';
        const summary = document.createElement('summary');
        summary.append(current.title, current.clock);
        details.append(summary, current.body);
        current.body.hidden = false;
        current.line.replaceWith(details);
      } else current.body.remove();
      current.tool = null;
      label(current);
    }
    function reset() { stopClock(); current = undefined; }
    function discard() { current?.root.remove(); reset(); }
    return { start, tool, assistant, vision, finish, reset, discard, get current() { return current; } };
  }

  global.createConversationActivity = createConversationActivity;
})(window);
