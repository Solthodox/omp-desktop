(function installToolView(global) {
  'use strict';

  function childOutcomes(children, runningLabel = 'still running') {
    const { document } = global;
    const list = document.createElement('ul');
    list.className = 'tool-child-outcomes';
    list.setAttribute('aria-label', 'Subagents');
    let running = 0;
    const add = (parent, tag, className, text) => {
      const node = document.createElement(tag);
      node.className = className; node.textContent = text;
      parent.append(node);
    };
    for (const child of children) {
      if (child.status === 'running') { running++; continue; }
      const row = document.createElement('li');
      row.className = 'tool-child-outcome';
      row.dataset.status = child.status;
      add(row, 'span', 'tool-child-name', child.name || child.key);
      add(row, 'span', 'tool-child-state', child.status === 'completed' ? 'done' : child.status);
      if (Number.isFinite(child.durationMs)) {
        const seconds = child.durationMs / 1000;
        const elapsed = seconds < 60 ? `${seconds.toFixed(1)}s` :
          `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
        add(row, 'span', 'tool-child-time', `· ${elapsed}`);
      }
      list.append(row);
    }
    if (running) add(list, 'li', 'tool-child-running', `${running} ${runningLabel}`);
    return list;
  }
  global.createChildOutcomes = childOutcomes;

  const formatToolState = state => ({
    requested: 'Queued',
    running: 'Running',
    completed: 'Done',
    denied: 'Denied',
    failed: 'Failed',
    interrupted: 'Interrupted',
  }[state] || state);

  const isActiveState = state => state === 'requested' || state === 'running';

  const shouldShowProgress = card => Boolean(card?.progress) && (isActiveState(card.state) || !card.resultText);

  function createToolView({ turns = global.document?.getElementById('turns'), toolCards = new Map(), onImage } = {}) {
    if (!turns?.ownerDocument) throw new TypeError('The #turns list is required.');
    const document = turns.ownerDocument;
    const states = new Map();

    function text(parent, tag, className, value) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      node.textContent = value;
      parent.append(node);
      return node;
    }

    function listItem(id) {
      const entry = typeof toolCards?.get === 'function' ? toolCards.get(id) : toolCards[id];
      const node = entry?.item || entry?.node || entry;
      return node?.tagName === 'LI' ? node : turns.querySelector(`li[data-tool-call-id="${CSS.escape(id)}"]`);
    }

    function syncSummaryLabel(summary, card, timeNode) {
      const detail = card.primaryTarget || card.intent || '';
      const baseLabel = `${card.name}${detail ? ` · ${detail}` : ''}, ${formatToolState(card.state)}`;
      summary.dataset.baseLabel = baseLabel;
      const timeText = timeNode && !timeNode.hidden ? timeNode.textContent : '';
      summary.setAttribute('aria-label', timeText ? `${baseLabel}, ${timeText}` : baseLabel);
    }

    function putTool(card) {
      if (!card || typeof card.toolCallId !== 'string') return;
      const li = listItem(card.toolCallId);
      if (!li) return;
      const old = states.get(card.toolCallId);
      const prevCard = old?.card;
      const stable = { ...card, images: card.images ?? prevCard?.images ?? [] };
      stable.children = card.children ?? prevCard?.children;
      const showProgress = shouldShowProgress(stable);
      if (old?.root && old.root.parentElement === li && old.stateNode && prevCard &&
          prevCard.name === stable.name &&
          prevCard.primaryTarget === stable.primaryTarget &&
          prevCard.intent === stable.intent &&
          prevCard.argumentsText === stable.argumentsText &&
          prevCard.resultText === stable.resultText &&
          (prevCard.unavailableAttachments || 0) === (stable.unavailableAttachments || 0) &&
          !prevCard.children?.length && !stable.children?.length &&
          !prevCard.editChanges?.files?.length && !stable.editChanges?.files?.length &&
          (prevCard.images === stable.images || (!prevCard.images?.length && !stable.images?.length)) &&
          shouldShowProgress(prevCard) === showProgress) {
        old.card = stable;
        const nextStateClass = `tool-card-state tool-card-state-${stable.state}`;
        const stateLabel = formatToolState(stable.state);
        if (old.stateNode.className !== nextStateClass) old.stateNode.className = nextStateClass;
        if (old.stateNode.textContent !== stateLabel) old.stateNode.textContent = stateLabel;
        if (old.summaryNode) syncSummaryLabel(old.summaryNode, stable, old.timeNode);
        if (old.progressNode && old.progressNode.textContent !== stable.progress) {
          old.progressNode.textContent = stable.progress;
        }
        if (old.emptyNode) {
          const emptyText = isActiveState(stable.state) ? 'Waiting for output…' : 'No additional output.';
          if (old.emptyNode.textContent !== emptyText) old.emptyNode.textContent = emptyText;
        }
        return;
      }
      let root = li.querySelector(':scope > .tool-card-presenter');
      const expanded = root?.querySelector('details')?.open ?? false;
      const prevTimeNode = root?.querySelector?.('.tool-card-time') || null;
      const prevTimeText = prevTimeNode?.textContent || '';
      const prevTimeHidden = prevTimeNode ? Boolean(prevTimeNode.hidden) : true;
      const focused = root?.contains(document.activeElement) ? document.activeElement : null;
      const focusSelector = focused?.classList.contains('tool-card-image') ? '.tool-card-image' :
        focused?.tagName === 'A' ? '.tool-card-content a' :
        focused?.closest('summary') ? '.tool-card-details > summary' : null;
      const focusIndex = focusSelector ? [...root.querySelectorAll(focusSelector)].indexOf(focused) : -1;
      const scrollTop = turns.scrollTop;

      const next = document.createElement('section');
      next.className = 'tool-card tool-card-presenter';
      next.setAttribute('aria-label', `${card.name} tool`);

      const details = document.createElement('details');
      details.open = expanded;
      details.className = 'tool-card-details';

      const summary = document.createElement('summary');
      summary.className = 'tool-card-summary';
      text(summary, 'span', 'tool-card-name', card.name);
      const summaryTarget = card.primaryTarget || card.intent || '';
      const targetNode = text(summary, 'span', 'tool-card-target', summaryTarget);
      if (summaryTarget) targetNode.title = summaryTarget;
      else targetNode.hidden = true;
      const stateNode = text(summary, 'span', `tool-card-state tool-card-state-${card.state}`, formatToolState(card.state));
      const timeNode = text(summary, 'span', 'tool-card-time', prevTimeText);
      timeNode.hidden = prevTimeHidden || !prevTimeText;
      syncSummaryLabel(summary, stable, timeNode);
      details.append(summary);

      const content = document.createElement('div');
      content.className = 'tool-card-content';

      if (card.intent && card.primaryTarget && card.intent !== card.primaryTarget) {
        text(content, 'p', 'tool-card-intent', card.intent);
      }
      if (card.primaryTarget && card.primaryTarget.length < 160 && typeof global.createSafeChatLink === 'function') {
        // The feed caps targets at 160 characters. A target at that limit may
        // have been clipped, so it cannot be safely reconstructed as a link.
        const link = global.createSafeChatLink(card.primaryTarget, card.primaryTarget);
        if (link?.tagName === 'A') {
          link.classList.add('tool-card-target-link');
          const linkRow = document.createElement('div');
          linkRow.className = 'tool-card-link-row';
          linkRow.append(link);
          content.append(linkRow);
        }
      }
      const progressNode = showProgress ? text(content, 'p', 'tool-card-progress', card.progress) : null;
      if (stable.children?.length) {
        content.append(childOutcomes(stable.children, card.state === 'running' || card.name === 'wait' ? 'still running' : 'started'));
      }
      if (card.editChanges?.files?.length) {
        text(content, 'strong', 'tool-card-diff-label',
          card.editChanges.kind === 'applied' ? 'Applied changes' : 'Proposed changes');
        const lines = [];
        for (const file of card.editChanges.files) {
          if (lines.length >= 6) break;
          lines.push(`--- ${file.path}`);
          for (const line of file.diff.split(/\r?\n/)) {
            if (lines.length >= 6) break;
            lines.push(line);
          }
        }
        const diff = document.createElement('pre');
        diff.className = `tool-card-diff tool-card-diff-${card.editChanges.kind}`;
        for (const line of lines) {
          const node = document.createElement('span');
          node.className = line.startsWith('+') ? 'tool-card-diff-line tool-card-diff-add' :
            line.startsWith('-') ? 'tool-card-diff-line tool-card-diff-remove' : 'tool-card-diff-line';
          node.textContent = line;
          diff.append(node, document.createTextNode('\n'));
        }
        content.append(diff);
        if (card.editChanges.truncated) text(content, 'span', 'tool-card-truncated', 'Additional changes omitted.');
      }
      for (const image of stable.images) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'tool-card-image';
        button.setAttribute('aria-label', 'Open tool result image');
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.decoding = 'async';
        img.alt = 'Tool result image';
        img.src = `data:${image.mimeType};base64,${image.data}`;
        button.append(img);
        if (typeof onImage === 'function') button.addEventListener('click', () => onImage(image));
        content.append(button);
      }
      if (card.unavailableAttachments > 0) {
        text(content, 'p', 'tool-card-note', 'Attachment unavailable.');
      }
      if (card.argumentsText) {
        text(content, 'span', 'tool-card-section-label', 'Input');
        text(content, 'pre', 'tool-card-arguments', card.argumentsText);
      }
      if (card.resultText) {
        text(content, 'span', 'tool-card-section-label', 'Output');
        const result = document.createElement('pre');
        result.className = 'tool-card-result';
        if (!card.resultText.endsWith('[Preview truncated]') &&
            typeof global.appendChatLinkedText === 'function') {
          global.appendChatLinkedText(result, card.resultText);
        } else {
          result.textContent = card.resultText;
        }
        content.append(result);
      }
      const emptyNode = !content.childElementCount
        ? text(content, 'p', 'tool-card-empty', isActiveState(card.state) ? 'Waiting for output…' : 'No additional output.')
        : null;

      details.append(content);
      next.append(details);
      if (root) root.replaceWith(next);
      else li.append(next);
      states.set(card.toolCallId, { card: stable, root: next, summaryNode: summary, stateNode, timeNode, progressNode, emptyNode });
      turns.scrollTop = scrollTop;
      if (focusSelector && focusIndex >= 0) next.querySelectorAll(focusSelector)[focusIndex]?.focus({ preventScroll: true });
    }

    function clear() {
      for (const li of turns.querySelectorAll('li')) li.querySelector(':scope > .tool-card-presenter')?.remove();
      states.clear();
    }
    return { putTool, clear };
  }

  global.createToolView = createToolView;
})(window);
