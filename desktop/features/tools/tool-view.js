(function installToolView(global) {
  'use strict';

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

    function putTool(card) {
      if (!card || typeof card.toolCallId !== 'string') return;
      const li = listItem(card.toolCallId);
      if (!li) return;
      const old = states.get(card.toolCallId);
      const stable = { ...card, images: card.images ?? old?.images ?? [] };
      states.set(card.toolCallId, stable);
      let root = li.querySelector(':scope > .tool-card-presenter');
      const expanded = root?.querySelector('details')?.open ?? false;
      const focused = root?.contains(document.activeElement) ? document.activeElement : null;
      const focusSelector = focused?.classList.contains('tool-card-image') ? '.tool-card-image' :
        focused?.closest('summary') ? '.tool-card-details > summary' : null;
      const focusIndex = focusSelector ? [...root.querySelectorAll(focusSelector)].indexOf(focused) : -1;
      const scrollTop = turns.scrollTop;
      const next = document.createElement('section');
      next.className = 'tool-card tool-card-presenter';
      next.setAttribute('aria-label', `${card.name} tool`);
      const summary = document.createElement('div');
      summary.className = 'tool-card-summary';
      text(summary, 'span', 'tool-card-name', card.name);
      if (card.primaryTarget) {
        // The feed caps targets at 160 characters. A target at that limit may
        // have been clipped, so it cannot be safely reconstructed as a link.
        const completeTarget = card.primaryTarget.length < 160;
        const link = completeTarget && typeof global.createSafeChatLink === 'function'
          ? global.createSafeChatLink(card.primaryTarget, card.primaryTarget)
          : null;
        if (link?.tagName === 'A') {
          link.classList.add('tool-card-target');
          summary.append(link);
        } else {
          text(summary, 'code', 'tool-card-target', card.primaryTarget);
        }
      }
      text(summary, 'span', `tool-card-state tool-card-state-${card.state}`, card.state);
      next.append(summary);
      if (card.intent) text(next, 'p', 'tool-intent', card.intent);
      if (card.progress) text(next, 'p', 'tool-card-progress', card.progress);
      if (card.editChanges?.withheld) {
        text(next, 'p', 'tool-card-withheld', 'Sensitive change preview withheld.');
      } else if (card.editChanges?.files?.length) {
        text(next, 'strong', 'tool-card-diff-label',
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
        next.append(diff);
        if (card.editChanges.truncated) text(next, 'span', 'tool-card-truncated', 'Additional changes omitted.');
      }
      for (const image of stable.images) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'tool-card-image';
        button.setAttribute('aria-label', 'Open tool result image');
        const img = document.createElement('img');
        img.alt = 'Tool result image';
        img.src = `data:${image.mimeType};base64,${image.data}`;
        button.append(img);
        if (typeof onImage === 'function') button.addEventListener('click', () => onImage(image));
        next.append(button);
      }
      if (card.unavailableAttachments > 0) {
        text(next, 'p', 'tool-card-withheld', 'Attachment unavailable.');
      }
      const details = document.createElement('details');
      details.open = expanded;
      details.className = 'tool-card-details';
      text(details, 'summary', '', 'Details');
      if (card.argumentsText) text(details, 'pre', 'tool-card-arguments', card.argumentsText);
      if (card.resultText) {
        const result = document.createElement('pre');
        result.className = 'tool-card-result';
        if (card.resultText !== 'Sensitive preview withheld.' &&
            !card.resultText.endsWith('[Preview truncated]') &&
            typeof global.appendChatLinkedText === 'function') {
          global.appendChatLinkedText(result, card.resultText);
        } else {
          result.textContent = card.resultText;
        }
        details.append(result);
      }
      next.append(details);
      if (root) root.replaceWith(next);
      else li.append(next);
      turns.scrollTop = scrollTop;
      if (focusSelector) next.querySelectorAll(focusSelector)[focusIndex]?.focus();
    }

    function clear() {
      for (const li of turns.querySelectorAll('li')) li.querySelector(':scope > .tool-card-presenter')?.remove();
      states.clear();
    }
    return { putTool, clear };
  }

  global.createToolView = createToolView;
})(window);
