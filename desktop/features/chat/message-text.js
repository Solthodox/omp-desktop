// Format only final assistant text. HTML and remote images remain inert; safe HTTP(S) links open through named host IPC.
window.renderMessageText = function renderMessageText(body, text) {
  if (text.length > 65536 || !/(?:\n|`|\*\*|https?:\/\/|\[[^\]]+\]\(|^ {0,3}#{1,6}(?:\s|$)|^ {0,3}(?:[-*]|\d{1,6}\.)\s)/mu.test(text)) { body.textContent = text; return; }
  const lines = text.split('\n');
  if (lines.length > 512) { body.textContent = text; return; }
  const fragment = document.createDocumentFragment();
  function block(tag) {
    const el = document.createElement(tag);
    fragment.append(el);
    return el;
  }
  function inline(el, value) {
    // Literal HTML is inert, including URLs in its attributes or body.
    if (/<\/?[A-Za-z][^>]*>/u.test(value)) { el.append(value); return; }
    let offset = 0;
    for (const match of value.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*|!?\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s<>"'`]+)|!?\[([^\]\n]+)\]\((file:\/\/\/[^)\s]+\.html?(?:#[^)\s]*)?)\)/giu)) {
      el.append(value.slice(offset, match.index));
      if (match[1] !== undefined) {
        const code = document.createElement('code');
        code.textContent = match[1];
        el.append(code);
      } else if (match[2] !== undefined) {
        const strong = document.createElement('strong');
        inline(strong, match[2]);
        el.append(strong);
      } else if (match[3] !== undefined) {
        el.append(window.createSafeChatLink(match[4], match[3]) ?? match[0]);
      } else if (match[6] !== undefined) {
        el.append(window.createProjectHtmlLink(match[7], match[6]) ?? match[0]);
      } else {
        const raw = match[5];
        const url = raw.replace(/[.,;:!?]+$/u, '').replace(/\)+$/u, tail =>
          (raw.match(/\(/gu)?.length ?? 0) < (raw.match(/\)/gu)?.length ?? 0) ? '' : tail);
        el.append(window.createSafeChatLink(url, url) ?? url, raw.slice(url.length));
      }
      offset = match.index + match[0].length;
    }
    el.append(value.slice(offset));
  }
  let paragraph, list;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/.exec(line);
    if (heading) {
      const content = heading[2].replace(/[ \t]+#+[ \t]*$/u, '').trim();
      paragraph = list = null;
      inline(block(`h${heading[1].length}`), content);
      continue;
    }
    if (!line.trim()) { paragraph = list = null; continue; }
    if (/^```[\w.+#-]*\s*$/.test(line)) {
      const start = ++i;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) i++;
      const code = document.createElement('code');
      code.textContent = lines.slice(start, i).join('\n') + (i < lines.length && i > start ? '\n' : '');
      const wrapper = block('div');
      wrapper.className = 'fenced-code';
      const pre = document.createElement('pre');
      pre.append(code);
      wrapper.append(pre);
      if (code.textContent) wrapper.append(window.createChatCopyButton(code.textContent, 'code'));
      paragraph = list = null;
      continue;
    }
    const bullet = /^([-*]|\d{1,6}\.)\s+(.+)$/.exec(line);
    if (bullet) {
      const tag = bullet[1].endsWith('.') ? 'ol' : 'ul';
      if (list?.localName !== tag) {
        list = block(tag);
        if (tag === 'ol') list.start = Number.parseInt(bullet[1], 10);
      }
      const item = document.createElement('li'); inline(item, bullet[2]); list.append(item);
      paragraph = null;
      continue;
    }
    list = null;
    if (line.startsWith('> ')) { inline(block('blockquote'), line.slice(2)); paragraph = null; continue; }
    if (!paragraph) paragraph = block('p'); else paragraph.append('\n');
    inline(paragraph, line);
  }
  body.replaceChildren(fragment);
};

// A path offer is display-only until the host verifies the current chat/file.
// Keep original source and exact offsets so Copy reply never copies a redacted
// or reformatted transcript.
window.projectImageReferences = function projectImageReferences(text) {
  const paths = [], ranges = [], offered = new Set();
  if (typeof text !== 'string' || text.length > 65536) return { paths, ranges };
  let fenced = false, offset = 0;
  function include(destination, start, end) {
    const relative = destination.startsWith('./') ? destination.slice(2) : destination;
    if (!relative || relative.length > 2048 || !/\.(?:png|jpe?g|webp)$/iu.test(relative) ||
        /[\\?#\x00-\x1f\x7f-\x9f]/u.test(relative) || relative.startsWith('/') ||
        /^[a-z][a-z\d+.-]*:/iu.test(relative) ||
        relative.split('/').some(part => !part || part.startsWith('.'))) return;
    if (!offered.has(relative)) {
      if (paths.length === 4) return;
      offered.add(relative);
      paths.push(relative);
    }
    ranges.push({ start, end });
  }
  for (const line of text.split('\n')) {
    const base = offset;
    offset += line.length + 1;
    if (/^\s*```/u.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const code = [...line.matchAll(/`[^`\n]*`/gu)];
    const html = [...line.matchAll(/<\/?[A-Za-z][^>]*>/gu)];
    for (const match of line.matchAll(/!?\[[^\]\n]*\]\((<[^>\n]+>|[^)\s]+)\)/gu)) {
      const start = match.index, end = start + match[0].length;
      if (code.some(span => span.index <= start && span.index + span[0].length >= end) ||
          html.some(tag => tag.index < start || tag.index >= end)) continue;
      const value = match[1];
      include(value.startsWith('<') ? value.slice(1, -1) : value, base + start, base + end);
    }
    const standalone = /^\s*(?:`([^`\n]+)`|([^\s`]+))\s*$/u.exec(line);
    if (standalone) {
      const token = line.trim();
      include(standalone[1] || standalone[2], base + line.indexOf(token), base + line.indexOf(token) + token.length);
    }
  }
  return { paths, ranges };
};
window.projectImageOffers = text => window.projectImageReferences(text).paths;

const chatFavicons = new Map();
function safeChatUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048 || /\p{C}/u.test(value)) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password &&
      url.href.length <= 2048 ? url : null;
  } catch { return null; }
}
window.createProjectHtmlLink = function createProjectHtmlLink(value, label) {
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u0020\u007f]/u.test(value)) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'file:' || url.host || url.username || url.password || url.search ||
      !/\.html?$/iu.test(url.pathname)) return null;
  const link = document.createElement('a');
  link.className = 'project-html-link';
  link.href = '#';
  link.dataset.projectHtmlUrl = url.href;
  link.textContent = label;
  return link;
};
function setBadgeGlobe(badge) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const circle = document.createElementNS(svg.namespaceURI, 'circle');
  circle.setAttribute('cx', '12');
  circle.setAttribute('cy', '12');
  circle.setAttribute('r', '9');
  const vertical = document.createElementNS(svg.namespaceURI, 'path');
  vertical.setAttribute('d', 'M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18');
  svg.append(circle, vertical);
  badge.replaceChildren(svg);
}
function setBadgeIcon(badge, host, icon) {
  const image = document.createElement('img');
  image.src = `data:${icon.mimeType};base64,${icon.data}`;
  image.alt = '';
  image.addEventListener('error', () => {
    setBadgeGlobe(badge);
    chatFavicons.delete(host);
  }, { once: true });
  badge.replaceChildren(image);
}
window.createSafeChatLink = function createSafeChatLink(value, label) {
  const url = safeChatUrl(value);
  if (!url) return null;
  const link = document.createElement('a');
  link.className = 'chat-link';
  link.href = url.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.dataset.externalUrl = url.href;
  link.dataset.siteHost = url.hostname.toLowerCase();
  const badge = document.createElement('span');
  badge.className = 'site-favicon';
  badge.dataset.siteHost = link.dataset.siteHost;
  badge.setAttribute('aria-hidden', 'true');
  const icon = chatFavicons.get(link.dataset.siteHost);
  if (icon) setBadgeIcon(badge, link.dataset.siteHost, icon);
  else setBadgeGlobe(badge);
  const title = document.createElement('span');
  title.className = 'chat-link-label';
  title.textContent = label;
  link.append(badge, title);
  return link;
};
window.rememberChatFavicon = function rememberChatFavicon(host, icon) {
  if (typeof host !== 'string' || !icon || !['image/png', 'image/x-icon', 'image/jpeg', 'image/webp'].includes(icon.mimeType) ||
      typeof icon.data !== 'string' || icon.data.length > Math.ceil(64 * 1024 / 3) * 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(icon.data)) return;
  if (chatFavicons.size === 64) chatFavicons.delete(chatFavicons.keys().next().value);
  chatFavicons.set(host, icon);
  for (const badge of document.querySelectorAll('.site-favicon')) {
    if (badge.dataset.siteHost === host) setBadgeIcon(badge, host, icon);
  }
};
window.appendChatLinkedText = function appendChatLinkedText(parent, value) {
  if (typeof value !== 'string' || value.includes('[Preview truncated]')) { parent.textContent = value ?? ''; return; }
  let offset = 0;
  for (const match of value.matchAll(/https?:\/\/[^\s<>"'`]+/giu)) {
    parent.append(value.slice(offset, match.index));
    const raw = match[0], url = raw.replace(/[.,;:!?]+$/u, '');
    parent.append(window.createSafeChatLink(url, url) ?? url, raw.slice(url.length));
    offset = match.index + raw.length;
  }
  parent.append(value.slice(offset));
};
