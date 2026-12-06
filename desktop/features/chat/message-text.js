// Format only final assistant text. No HTML parser, links, remote images or executable markup.
window.renderMessageText = function renderMessageText(body, text) {
  if (text.length > 65536 || !/\n|\*\*|`/.test(text)) { body.textContent = text; return; }
  const lines = text.split('\n');
  if (lines.length > 512) { body.textContent = text; return; }
  const fragment = document.createDocumentFragment();
  function block(tag) {
    const el = document.createElement(tag);
    fragment.append(el);
    return el;
  }
  function inline(el, value) {
    let offset = 0;
    for (const match of value.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g)) {
      el.append(value.slice(offset, match.index));
      const mark = document.createElement(match[1] === undefined ? 'strong' : 'code');
      mark.textContent = match[1] ?? match[2];
      el.append(mark);
      offset = match.index + match[0].length;
    }
    el.append(value.slice(offset));
  }
  let paragraph, list;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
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

// Offers are hints only. The host revalidates the selected chat and exact file
// on click; neither Markdown nor the renderer grants filesystem authority.
window.projectImageOffers = function projectImageOffers(text) {
  if (typeof text !== 'string' || text.length > 65536) return [];
  const found = new Set();
  let fenced = false;
  function offer(destination) {
    const path = destination.startsWith('./') ? destination.slice(2) : destination;
    if (!path || path.length > 2048 || !/\.(?:png|jpe?g|webp)$/iu.test(path) ||
        /[\\?#\x00-\x1f\x7f-\x9f]/u.test(path) || path.startsWith('/') ||
        /^[a-z][a-z\d+.-]*:/iu.test(path) ||
        path.split('/').some(part => !part || part.startsWith('.'))) return;
    found.add(path);
  }
  for (const line of text.split('\n')) {
    if (/^\s*```/u.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    for (const match of line.matchAll(/!?\[[^\]\n]*\]\((<[^>\n]+>|[^)\s]+)\)/gu)) {
      const value = match[1];
      offer(value.startsWith('<') ? value.slice(1, -1) : value);
      if (found.size === 4) break;
    }
    const standalone = /^\s*(?:`([^`\n]+)`|([^\s`]+))\s*$/u.exec(line);
    if (standalone) offer(standalone[1] || standalone[2]);
    if (found.size === 4) break;
  }
  return [...found];
};
