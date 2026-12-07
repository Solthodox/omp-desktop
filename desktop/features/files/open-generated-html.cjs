const path = require('node:path');
const { fileURLToPath } = require('node:url');

function relativeHtmlPath(root, target) {
  if (typeof target !== 'string') return null;
  let url;
  try { url = new URL(target); } catch { return null; }
  if (url.protocol !== 'file:' || url.host || url.search || url.username || url.password) return null;
  let file;
  try { file = fileURLToPath(url); } catch { return null; }
  const relative = path.relative(root, file);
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
