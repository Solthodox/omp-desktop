'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTurnRail } = require('./turn-rail.js');

function makeElement(tag) {
  const listeners = new Map();
  const attributes = new Map();
  const node = {
    tagName: tag.toUpperCase(),
    children: [],
    dataset: {},
    style: {},
    hidden: false,
    textContent: '',
    className: '',
    type: '',
    offsetTop: 0,
    offsetHeight: 0,
    rect: null,
    append(...items) {
      for (const item of items) {
        if (item?.isFragment) node.children.push(...item.children);
        else if (item) node.children.push(item);
      }
    },
    replaceChildren(...items) { node.children = []; node.append(...items); },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.get(name) ?? null; },
    removeAttribute(name) { attributes.delete(name); },
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type) { listeners.delete(type); },
    dispatch(type, event = {}) { listeners.get(type)?.(event); },
    querySelector(selector) { return selector === '.message-body' ? node.body || null : null; },
    matches(selector) { return selector === 'li[data-role="user"]' && node.dataset.role === 'user'; },
    getBoundingClientRect() { return node.rect || { top: 0, height: 0, bottom: 0, left: 0, right: 0 }; },
  };
  return node;
}

function setup() {
  const previousDocument = global.document;
  const previousRaf = global.requestAnimationFrame;
  delete global.requestAnimationFrame;
  global.document = {
    createElement: makeElement,
    createDocumentFragment() {
      const fragment = { isFragment: true, children: [] };
      fragment.append = (...items) => {
        for (const item of items) fragment.children.push(item);
      };
      return fragment;
    },
  };
  const listeners = new Map();
  const scroller = {
    children: [],
    scrollTop: 0,
    scrollHeight: 2000,
    clientHeight: 600,
    scrollCalls: [],
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type) { listeners.delete(type); },
    emit(type, event = {}) { listeners.get(type)?.(event); },
    getBoundingClientRect() { return { top: 0, height: 600, bottom: 600, left: 0, right: 0 }; },
    scrollTo(options) { this.scrollCalls.push(options); },
  };
  const rail = makeElement('nav');
  rail.hidden = true;
  rail.rect = { top: 100, height: 200, bottom: 300, left: 0, right: 20 };
  const list = makeElement('ol');
  const preview = makeElement('div');
  preview.hidden = true;
  const previewIndex = makeElement('span');
  const previewText = makeElement('span');
  const cleanup = () => {
    if (previousDocument === undefined) delete global.document;
    else global.document = previousDocument;
    if (previousRaf !== undefined) global.requestAnimationFrame = previousRaf;
  };
  return { scroller, rail, list, preview, previewIndex, previewText, cleanup };
}

function turn(top, text) {
  const node = makeElement('li');
  node.dataset.role = 'user';
  node.body = { textContent: text };
  node.rect = { top, height: 120, bottom: top + 120, left: 0, right: 700 };
  return node;
}

test('turn rail appears only for longer conversations and tracks the visible user turn', () => {
  const f = setup();
  try {
    const first = turn(100, 'First question about the data model');
    const second = turn(300, 'Second question with more detail');
    const third = turn(520, 'Third question');
    f.scroller.children = [first, second];
    const rail = createTurnRail({
      scroller: f.scroller, rail: f.rail, list: f.list,
      preview: f.preview, previewIndex: f.previewIndex, previewText: f.previewText,
    });

    assert.equal(f.rail.hidden, true, 'short chats keep the rail out of the way');
    assert.equal(f.list.children.length, 0);

    f.scroller.children = [first, second, third];
    rail.refresh();
    assert.equal(f.rail.hidden, false);
    const buttons = f.list.children.map(item => item.children[0]);
    assert.equal(buttons.length, 3);
    assert.match(buttons[1].getAttribute('aria-label'), /^Jump to turn 2 of 3: Second question/);
    assert.equal(buttons[0].getAttribute('aria-current'), 'location');

    f.scroller.scrollTop = 1400; // at the tail
    f.scroller.emit('scroll');
    assert.equal(buttons[2].getAttribute('aria-current'), 'location');
    assert.equal(buttons[0].getAttribute('aria-current'), null);

    first.rect.top = -60;
    second.rect.top = 100;
    third.rect.top = 300;
    f.scroller.scrollTop = 720;
    f.scroller.emit('scroll');
    assert.equal(buttons[1].getAttribute('aria-current'), 'location');
    assert.equal(buttons[2].getAttribute('aria-current'), null, 'a turn below the marker does not steal focus');

    rail.dispose();
  } finally {
    f.cleanup();
  }
});

