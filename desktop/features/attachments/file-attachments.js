(function initFileAttachments(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') Object.assign(root, api);
}(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'avif']);
  const PDF_EXTS = new Set(['pdf']);
  const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'ogv']);
  const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'opus']);
  const CODE_EXTS = new Set([
    'js', 'cjs', 'mjs', 'ts', 'tsx', 'jsx', 'py', 'sol', 'rs', 'go', 'c', 'cc', 'cpp', 'h', 'hpp',
    'java', 'kt', 'swift', 'rb', 'php', 'cs', 'sh', 'bash', 'zsh', 'fish', 'ps1',
    'css', 'scss', 'less', 'html', 'htm', 'vue', 'svelte', 'sql', 'graphql', 'proto', 'lua', 'zig',
  ]);
  const DATA_EXTS = new Set(['json', 'jsonc', 'jsonl', 'yaml', 'yml', 'toml', 'xml', 'csv', 'tsv', 'ini', 'env', 'conf', 'cfg']);
  const DOC_EXTS = new Set(['md', 'mdx', 'txt', 'rtf', 'doc', 'docx', 'odt', 'log', 'rst', 'tex']);
  const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'deb', 'rpm', 'dmg']);
  const SHEET_EXTS = new Set(['xls', 'xlsx', 'ods', 'numbers']);

  function fileExtension(name) {
    if (typeof name !== 'string') return '';
    const base = name.split(/[\\/]/).pop() || '';
    const dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1) return '';
    return base.slice(dot + 1).toLowerCase();
  }

  function classifyAttachmentFile(name, mimeType = '') {
    const ext = fileExtension(name);
    const mime = typeof mimeType === 'string' ? mimeType.toLowerCase() : '';
    const badge = ext ? ext.slice(0, 4).toUpperCase() : 'FILE';

    if (IMAGE_EXTS.has(ext) || (mime.startsWith('image/') && mime !== 'image/svg+xml')) {
      return { category: 'image', badge: ext ? badge : 'IMG', ext };
    }
    if (PDF_EXTS.has(ext) || mime === 'application/pdf') {
      return { category: 'pdf', badge: 'PDF', ext };
    }
    if (VIDEO_EXTS.has(ext) || mime.startsWith('video/')) {
      return { category: 'video', badge: ext ? badge : 'VID', ext };
    }
    if (AUDIO_EXTS.has(ext) || mime.startsWith('audio/')) {
      return { category: 'audio', badge: ext ? badge : 'AUD', ext };
    }
    if (SHEET_EXTS.has(ext)) {
      return { category: 'spreadsheet', badge, ext };
    }
    if (ARCHIVE_EXTS.has(ext)) {
      return { category: 'archive', badge, ext };
    }
    if (DATA_EXTS.has(ext) || mime === 'application/json' || mime === 'text/csv') {
      return { category: 'data', badge: ext ? badge : 'DATA', ext };
    }
    if (CODE_EXTS.has(ext)) {
      return { category: 'code', badge, ext };
    }
    if (DOC_EXTS.has(ext) || mime.startsWith('text/')) {
      return { category: 'doc', badge: ext ? badge : 'TXT', ext };
    }
    return { category: 'file', badge, ext };
  }

  function formatAttachmentBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }

  function displayAttachmentPath(filePath, cwd) {
    if (typeof filePath !== 'string' || !filePath.trim()) return '';
    const clean = filePath.trim();
    if (typeof cwd === 'string' && cwd.trim()) {
      const normalizedCwd = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
      const normalizedPath = clean.replace(/\\/g, '/');
      if (normalizedCwd && normalizedPath.startsWith(`${normalizedCwd}/`)) {
        return normalizedPath.slice(normalizedCwd.length + 1);
      }
    }
    return clean;
  }

  function formatAttachedFilesPrompt(text, files, cwd = '') {
    const body = typeof text === 'string' ? text : '';
    if (!Array.isArray(files) || !files.length) return body;
    const refs = files.map(file => {
      const target = displayAttachmentPath(file?.path, cwd) || String(file?.name || '').trim();
      return target ? `[Attached file: ${target}]` : '';
    }).filter(Boolean);
    if (!refs.length) return body;
    return body.trim() ? `${refs.join('\n')}\n\n${body}` : refs.join('\n');
  }

  const ATTACHED_FILE_TOKEN = /\[Attached file:\s*([^\]]+)\]/g;

  function extractAttachedFilesFromText(text) {
    if (typeof text !== 'string' || !text.includes('[Attached file:')) {
      return { text: typeof text === 'string' ? text : '', files: [] };
    }
    const files = [];
    const seen = new Set();
    const cleaned = text.replace(ATTACHED_FILE_TOKEN, (_match, rawPath) => {
      const filePath = String(rawPath || '').trim();
      if (filePath && !seen.has(filePath)) {
        seen.add(filePath);
        const name = filePath.split(/[\\/]/).pop() || filePath;
        const meta = classifyAttachmentFile(name);
        files.push({ kind: 'file', name, path: filePath, size: null, ...meta });
      }
      return '';
    });
    if (!files.length) return { text, files: [] };
    const normalized = cleaned
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return { text: normalized, files };
  }

  return {
    classifyAttachmentFile,
    formatAttachmentBytes,
    displayAttachmentPath,
    formatAttachedFilesPrompt,
    extractAttachedFilesFromText,
  };
}));
