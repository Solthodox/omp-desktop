const chatFavicons = new Map();
const requestedFavicons = new Set();
const faviconObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const link = entry.target;
    faviconObserver.unobserve(link);
    const host = link.dataset.siteHost;
    const href = link.dataset.externalUrl;
    if (!host || !href || chatFavicons.has(host) || requestedFavicons.has(host)) continue;
    if (typeof window.ompDesktop?.fetchFavicon !== 'function') continue;
    requestedFavicons.add(host);
    void window.ompDesktop.fetchFavicon(href).then(result => {
      if (result?.status === 'ready' && result.icon) window.rememberChatFavicon(host, result.icon);
    }).catch(() => {});
  }
}, { rootMargin: '120px' }) : null;
function safeChatUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048 || /\p{C}/u.test(value)) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password &&
      url.href.length <= 2048 ? url : null;
  } catch { return null; }
}
window.createProjectHtmlLink = function createProjectHtmlLink(value, label) {
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f\u007f\\]/u.test(value)) return null;
  let target = value;
  if (value.startsWith('/') && !value.startsWith('//')) target = `file://${value}`;
  if (/^file:/iu.test(target)) {
    let url;
    try { url = new URL(target); } catch { return null; }
    if (url.protocol !== 'file:' || url.host || url.username || url.password || url.search ||
        !/\.html?$/iu.test(url.pathname)) return null;
    target = url.href;
  } else {
    const path = value.split('#', 1)[0];
    if (!path || value.includes('?') || /^[a-z][a-z\d+.-]*:/iu.test(value) ||
        value.startsWith('/') || !/\.html?$/iu.test(path)) return null;
  }
  const link = document.createElement('a');
  link.className = 'project-html-link chat-link';
  link.href = '#';
  link.dataset.projectHtmlUrl = target;
  const badge = document.createElement('span');
  badge.className = 'site-favicon';
  setBadgeGlobe(badge);
  const caption = document.createElement('span');
  caption.className = 'chat-link-label';
  caption.textContent = label;
  link.append(badge, caption);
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
  else {
    setBadgeGlobe(badge);
    const host = link.dataset.siteHost;
    if (host && !requestedFavicons.has(host) && typeof window.ompDesktop?.fetchFavicon === 'function') {
      requestedFavicons.add(host);
      void window.ompDesktop.fetchFavicon(link.dataset.externalUrl).then(result => {
        if (result?.status === 'ready' && result.icon) window.rememberChatFavicon(host, result.icon);
      }).catch(() => {});
    }
  }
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