test('turn rail previews prompts, jumps to the chosen turn, and hides when the conversation is cleared', () => {
  const f = setup();
  try {
    const first = turn(100, '  First   question\nwith spacing  ');
    const second = turn(300, 'Second question');
    const third = turn(520, 'A very long third question that must become a bounded preview '.repeat(6));
    f.scroller.children = [first, second, third];
    let smooth = false;
    const rail = createTurnRail({
      scroller: f.scroller, rail: f.rail, list: f.list,
      preview: f.preview, previewIndex: f.previewIndex, previewText: f.previewText,
      reduceMotion: () => !smooth,
    });
    rail.refresh();
    const buttons = f.list.children.map(item => item.children[0]);
    buttons[1].rect = { top: 155, height: 10, bottom: 165, left: 0, right: 20 };

    buttons[1].dispatch('pointerenter');
    assert.equal(f.preview.hidden, false);
    assert.equal(f.previewIndex.textContent, 'Turn 2 of 3');
    assert.equal(f.previewText.textContent, 'Second question');
    assert.equal(f.preview.style.top, '60px');

    buttons[2].dispatch('focus');
    assert.equal(f.previewIndex.textContent, 'Turn 3 of 3');
    assert.ok(f.previewText.textContent.endsWith('…'));
    assert.ok(f.previewText.textContent.length <= 150);
    buttons[2].dispatch('blur');
    assert.equal(f.preview.hidden, true);

    buttons[1].dispatch('click');
    assert.deepEqual(f.scroller.scrollCalls.at(-1), { top: 228, behavior: 'auto' });
    assert.equal(buttons[1].getAttribute('aria-current'), 'location');
    assert.equal(buttons[0].getAttribute('aria-current'), null);

    smooth = true;
    buttons[2].dispatch('click');
    assert.deepEqual(f.scroller.scrollCalls.at(-1), { top: 448, behavior: 'smooth' });

    f.scroller.children = [first];
    rail.refresh();
    assert.equal(f.rail.hidden, true);
    assert.equal(f.list.children.length, 0);
    assert.equal(f.preview.hidden, true);
    rail.dispose();
  } finally {
    f.cleanup();
  }
});

test('turn rail binary-searches 256 variable-height user rows with exact marker equality and <= 9 rect reads', () => {
  const f = setup();
  try {
    let rectReads = 0;
    const rows = [];
    let y = -12000;
    for (let i = 0; i < 256; i++) {
      const node = turn(y, `Turn ${i + 1}`);
      const orig = node.getBoundingClientRect.bind(node);
      node.getBoundingClientRect = () => { rectReads++; return orig(); };
      rows.push(node);
      y += 70 + (i % 5) * 25;
    }
    f.scroller.children = rows;
    f.scroller.scrollHeight = 40000;
    f.scroller.clientHeight = 500;
    f.scroller.scrollTop = 10000;
    const rail = createTurnRail({
      scroller: f.scroller, rail: f.rail, list: f.list,
      preview: f.preview, previewIndex: f.previewIndex, previewText: f.previewText,
    });
    const marker = f.scroller.getBoundingClientRect().top + Math.min(140, f.scroller.getBoundingClientRect().height * .22);
    // Shift rows so row 127 lands exactly on the marker.
    const shift = marker - rows[127].rect.top;
    for (const row of rows) row.rect.top += shift;
    rectReads = 0;
    rail.update();
    const buttons = f.list.children.map(item => item.children[0]);
    assert.equal(buttons[127].getAttribute('aria-current'), 'location');
    assert.ok(rectReads <= 9, `expected <= 9 rect reads, got ${rectReads}`);

    // Verify against linear scan across several offsets.
    for (const targetIndex of [0, 1, 63, 128, 254, 255]) {
      const delta = (marker - 1) - rows[targetIndex].rect.top;
      for (const row of rows) row.rect.top += delta;
      let expected = 0;
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].rect.top <= marker) expected = i;
        else break;
      }
      rectReads = 0;
      rail.update();
      assert.equal(buttons[expected].getAttribute('aria-current'), 'location');
      assert.ok(rectReads <= 9, `expected <= 9 rect reads for target ${targetIndex}, got ${rectReads}`);
    }
    rail.dispose();
  } finally {
    f.cleanup();
  }
});
