'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { toSurfaceBounds } = require('./browser-host.cjs');

const content = { x: 0, y: 0, width: 1000, height: 702 };
const bounds = { x: 440, y: 90, width: 400, height: 600 };

test('workspace browser converts CSS bounds to DIP at every renderer zoom factor', () => {
  assert.deepEqual(toSurfaceBounds({ getZoomFactor: () => 1 }, bounds, content), bounds);
  assert.deepEqual(toSurfaceBounds({ getZoomFactor: () => 0.75 }, bounds, content),
    { x: 330, y: 67, width: 300, height: 451 });
  assert.deepEqual(toSurfaceBounds({ getZoomFactor: () => 1.25 }, { x: 100, y: 40, width: 600, height: 500 }, content),
    { x: 125, y: 50, width: 750, height: 625 });
  assert.deepEqual(toSurfaceBounds({ getZoomFactor: () => 0.75 }, { ...bounds, focus: true }, content),
    { x: 330, y: 67, width: 300, height: 451, focus: true });
});

test('workspace browser rejects malformed or out-of-surface bounds and clamps rounding', () => {
  const zoom = value => ({ getZoomFactor: () => value });
  assert.equal(toSurfaceBounds(zoom(1), { ...bounds, x: -1 }, content), null);
  assert.equal(toSurfaceBounds(zoom(1), { ...bounds, width: 0 }, content), null);
  assert.equal(toSurfaceBounds(zoom(1), { ...bounds, width: 1.5 }, content), null);
  assert.equal(toSurfaceBounds(zoom(1), { ...bounds, extra: true }, content), null);
  assert.equal(toSurfaceBounds(zoom(1), { ...bounds, focus: 'yes' }, content), null);
  assert.deepEqual(toSurfaceBounds(zoom(1), { ...bounds, x: 700 }, content),
    { x: 700, y: 90, width: 300, height: 600 });
  assert.equal(toSurfaceBounds(zoom(1), { ...bounds, x: 1000 }, content), null);
  assert.equal(toSurfaceBounds(zoom(0), bounds, content), null);
  assert.equal(toSurfaceBounds(zoom(NaN), bounds, content), null);
  assert.deepEqual(toSurfaceBounds(zoom(1), { x: 999, y: 701, width: 1, height: 1 }, content),
    { x: 999, y: 701, width: 1, height: 1 });
  assert.deepEqual(toSurfaceBounds(zoom(0.75), { x: 0, y: 0, width: 1333, height: 936 }, content),
    { x: 0, y: 0, width: 1000, height: 702 });
});
