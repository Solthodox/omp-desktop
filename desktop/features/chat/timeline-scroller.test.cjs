'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTimelineScroller } = require('./timeline-scroller.js');

function makeFakeScroller({ scrollHeight = 2000, clientHeight = 600, scrollTop = 1400 } = {}) {
  const listeners = new Map();
  const children = [];
  const scroller = {
    scrollHeight,
    clientHeight,
    scrollTop,
    dataset: {},
    get firstChild() { return children[0] || null; },
    get firstElementChild() { return children[0] || null; },
    prepend(node) {
      node.parentElement = scroller;
      node.remove = () => {
        const idx = children.indexOf(node);
        if (idx >= 0) children.splice(idx, 1);
        node.parentElement = null;
      };
      children.unshift(node);
    },
    insertBefore(node, ref) {
      const idx = ref ? children.indexOf(ref) : children.length;
      const items = Array.isArray(node.items) ? node.items : [node];
      children.splice(idx < 0 ? children.length : idx, 0, ...items);
      if (typeof node.addedHeight === 'number') scroller.scrollHeight += node.addedHeight;
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
    emit(type, event = {}) {
      listeners.get(type)?.(event);
    },
  };
  return scroller;
}

test('mount lands at bottom and scroll-up triggers automatic non-destructive prepend preserving scroll position', () => {
  global.document = {
    createElement: () => ({
      className: '', textContent: '', setAttribute() {}, remove() {}, parentElement: null,
    }),
  };
  const scroller = makeFakeScroller({ scrollHeight: 2000, clientHeight: 600, scrollTop: 0 });
  const jumpButton = { hidden: true, addEventListener() {} };
  let olderChunks = 2;
  let loadCalls = 0;

  const ctrl = createTimelineScroller({
    scroller,
    jumpButton,
    hasOlder: () => olderChunks > 0,
    onLoadOlder: () => {
      loadCalls++;
      olderChunks--;
      ctrl.prependNodes({ items: [{ id: `chunk-${loadCalls}` }], addedHeight: 900 });
      return true;
    },
  });

  ctrl.mount({ stickToBottom: true });
  assert.equal(scroller.scrollTop, 2000);
  assert.equal(ctrl.isFollowingTail(), true);
  assert.equal(jumpButton.hidden, true);

  // User scrolls up near the top (scrollTop = 200 < TOP_THRESHOLD 640)
  scroller.scrollTop = 200;
  scroller.emit('scroll');

  assert.equal(ctrl.isFollowingTail(), false);
  assert.equal(loadCalls, 1);
  // scrollTop preserved: 200 + 900 = 1100
  assert.equal(scroller.scrollTop, 1100);
  assert.equal(jumpButton.hidden, false);

  // Scrolling back to bottom re-engages followTail
  scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
  scroller.emit('scroll');
  assert.equal(ctrl.isFollowingTail(), true);
  assert.equal(jumpButton.hidden, true);

  ctrl.dispose();
  delete global.document;
});

test('programmatic scroll events after streaming growth keep following, while wheel-up disengages until the user returns to the tail', () => {
  global.document = {
    createElement: () => ({
      className: '', textContent: '', setAttribute() {}, remove() {}, parentElement: null,
    }),
  };
  const listeners = new Map();
  let top = 0;
  const scroller = {
    scrollHeight: 2000,
    clientHeight: 600,
    dataset: {},
    get scrollTop() { return top; },
    set scrollTop(value) {
      top = Math.max(0, Math.min(Number(value) || 0, this.scrollHeight - this.clientHeight));
    },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    emit(type, event = {}) { listeners.get(type)?.(event); },
  };
  const jumpButton = { hidden: true, addEventListener() {} };
  const ctrl = createTimelineScroller({ scroller, jumpButton });

  ctrl.mount({ stickToBottom: true });
  assert.equal(scroller.scrollTop, 1400);
  // A streaming delta grows content before the browser dispatches the scroll
  // event caused by our own scrollTop update. It must not look like the user
  // scrolled up and permanently disengage auto-follow.
  scroller.scrollHeight = 2600;
  scroller.emit('scroll');
  assert.equal(ctrl.isFollowingTail(), true);
  assert.equal(scroller.scrollTop, 2000);
  assert.equal(jumpButton.hidden, true);

  scroller.emit('wheel', { deltaY: -120 });
  assert.equal(ctrl.isFollowingTail(), false, 'wheel-up disengages immediately');
  scroller.scrollTop = 1000;
  scroller.emit('scroll');
  assert.equal(ctrl.isFollowingTail(), false);
  assert.equal(jumpButton.hidden, false);
  scroller.scrollHeight = 3200;
  scroller.emit('scroll');
  assert.equal(scroller.scrollTop, 1000, 'streaming does not pull a scrolled-up reader down');
  assert.equal(ctrl.isFollowingTail(), false);

  scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
  scroller.emit('scroll');
  assert.equal(ctrl.isFollowingTail(), true);
  assert.equal(jumpButton.hidden, true);

  ctrl.dispose();
  delete global.document;
});

test('viewport underfill automatically prepends older chunks so scrollbar becomes active', () => {
  global.document = {
    createElement: () => ({
      className: '', textContent: '', setAttribute() {}, remove() {}, parentElement: null,
    }),
  };
  const scroller = makeFakeScroller({ scrollHeight: 350, clientHeight: 600, scrollTop: 0 });
  let olderChunks = 2;
  let loadCalls = 0;

  const ctrl = createTimelineScroller({
    scroller,
    hasOlder: () => olderChunks > 0,
    onLoadOlder: () => {
      loadCalls++;
      olderChunks--;
      ctrl.prependNodes({ items: [{ id: `fill-${loadCalls}` }], addedHeight: 450 });
      return true;
    },
  });

  ctrl.mount({ stickToBottom: true });
  assert.equal(loadCalls, 2);
  assert.equal(scroller.scrollHeight, 1250);
  assert.equal(scroller.scrollTop, 1250);
  assert.equal(ctrl.isFollowingTail(), true);

  ctrl.dispose();
  delete global.document;
});
