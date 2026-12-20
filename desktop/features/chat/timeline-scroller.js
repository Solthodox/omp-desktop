(function installTimelineScroller(global) {
  'use strict';

  const END_EPSILON = 24;
  const TOP_THRESHOLD = 640;

  function createTimelineScroller({
    scroller,
    jumpButton,
    hasOlder = () => false,
    onLoadOlder = () => false,
    onJumpFocus = () => {},
  }) {
    let followTail = true;
    let prepending = false;
    let programmatic = false;
    let expectedScrollTop = null;
    let loadScheduled = false;
    let fillScheduled = false;
    let sentinel = null;

    function atEnd() {
      if (!scroller) return true;
      return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= END_EPSILON;
    }

    function updateJump() {
      if (!jumpButton) return;
      jumpButton.hidden = !scroller || scroller.scrollHeight <= scroller.clientHeight + END_EPSILON || atEnd();
    }

    function scrollToBottom() {
      if (!scroller || prepending) return;
      programmatic = true;
      scroller.scrollTop = scroller.scrollHeight;
      expectedScrollTop = scroller.scrollTop;
      programmatic = false;
      updateJump();
    }

    function follow() {
      if (prepending) return;
      if (followTail) scrollToBottom();
      else updateJump();
    }

    function syncSentinel() {
      if (!scroller) return;
      const more = Boolean(hasOlder());
      if (!more) {
        if (sentinel) { sentinel.remove(); sentinel = null; }
        return;
      }
      if (!sentinel) {
        sentinel = document.createElement('li');
        sentinel.className = 'older-history-sentinel';
        sentinel.setAttribute('aria-live', 'polite');
        sentinel.textContent = 'Loading earlier messages…';
      }
      if (sentinel.parentElement !== scroller || scroller.firstElementChild !== sentinel) {
        scroller.prepend(sentinel);
      }
    }

    function pumpOlder() {
      if (loadScheduled || prepending || !hasOlder()) return;
      loadScheduled = true;
      const run = () => {
        loadScheduled = false;
        if (prepending || !hasOlder()) return;
        if (scroller.scrollTop < TOP_THRESHOLD || scroller.scrollHeight <= scroller.clientHeight + 300) {
          const loaded = onLoadOlder();
          if (loaded && hasOlder() && scroller.scrollTop < TOP_THRESHOLD) {
            pumpOlder();
          }
        }
      };
      if (typeof global.requestAnimationFrame === 'function') global.requestAnimationFrame(run);
      else run();
    }

    function ensureScrollable() {
      if (fillScheduled || !scroller || !hasOlder()) return;
      fillScheduled = true;
      const step = () => {
        fillScheduled = false;
        if (!scroller || prepending || !hasOlder()) return;
        if (scroller.clientHeight > 0 && scroller.scrollHeight <= scroller.clientHeight + 300) {
          const loaded = onLoadOlder();
          if (followTail) scrollToBottom();
          if (loaded && hasOlder() && scroller.scrollHeight <= scroller.clientHeight + 300) {
            ensureScrollable();
          }
        }
      };
      if (typeof global.requestAnimationFrame === 'function') global.requestAnimationFrame(step);
      else step();
    }

    function prependNodes(fragment) {
      if (!scroller || !fragment) return;
      prepending = true;
      const wasFollowing = followTail;
      const prevHeight = scroller.scrollHeight;
      const prevTop = scroller.scrollTop;
      if (scroller.dataset) scroller.dataset.prepending = 'true';
      try {
        const anchor = sentinel && sentinel.parentElement === scroller ? sentinel.nextSibling : scroller.firstChild;
        scroller.insertBefore(fragment, anchor);
        syncSentinel();
        const delta = scroller.scrollHeight - prevHeight;
        programmatic = true;
        if (wasFollowing) {
          scroller.scrollTop = scroller.scrollHeight;
        } else if (delta > 0) {
          scroller.scrollTop = prevTop + delta;
        }
        expectedScrollTop = scroller.scrollTop;
        programmatic = false;
      } finally {
        if (scroller.dataset) delete scroller.dataset.prepending;
        prepending = false;
        updateJump();
      }
    }

    function mount({ stickToBottom = true, target = null } = {}) {
      syncSentinel();
      expectedScrollTop = null;
      followTail = Boolean(stickToBottom && !target);
      if (target && typeof target.scrollIntoView === 'function') {
        programmatic = true;
        target.scrollIntoView({ block: 'center' });
        programmatic = false;
        updateJump();
        return;
      }
      if (followTail) {
        scrollToBottom();
        if (typeof global.requestAnimationFrame === 'function') {
          global.requestAnimationFrame(() => {
            if (followTail) scrollToBottom();
            ensureScrollable();
          });
        } else {
          ensureScrollable();
        }
      } else {
        updateJump();
      }
    }

    function onScroll() {
      if (prepending || programmatic) return;
      if (expectedScrollTop !== null && Math.abs(scroller.scrollTop - expectedScrollTop) <= 1) {
        if (followTail && !atEnd()) scrollToBottom();
        else {
          expectedScrollTop = null;
          updateJump();
        }
        return;
      }
      expectedScrollTop = null;
      followTail = atEnd();
      updateJump();
      if (hasOlder() && scroller.scrollTop < TOP_THRESHOLD) {
        pumpOlder();
      }
    }

    function onWheel(event) {
      if (event.deltaY < 0 && followTail) {
        followTail = false;
        updateJump();
      }
    }

    function onKeydown(event) {
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) && followTail) {
        followTail = false;
        updateJump();
      }
    }

    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('wheel', onWheel, { passive: true });
    scroller.addEventListener('keydown', onKeydown, { passive: true });

    let resizeObserver = null;
    let mutationObserver = null;
    if (typeof global.ResizeObserver === 'function') {
      resizeObserver = new global.ResizeObserver(() => {
        if (!prepending) follow();
      });
      resizeObserver.observe(scroller);
    }
    if (typeof global.MutationObserver === 'function') {
      mutationObserver = new global.MutationObserver(() => {
        if (!prepending) follow();
      });
      mutationObserver.observe(scroller, { childList: true, subtree: true, characterData: true });
    }

    jumpButton?.addEventListener('click', () => {
      followTail = true;
      scrollToBottom();
      onJumpFocus();
    });

    return {
      atEnd,
      follow,
      scrollToBottom,
      mount,
      syncSentinel,
      prependNodes,
      ensureScrollable,
      setFollowTail(value) { followTail = Boolean(value); updateJump(); },
      isFollowingTail() { return followTail; },
      isPrepending() { return prepending; },
      dispose() {
        scroller.removeEventListener('scroll', onScroll);
        scroller.removeEventListener('wheel', onWheel);
        scroller.removeEventListener('keydown', onKeydown);
        resizeObserver?.disconnect();
        mutationObserver?.disconnect();
      },
    };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createTimelineScroller, END_EPSILON, TOP_THRESHOLD };
  }
  if (global && typeof global === 'object') {
    global.createTimelineScroller = createTimelineScroller;
  }
})(typeof window !== 'undefined' ? window : globalThis);
