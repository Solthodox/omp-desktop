// Only finalized assistant text and provider summaries use Markdown.
(() => {
  const headings = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
  const containers = new Map([
    ['paragraph', 'p'], ['blockquote', 'blockquote'], ['strong', 'strong'],
    ['em', 'em'], ['del', 'del'],
  ]);
  const exhausted = new Error('Markdown render budget exceeded');

  function element(parent, tag, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    parent.append(node);
    return node;
  }

  window.renderMessageText = function renderMessageText(body, text) {
    const { marked } = window;
    if (!marked) throw new Error('The packaged Markdown lexer is missing.');
    if (text.length > 65536) { body.textContent = text; return; }
    let lines = 1;
    for (let i = 0; i < text.length; i++) {
      if ((text[i] === '\n' || (text[i] === '\r' && text[i + 1] !== '\n')) && ++lines > 512) {
        body.textContent = text;
        return;
      }
    }
    const fragment = document.createDocumentFragment();
    let visited = 0;
    function visit(depth) {
      if (depth > 24 || ++visited > 4096) throw exhausted;
    }
    function render(parent, tokens, depth) {
      for (const token of tokens) {
        visit(depth);
        const tag = containers.get(token.type);
        if (tag) {
          render(element(parent, tag), token.tokens, depth + 1);
          continue;
        }
        switch (token.type) {
          case 'space': break;
          case 'heading': render(element(parent, headings[token.depth - 1]), token.tokens, depth + 1); break;
          case 'hr': element(parent, 'hr'); break;
          case 'br': element(parent, 'br'); break;
          case 'codespan': element(parent, 'code').textContent = token.text; break;
          case 'code': {
            const lang = /^[\w.+#-]{1,32}(?=\s|$)/.exec(token.lang || '')?.[0];
            const frame = element(parent, 'div', 'message-code');
            element(frame, 'div', 'message-code-label').textContent = lang || 'Plain text';
            const pre = element(frame, 'pre');
            pre.tabIndex = 0;
            const code = element(pre, 'code');
            if (lang?.toLowerCase() === 'diff') window.renderDiffLines(code, token.text);
            else code.textContent = token.text;
            break;
          }
          case 'list': {
            const list = element(parent, token.ordered ? 'ol' : 'ul');
            if (token.ordered) list.start = token.start;
            for (const item of token.items) {
              visit(depth + 1);
              render(element(list, 'li'), item.tokens, depth + 2);
            }
            break;
          }
          case 'checkbox': {
            const mark = element(parent, 'span', 'message-task-mark');
            mark.textContent = token.checked ? '☑' : '☐';
            mark.setAttribute('role', 'img');
            mark.setAttribute('aria-label', token.checked ? 'Checked task' : 'Unchecked task');
            break;
          }
          case 'table': {
            const wrapper = element(parent, 'div', 'message-table');
            wrapper.tabIndex = 0;
            const table = element(wrapper, 'table');
            function row(section, cells, tag) {
              const tr = element(section, 'tr');
              for (const cell of cells) {
                visit(depth + 1);
                const td = element(tr, tag);
                if (cell.align === 'left' || cell.align === 'center' || cell.align === 'right') {
                  td.className = `align-${cell.align}`;
                }
                render(td, cell.tokens, depth + 2);
              }
            }
            row(element(table, 'thead'), token.header, 'th');
            const tbody = element(table, 'tbody');
            for (const cells of token.rows) row(tbody, cells, 'td');
            break;
          }
          case 'link': {
            // Do not resolve relative links against the app's file: URL.
            const href = token.href;
            if (!/^https?:\/\/[^\s]+$/i.test(href)) { parent.append(token.raw); break; }
            const label = element(parent, 'span', 'message-link-label');
            render(label, token.tokens, depth + 1);
            if (label.textContent !== href) {
              element(parent, 'span', 'message-link-target').textContent = ` (${href})`;
            }
            break;
          }
          case 'image': parent.append(`Image not embedded: ${token.text}`); break;
          case 'text':
            if (token.tokens) render(parent, token.tokens, depth + 1);
            else parent.append(token.text);
            break;
          case 'escape': parent.append(token.text); break;
          case 'html':
            if (token.block) element(parent, 'p', 'message-html').textContent = token.raw;
            else parent.append(token.raw);
            break;
          default: parent.append(token.raw);
        }
      }
    }
    try {
      render(fragment, marked.lexer(text, { gfm: true, breaks: false }), 0);
    } catch {
      body.textContent = text;
      return;
    }
    body.replaceChildren(fragment);
  };
})();
