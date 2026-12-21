// Local Marked is a lexer only. Never render parser-produced HTML or use a
// document-supplied URL as a DOM URL. The main process still owns file access.
(() => {
  const simple = { paragraph: 'p', blockquote: 'blockquote', em: 'em', strong: 'strong', del: 'del', br: 'br', hr: 'hr' };
  const invisible = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
  const MAX_NODES = 14000;

  function canRender(source) {
    if (typeof source !== 'string' || source.length > 131072) return false;
    // GFM pads short table rows to the header width. Bound that expansion
    // *before* lexing, as well as long/minified lines, depth and DOM nodes.
    let lines = 1, width = 0, pipes = 0, maxPipes = 0;
    for (let i = 0; i < source.length; ++i) {
      const n = source.charCodeAt(i);
      if (n === 10 || n === 13) {
        if (++lines > 4000) return false;
        if (n === 13 && source.charCodeAt(i + 1) === 10) ++i;
        width = pipes = 0;
      }
      else if (++width > 8192) return false;
      else if (n === 124) maxPipes = Math.max(maxPipes, ++pipes);
    }
    return lines * (maxPipes + 1) <= 32768;
  }

  function projectPath(href, sourcePath) {
    if (typeof sourcePath !== 'string' || !sourcePath || !href || href.startsWith('/') || href.startsWith('#') ||
        /^[a-z][\w+.-]*:/iu.test(href) || /[?\\]/u.test(href)) return null;
    const path = href.split('#', 1)[0];
    const parts = sourcePath.split('/').slice(0, -1);
    if (parts.some(part => !part || part === '.' || part === '..')) return null;
    for (const item of path.split('/')) {
      if (item === '.' || !item) continue;
      if (item === '..') { if (!parts.length) return null; parts.pop(); continue; }
      let part;
      try { part = decodeURIComponent(item); } catch { return null; }
      if (part === '.' || part === '..' || /[\\/:]/u.test(part) || invisible.test(part)) return null;
      parts.push(part);
    }
    return { relative: parts.join('/'), directory: /(?:\/|(?:^|\/)\.\.?)$/u.test(path) };
  }

  function render(source, { highlightCode, openProjectHtml, openProjectPath, sourcePath } = {}) {
    if (!canRender(source) || typeof window.marked?.lexer !== 'function') return null;
    const fragment = document.createDocumentFragment();
    let decoder, left = MAX_NODES, fenceBudget = 16384, diagrams = 0;
    const headings = new Map(), nextSuffix = new Map(), jumps = [];
    function node(parent, tag, css) {
      if (--left < 0) throw new RangeError('Markdown preview node limit');
      const el = document.createElement(tag);
      if (css) el.className = css;
      parent.appendChild(el);
      return el;
    }
    function label(parent, text) {
      if (--left < 0) throw new RangeError('Markdown preview node limit');
      parent.appendChild(document.createTextNode(text));
    }
    function entities(text) {
      if (!text.includes('&')) return text;
      // The only HTML sink accepts exactly ONE semicolon-terminated character
      // reference (no tag/quote/space). Decoded text only goes to text nodes.
      return text.replace(/&(?:[a-z][\da-z]{0,31}|#(?:\d{1,7}|x[\da-f]{1,6}));/giu, entity => {
        decoder ||= document.createElement('textarea');
        decoder.innerHTML = entity;
        return decoder.value;
      });
    }
    function safeTarget(t) {
      if (typeof t.href !== 'string' || t.href.length > 4096) return '';
      const target = t.autolink ? t.href : entities(t.href);
      return target && target.trim() === target && !invisible.test(target) ? target : '';
    }

    function paint(parent, tokens, depth = 0, actions = true) {
      if (depth > 48) throw new RangeError('Markdown preview nesting limit');
      // Markup stays visible as literal text; links in inline HTML aren't controls.
      const allowActions = actions && !tokens.some(t => t.type === 'html' && !t.block);
      for (const t of tokens) {
        const nested = (target, inner = t.tokens, links = allowActions) => paint(target, inner || [], depth + 1, links);
        if (Object.hasOwn(simple, t.type)) {
          const el = node(parent, simple[t.type]);
          if (t.tokens) nested(el);
          continue;
        }
        switch (t.type) {
          case 'heading': {
            const h = node(parent, ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'][t.depth - 1] || 'h6');
            nested(h);
            const key = h.textContent.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s+/gu, '-');
            if (key) {
              let slug = key;
              if (headings.has(key)) {
                let i = nextSuffix.get(key) || 1;
                while (headings.has(slug = key + '-' + i)) ++i;
                nextSuffix.set(key, i + 1);
              }
              headings.set(slug, h);
            }
            break;
          }
          case 'list': {
            const list = node(parent, t.ordered ? 'ol' : 'ul');
            if (t.ordered && Number.isInteger(t.start) && t.start !== 1) list.start = t.start;
            for (const item of t.items) nested(node(list, 'li'), item.tokens);
            break;
          }
          case 'checkbox': {
            const box = node(parent, 'input');
            box.type = 'checkbox'; box.disabled = true; box.checked = t.checked === true;
            label(parent, ' ');
            break;
          }
          case 'table': {
            const table = node(node(parent, 'div', 'file-markdown-table'), 'table');
            const row = (section, cells, header) => {
              const tr = node(section, 'tr');
              for (const cell of cells) {
                const col = node(tr, header ? 'th' : 'td');
                if (header) col.scope = 'col';
                if (['left', 'center', 'right'].includes(cell.align)) col.dataset.align = cell.align;
                nested(col, cell.tokens);
              }
            };
            row(node(table, 'thead'), t.header, true);
            const body = node(table, 'tbody');
            for (const cells of t.rows) row(body, cells, false);
            break;
          }
          case 'code': {
            const lang = (t.lang || '').trim().split(/\s/u, 1)[0].toLowerCase();
            const language = /^[a-z\d][a-z\d+#._-]{0,23}$/u.test(lang) ? lang : '';
            if (language === 'mermaid') {
              const box = node(parent, 'figure', 'file-mermaid');
              box.tabIndex = 0;
              box.setAttribute('aria-label', 'Mermaid diagram preview');
              const fail = reason => {
                box.replaceChildren();
                const error = document.createElement('figcaption');
                error.className = 'file-mermaid-error';
                error.textContent = 'Mermaid preview: ' + reason;
                const pre = document.createElement('pre'), code = document.createElement('code');
                code.textContent = t.text;
                pre.appendChild(code); box.appendChild(error); box.appendChild(pre);
              };
              if (++diagrams > 12 || t.text.length > 16384) fail('Diagram exceeds the offline preview limit.');
              else if (!window.ompFileMermaid?.enqueue) fail('The local diagram renderer is unavailable.');
              else {
                const state = node(box, 'figcaption', 'file-mermaid-loading');
                state.textContent = 'Rendering Mermaid diagram…';
                window.ompFileMermaid.enqueue(box, t.text, fail);
              }
              break;
            }
            if (language) label(node(parent, 'div', 'file-markdown-fence-language'), language);
            const code = node(node(parent, 'pre'), 'code');
            code.textContent = t.text;
            // Bound the combined work/DOM of highlighted fences as well as prose.
            if (highlightCode && language && t.text.length <= fenceBudget) {
              fenceBudget -= t.text.length;
              try { highlightCode(code, t.text, language); }
              catch { code.textContent = t.text; }
            }
            break;
          }
          case 'codespan': label(node(parent, 'code'), t.text); break;
          case 'link': {
            const href = safeTarget(t);
            let activate;
            if (allowActions && href) {
              if (href.startsWith('#')) {
                let key;
                try { key = decodeURIComponent(href.slice(1)); } catch { /* leave inert */ }
                if (key) activate = () => headings.get(key)?.scrollIntoView({ block: 'nearest', container: 'nearest' });
              } else if (openProjectHtml && /^file:\/\/\/(?!\/)[^?#\\]+\.html?(?:#[^#]*)?$/iu.test(href)) {
                activate = () => openProjectHtml(href);
              } else if (openProjectPath) {
                const entry = projectPath(href, sourcePath);
                if (entry) activate = () => openProjectPath(entry.relative, { directory: entry.directory });
              }
            }
            const link = node(parent, activate ? 'button' : 'span',
              'file-markdown-link' + (activate && /^file:/iu.test(href) ? ' project-html-link' : ''));
            if (activate) {
              link.type = 'button';
              link.addEventListener('click', activate);
              if (href.startsWith('#')) jumps.push([link, href.slice(1)]);
            }
            link.title = href || 'Link unavailable';
            if (t.tokens?.length) nested(link, t.tokens, false);
            else label(link, t.text || href);
            break;
          }
          case 'image': {
            const alt = node(parent, 'span', 'file-markdown-image');
            alt.title = 'Image not loaded in this offline preview';
            label(alt, 'Image: ');
            if (t.tokens?.length) nested(alt, t.tokens, false); else label(alt, t.text || '(no description)');
            break;
          }
          case 'text': if (t.tokens) nested(parent); else label(parent, entities(t.text)); break;
          case 'escape': label(parent, t.text); break;
          case 'space': case 'def': break;
          default: label(parent, t.raw || ''); // HTML and unknown syntax never become elements.
        }
      }
    }
    try {
      paint(fragment, window.marked.lexer(source, { gfm: true }));
      for (const [button, fragmentId] of jumps) {
        if (!headings.has(decodeURIComponent(fragmentId))) button.disabled = true;
      }
      return fragment;
    } catch { return null; } // The caller has a lossless, line-numbered Raw view.
  }

  window.ompFileMarkdown = { canRender, render };
})();
