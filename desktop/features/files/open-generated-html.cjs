const path = require('node:path');
const { fileURLToPath } = require('node:url');

function relativeHtmlPath(root, target) {
  if (typeof target !== 'string' || !target || target.length > 4096 ||
      /[\u0000-\u001f\u007f\\]/u.test(target)) return null;
  let relative;
  if (/^file:/iu.test(target)) {
    let url;
    try { url = new URL(target); } catch { return null; }
    if (url.protocol !== 'file:' || url.host || url.search || url.username || url.password) return null;
    let file;
    try { file = fileURLToPath(url); } catch { return null; }
    relative = path.relative(root, file);
  } else {
    if (/^[a-z][a-z\d+.-]*:/iu.test(target) || target.startsWith('/') || target.includes('?')) return null;
    const hash = target.indexOf('#');
    const pathname = hash < 0 ? target : target.slice(0, hash);
    if (hash >= 0 && target.indexOf('#', hash + 1) >= 0) return null;
    const parts = pathname.split('/');
    while (parts[0] === '.') parts.shift();
    if (!parts.length || parts.some(part => !part)) return null;
    const decoded = [];
    try {
      for (const part of parts) {
        const value = decodeURIComponent(part);
        if (!value || value === '.' || value === '..' || value.includes('/') || value.includes('\\') || value.includes('\0')) return null;
        decoded.push(value);
      }
    } catch { return null; }
    relative = decoded.join(path.sep);
  }
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative) ||
      !['.html', '.htm'].includes(path.extname(relative).toLowerCase())) return null;
  return relative.split(path.sep).join('/');
}

async function openGeneratedHtmlFromSelection({ selection, target, inspect, isCurrent, open }) {
  if (!selection || typeof target !== 'string') return { status: 'error', message: 'This generated page is unavailable.' };
  const scope = await inspect(selection);
  if (!isCurrent() || scope?.status !== 'ready') {
    return { status: 'error', message: 'The selected project changed. Select the page again.' };
  }
  return open(scope.root, target);
}

module.exports = { relativeHtmlPath, openGeneratedHtmlFromSelection };
