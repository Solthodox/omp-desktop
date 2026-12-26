'use strict';

// Renderer DOM rectangles use CSS pixels, while WebContentsView bounds are DIP.
// Renderer page zoom (for example Ctrl+/-) makes those units differ, so convert
// layout bounds in the main process before applying them to the native view.
function toSurfaceBounds(document, bounds, contentBounds) {
  if (!bounds || typeof bounds !== 'object' ||
      Object.keys(bounds).some(key => !['x', 'y', 'width', 'height', 'focus'].includes(key)) ||
      (bounds.focus !== undefined && typeof bounds.focus !== 'boolean') ||
      !['x', 'y', 'width', 'height'].every(key => Number.isInteger(bounds[key])) ||
      bounds.x < 0 || bounds.y < 0 || bounds.width <= 0 || bounds.height <= 0) return null;
  const zoom = typeof document.getZoomFactor === 'function' ? document.getZoomFactor() : 1;
  if (!Number.isFinite(zoom) || zoom <= 0) return null;
  const x = Math.max(0, Math.floor(bounds.x * zoom));
  const y = Math.max(0, Math.floor(bounds.y * zoom));
  const right = Math.min(contentBounds.width, Math.ceil((bounds.x + bounds.width) * zoom));
  const bottom = Math.min(contentBounds.height, Math.ceil((bounds.y + bounds.height) * zoom));
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y, ...(bounds.focus === true ? { focus: true } : {}) };
}

module.exports = { toSurfaceBounds };
