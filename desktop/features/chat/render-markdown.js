// Marked owns the Markdown grammar. Only this presenter creates elements: never
// insert parser-generated HTML, arbitrary attributes, or model-provided URLs.
(() => {
  const tags = { paragraph: 'p', blockquote: 'blockquote', em: 'em', strong: 'strong', del: 'del' };
  const element = (parent, tag) => parent.appendChild(document.createElement(tag));
  const decoder = document.createElement('textarea');
  const entities = text => text.includes('&') ? text.replace(/&(?:#\d+|#x[\da-f]+|[a-z][\da-z]*);/giu, entity => {
    decoder.innerHTML = entity; // One character reference, never a tag or attribute.
    return decoder.value;
  }) : text;

  // GFM pads short body rows to the header width. Bound that expansion before
  // lexing; unusually wide/long input still renders as ordinary Markdown.
  function withinTableBudget(text) {
    if (!text.includes('|')) return true;
    let rows = 1, pipes = 0, widest = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c === 124) widest = Math.max(widest, ++pipes);
      else if (c === 10 || c === 13) { rows++; pipes = 0; }
    }
    return rows * (widest + 1) <= 65536;
  }

  window.renderMessageText = function renderMessageText(body, text, projectImage, projectDirectory) {
    if (!text || text.length > 200000) { body.textContent = text; return; }
    const fragment = document.createDocumentFragment();
    function render(parent, tokens, depth = 0, links = true, alone = false) {
      // Keep URLs embedded in literal HTML inert too.
      links = links && !tokens.some(t => t.type === 'html' && !t.block);
      for (const t of tokens) {
        if (depth > 64) { parent.append(t.raw); continue; }
        const children = (node, inner = t.tokens, lone = false) => render(node, inner, depth + 1, links, lone);
        if (Object.hasOwn(tags, t.type)) {
          children(element(parent, tags[t.type]), t.tokens, t.type === 'paragraph' && t.tokens.length === 1);
          continue;
        }
        switch (t.type) {
          case 'heading': children(element(parent, `h${t.depth}`)); break;
          case 'list': {
            const list = element(parent, t.ordered ? 'ol' : 'ul');
            if (t.ordered && t.start !== 1) list.start = t.start;
            for (const item of t.items) children(element(list, 'li'), item.tokens);
            break;
          }
          case 'table': {
            const scroll = element(parent, 'div'); scroll.className = 'markdown-table';
            const table = element(scroll, 'table');
            const row = (section, cells, header) => {
              const tr = element(section, 'tr');
              for (const cell of cells) {
                const td = element(tr, header ? 'th' : 'td');
                if (header) td.scope = 'col';
                if (cell.align) td.dataset.align = cell.align;
                children(td, cell.tokens);
              }
            };
            row(element(table, 'thead'), t.header, true);
            const tbody = element(table, 'tbody');
            for (const cells of t.rows) row(tbody, cells, false);
            break;
          }
          case 'link': case 'image': {
            const href = t.autolink ? t.href : entities(t.href);
            const label = t.autolink ? t.text : entities(t.text);
            const link = links && (projectImage?.(href, label, alone) ||
              window.createSafeChatLink(href, label) || window.createProjectHtmlLink(href, label) ||
              (t.type === 'link' && projectDirectory?.(href, label, t.raw, false, true)));
            if (link) {
              const caption = link.querySelector?.('.chat-link-label');
              if (caption && !t.autolink && t.tokens.some(token => token.type !== 'text')) {
                caption.replaceChildren(); render(caption, t.tokens, depth + 1, false);
              }
              parent.append(link);
            } else parent.append(t.raw);
            break;
          }
          case 'code': {
            const wrap = element(parent, 'div'); wrap.className = 'fenced-code';
            const language = typeof t.lang === 'string' ? t.lang.trim().split(/\s+/u)[0].toLowerCase() : '';
            const label = /^[a-z0-9][a-z0-9+#._-]{0,23}$/u.test(language) ? language : 'code';
            const head = element(wrap, 'div'); head.className = 'fenced-code-head';
            element(head, 'span').className = 'fenced-code-language';
            head.lastElementChild.textContent = label;
            const pre = element(wrap, 'pre');
            const code = element(pre, 'code');
            // Marked omits the delimiter newline for a nonempty, closed fence.
            code.textContent = t.text && !t.text.endsWith('\n') && /\n *(`{3,}|~{3,})[ \t]*\n*$/u.test(t.raw) ? t.text + '\n' : t.text;
            if (code.textContent) {
              const actions = element(head, 'div'); actions.className = 'fenced-code-actions';
              actions.append(window.createChatCopyButton(code.textContent, 'code'));
            }
            break;
          }
          case 'text': case 'codespan': {
            if (t.tokens) { children(parent); break; }
            if (alone && links && (t.type === 'codespan' || !/\s/u.test(t.text)) && projectImage?.(t.text, t.text, true)) break;
            if (links && projectDirectory) {
              const match = t.type === 'codespan' ? null :
                /(?<!\S)((?:[^\s`"'<>()[\]{}]*[\\/])[^\s`"'<>()[\]{}]*)(?=$|[\s)])/gu;
              if (t.type === 'codespan') {
                const mention = window.createProjectHtmlLink(t.text, t.text) || projectDirectory(t.text, t.text, t.text, true);
                if (mention) { parent.append(mention); break; }
              } else if (match) {
                let offset = 0, found = false;
                for (const item of t.text.matchAll(match)) {
                  const start = item.index + item[0].indexOf(item[1]);
                  const path = item[1].replace(/[.,;:!?]+$/u, '');
                  if (!path) continue;
                  const mention = window.createProjectHtmlLink(path, path) || projectDirectory(path, path);
                  if (!mention) continue;
                  parent.append(entities(t.text.slice(offset, start)), mention);
                  offset = start + path.length;
                  found = true;
                }
                if (found) { parent.append(entities(t.text.slice(offset))); break; }
              }
            }
            if (t.type === 'codespan') element(parent, 'code').textContent = t.text;
            else parent.append(entities(t.text));
            break;
          }
          case 'checkbox': {
            const box = element(parent, 'input'); box.type = 'checkbox'; box.checked = t.checked; box.disabled = true;
            parent.append(' '); break;
          }
          case 'escape': parent.append(t.text); break;
          case 'br': case 'hr': element(parent, t.type); break;
          case 'html': {
            const imgMatch = /^\s*<img\b([^>]*?)\/?\s*>\s*$/iu.exec(t.raw || '');
            if (imgMatch && projectImage) {
              const attrs = imgMatch[1] || '';
              const srcMatch = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/iu.exec(attrs);
              const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(attrs);
              const src = srcMatch ? entities(srcMatch[1] ?? srcMatch[2] ?? '') : '';
              const alt = altMatch ? entities(altMatch[1] ?? altMatch[2] ?? '') : '';
              const rendered = src ? projectImage(src, alt || src, true) : null;
              if (rendered) { parent.append(rendered); break; }
            }
            parent.append(t.raw);
            break;
          }
          case 'space': case 'def': break;
          default: parent.append(t.raw);
        }
      }
    }
    try { render(fragment, window.marked.lexer(text, { gfm: withinTableBudget(text) })); }
    catch (err) { if (!(err instanceof RangeError)) throw err; body.textContent = text; return; }
    body.replaceChildren(fragment);
  };
})();
