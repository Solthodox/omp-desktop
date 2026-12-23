(function installChatFind(global) {
  'use strict';

  function createChatFind({ turns, bar, input, count, prev, next, close }) {
    let ranges = [];
    let activeIndex = -1;
    let open = false;

    function clearHighlights() {
      ranges = [];
      activeIndex = -1;
      if (global.CSS?.highlights) {
        global.CSS.highlights.delete('chat-find');
        global.CSS.highlights.delete('chat-find-current');
      }
      count.textContent = '';
      prev.disabled = true;
      next.disabled = true;
    }

    function paintHighlights() {
      if (global.CSS?.highlights && typeof global.Highlight === 'function') {
        if (ranges.length) {
          global.CSS.highlights.set('chat-find', new global.Highlight(...ranges));
          if (activeIndex >= 0 && ranges[activeIndex]) {
            global.CSS.highlights.set('chat-find-current', new global.Highlight(ranges[activeIndex]));
          } else {
            global.CSS.highlights.delete('chat-find-current');
          }
        } else {
          global.CSS.highlights.delete('chat-find');
          global.CSS.highlights.delete('chat-find-current');
        }
      }
      count.textContent = input.value.trim()
        ? (ranges.length ? `${activeIndex + 1} / ${ranges.length}` : '0 / 0')
        : '';
      prev.disabled = ranges.length < 2;
      next.disabled = ranges.length < 2;
    }

    function revealActivityAncestors(el) {
      if (!el?.closest?.('.activity-row')) return;
      const toOpen = [];
      let cur = el;
      while (cur && cur !== turns) {
        if (cur.tagName === 'DETAILS' && !cur.open) {
          const summary = cur.firstElementChild?.tagName === 'SUMMARY' ? cur.firstElementChild : null;
          if (!summary || !summary.contains(el)) toOpen.push(cur);
        }
        cur = cur.parentElement;
      }
      for (let i = toOpen.length - 1; i >= 0; i--) toOpen[i].open = true;
    }

    function scrollToCurrent() {
      const range = ranges[activeIndex];
      if (!range) return;
      const el = range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement;
      revealActivityAncestors(el);
      const reduced = global.matchMedia('(prefers-reduced-motion: reduce)').matches;
      el?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
    }

    function search() {
      const query = input.value.trim().toLowerCase();
      ranges = [];
      activeIndex = -1;
      if (!query || !turns) {
        paintHighlights();
        return;
      }
      const walker = document.createTreeWalker(turns, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
          const parent = node.parentElement;
          if (!parent || parent.closest('[hidden], .chat-copy, .edit-resend-action')) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      let node;
      while ((node = walker.nextNode())) {
        const lower = node.nodeValue.toLowerCase();
        let pos = 0;
        while ((pos = lower.indexOf(query, pos)) !== -1) {
          const range = document.createRange();
          range.setStart(node, pos);
          range.setEnd(node, pos + query.length);
          ranges.push(range);
          pos += query.length;
          if (ranges.length >= 500) break;
        }
        if (ranges.length >= 500) break;
      }
      if (ranges.length) {
        activeIndex = 0;
        paintHighlights();
        scrollToCurrent();
      } else {
        paintHighlights();
      }
    }

    function step(delta) {
      if (!ranges.length) return;
      activeIndex = (activeIndex + delta + ranges.length) % ranges.length;
      paintHighlights();
      scrollToCurrent();
    }

    function show() {
      open = true;
      bar.hidden = false;
      input.focus();
      input.select();
      if (input.value.trim()) search();
    }

    function hide() {
      if (!open && bar.hidden) return;
      open = false;
      bar.hidden = true;
      clearHighlights();
    }

    input.addEventListener('input', search);
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        step(event.shiftKey ? -1 : 1);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        hide();
      }
    });
    prev.addEventListener('click', () => step(-1));
    next.addEventListener('click', () => step(1));
    close.addEventListener('click', hide);

    return {
      show,
      hide,
      refresh() { if (open && input.value.trim()) search(); },
      isOpen: () => open,
    };
  }

  global.createChatFind = createChatFind;
})(window);
