(function installTurnRail(global) {
  'use strict';

  const MAX_PREVIEW = 150;

  const normalize = value => String(value || '').replace(/\s+/gu, ' ').trim();
  const preview = value => {
    const text = normalize(value);
    if (!text) return 'Message';
    return text.length > MAX_PREVIEW ? `${text.slice(0, MAX_PREVIEW - 1).trimEnd()}…` : text;
  };

  function createTurnRail({
    scroller,
    rail,
    list,
    preview: previewBox,
    previewIndex,
    previewText,
    minTurns = 3,
    reduceMotion = () => false,
  }) {
    if (!scroller || !rail || !list) return { refresh() {}, update() {}, dispose() {} };
    let entries = [];
    let active = -1;
    let frame;

    const userTurns = () => Array.from(scroller.children || []).filter(node =>
      node?.matches?.('li[data-role="user"]'));
    const hidePreview = () => { if (previewBox) previewBox.hidden = true; };

    function showPreview(index) {
      const entry = entries[index];
      if (!entry || !previewBox) return;
      if (previewIndex) previewIndex.textContent = `Turn ${index + 1} of ${entries.length}`;
      if (previewText) previewText.textContent = entry.text;
      previewBox.hidden = false;
      const railRect = rail.getBoundingClientRect?.();
      const buttonRect = entry.button.getBoundingClientRect?.();
      if (railRect?.height && buttonRect) {
        const center = buttonRect.top - railRect.top + buttonRect.height / 2;
        previewBox.style.top = `${Math.max(22, Math.min(railRect.height - 22, center))}px`;
      }
    }

    function setActive(index) {
      if (index === active) return;
      if (entries[active]?.button) entries[active].button.removeAttribute('aria-current');
      active = index;
      const button = entries[active]?.button;
      if (!button) return;
      button.setAttribute('aria-current', 'location');
      if (list.clientHeight && list.scrollHeight > list.clientHeight && button.offsetTop !== undefined) {
        const top = button.offsetTop - list.clientHeight / 2 + (button.offsetHeight || 0) / 2;
        list.scrollTop = Math.max(0, Math.min(list.scrollHeight - list.clientHeight, top));
      }
    }

    function update() {
      frame = undefined;
      if (!entries.length) return;
      if (scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 24) {
        setActive(entries.length - 1);
        return;
      }
      const scrollerRect = scroller.getBoundingClientRect?.();
      if (!scrollerRect?.height) {
        setActive(0);
        return;
      }
      const marker = scrollerRect.top + Math.min(140, scrollerRect.height * .22);
      let lo = 0, hi = entries.length - 1, next = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const rect = entries[mid].node.getBoundingClientRect?.();
        if (!rect || rect.top <= marker) {
          next = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      setActive(next);
    }

    function scheduleUpdate() {
      if (frame !== undefined) return;
      if (typeof global.requestAnimationFrame === 'function') {
        frame = global.requestAnimationFrame(() => update());
      } else update();
    }

    function jumpTo(index) {
      const entry = entries[index];
      if (!entry) return;
      const scrollerRect = scroller.getBoundingClientRect?.();
      const targetRect = entry.node.getBoundingClientRect?.();
      let top = entry.node.offsetTop || 0;
      if (scrollerRect && targetRect) {
        top = Math.max(0, scroller.scrollTop + targetRect.top - scrollerRect.top - Math.min(72, scroller.clientHeight * .18));
      }
      setActive(index);
      const behavior = reduceMotion() ? 'auto' : 'smooth';
      if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top, behavior });
      else scroller.scrollTop = top;
    }

    function refresh() {
      observer?.takeRecords?.();
      const nodes = userTurns();
      const texts = nodes.map(node => preview(node.querySelector?.('.message-body')?.textContent));
      if (nodes.length < minTurns) {
        rail.hidden = true;
        list.replaceChildren();
        entries = [];
        active = -1;
        hidePreview();
        return;
      }
      rail.hidden = false;
      const changed = entries.length !== nodes.length ||
        entries.some((entry, index) => entry.node !== nodes[index] || entry.text !== texts[index]);
      if (changed) {
        const fragment = document.createDocumentFragment();
        list.replaceChildren();
        entries = nodes.map((node, index) => {
          const item = document.createElement('li');
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'turn-rail-button';
          button.setAttribute('aria-label', `Jump to turn ${index + 1} of ${nodes.length}: ${texts[index]}`);
          const show = () => showPreview(index);
          button.addEventListener('click', () => jumpTo(index));
          button.addEventListener('pointerenter', show);
          button.addEventListener('pointerleave', hidePreview);
          button.addEventListener('focus', show);
          button.addEventListener('blur', hidePreview);
          item.append(button);
          fragment.append(item);
          return { node, text: texts[index], button };
        });
        active = -1;
        list.append(fragment);
      }
      update();
    }

    const isUserTurn = node => Boolean(node?.matches?.('li[data-role="user"]'));
    const onScroll = () => scheduleUpdate();
    const onMutation = records => {
      if (!Array.isArray(records)) { refresh(); return; }
      for (const record of records) {
        for (const node of record.addedNodes || []) {
          if (isUserTurn(node)) { refresh(); return; }
        }
        for (const node of record.removedNodes || []) {
          if (isUserTurn(node)) { refresh(); return; }
        }
      }
      scheduleUpdate();
    };
    const onResize = () => scheduleUpdate();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    let observer;
    if (typeof global.MutationObserver === 'function') {
      observer = new global.MutationObserver(onMutation);
      observer.observe(scroller, { childList: true });
    }
    let resizeObserver;
    if (typeof global.ResizeObserver === 'function') {
      resizeObserver = new global.ResizeObserver(onResize);
      resizeObserver.observe(scroller);
    }
    refresh();

    return {
      refresh,
      update,
      jumpTo,
      dispose() {
        scroller.removeEventListener('scroll', onScroll);
        observer?.disconnect();
        resizeObserver?.disconnect();
        hidePreview();
      },
    };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createTurnRail, MAX_PREVIEW };
  }
  if (global && typeof global === 'object') {
    global.createTurnRail = createTurnRail;
  }
})(typeof window !== 'undefined' ? window : globalThis);
