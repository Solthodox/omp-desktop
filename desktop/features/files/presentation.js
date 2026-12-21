// Small local presentation layer: type-aware file icons and bounded syntax
// coloring. Tokens are always inserted as text nodes by the renderer.
(() => {
  const extensions = {
    js: ['javascript', 'js'], cjs: ['javascript', 'js'], mjs: ['javascript', 'js'],
    jsx: ['javascript', 'javascript'], ts: ['typescript', 'typescript'], tsx: ['typescript', 'typescript'],
    json: ['json', 'json'], jsonc: ['json', 'json'], css: ['css', 'css'], scss: ['css', 'css'],
    html: ['html', 'html'], htm: ['html', 'html'], xml: ['xml', 'xml'], svg: ['image', 'image'],
    md: ['markdown', 'markdown'], mdx: ['markdown', 'markdown'], txt: ['text', 'text'],
    sol: ['solidity', 'solidity'], py: ['python', 'python'], rb: ['ruby', 'ruby'], go: ['go', 'go'], rs: ['rust', 'rust'],
    java: ['java', 'java'], kt: ['kotlin', 'kotlin'], c: ['c', 'c'], h: ['c', 'c'],
    cc: ['cpp', 'cpp'], cpp: ['cpp', 'cpp'], hpp: ['cpp', 'cpp'], sh: ['shell', 'shell'],
    bash: ['shell', 'shell'], zsh: ['shell', 'shell'], yml: ['yaml', 'yaml'], yaml: ['yaml', 'yaml'],
    toml: ['toml', 'toml'], ini: ['toml', 'toml'], sql: ['sql', 'sql'], diff: ['diff', 'diff'],
    patch: ['diff', 'diff'], png: ['image', 'image'], jpg: ['image', 'image'], jpeg: ['image', 'image'],
    gif: ['image', 'image'], webp: ['image', 'image'], lock: ['lock', 'lock'],
  };
  const special = {
    'package.json': ['json', 'json'], 'package-lock.json': ['lock', 'lock'],
    'readme.md': ['markdown', 'markdown'], 'license': ['license', 'license'],
    'dockerfile': ['docker', 'docker'], 'makefile': ['make', 'make'], '.gitignore': ['git', 'git'],
    '.env': ['env', 'env'],
  };
  const keywords = {
    javascript: /\b(?:async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|export|extends|false|finally|for|from|function|if|import|in|instanceof|let|new|null|of|return|static|super|switch|this|throw|true|try|typeof|undefined|var|void|while|yield)\b/g,
    typescript: /\b(?:abstract|any|as|async|await|boolean|break|case|catch|class|const|continue|declare|default|delete|else|enum|export|extends|false|finally|for|from|function|if|implements|import|infer|interface|keyof|let|never|new|null|number|of|private|protected|public|readonly|return|string|super|switch|this|throw|true|try|type|typeof|undefined|unknown|var|void|while)\b/g,
    python: /\b(?:and|as|assert|async|await|break|class|continue|def|del|elif|else|except|False|finally|for|from|global|if|import|in|is|lambda|None|nonlocal|not|or|pass|raise|return|True|try|while|with|yield)\b/g,
    json: /\b(?:true|false|null)\b/g,
    shell: /\b(?:case|do|done|elif|else|esac|fi|for|function|if|in|select|then|time|until|while)\b/g,
    go: /\b(?:break|case|chan|const|continue|default|defer|else|fallthrough|for|func|go|goto|if|import|interface|map|package|range|return|select|struct|switch|type|var|true|false|nil)\b/g,
    rust: /\b(?:as|async|await|break|const|continue|crate|dyn|else|enum|extern|false|fn|for|if|impl|in|let|loop|match|mod|move|mut|pub|ref|return|self|static|struct|super|trait|true|type|unsafe|use|where|while)\b/g,
  };

  function classify(path, directory = false) {
    if (directory) return { icon: 'folder', language: '' };
    const name = String(path).split(/[\\/]/).pop() || '';
    const lower = name.toLowerCase();
    if (special[lower]) return { icon: special[lower][0], language: special[lower][1] };
    const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
    const [icon = 'file', language = ''] = extensions[ext] || [];
    return { icon, language };
  }

  function tokenizeLine(line, language, state = {}) {
    if (!language || line.length > 4096) return [{ text: line }];
    const tokens = [];
    let i = 0;
    const push = (end, kind) => { if (end > i) tokens.push({ text: line.slice(i, end), kind }); i = end; };
    while (i < line.length) {
      if (state.blockComment && (language === 'javascript' || language === 'typescript' || language === 'css')) {
        const end = line.indexOf('*/', i);
        if (end < 0) { push(line.length, 'comment'); break; }
        push(end + 2, 'comment'); state.blockComment = false; continue;
      }
      const rest = line.slice(i);
      let match;
      if (language === 'diff') {
        const kind = /^(?:\+\+\+|---|@@|diff |index )/.test(rest) ? 'meta' : rest[0] === '+' ? 'add' : rest[0] === '-' ? 'remove' : '';
        push(line.length, kind); break;
      }
      if ((language === 'python' && rest[0] === '#') || (['javascript', 'typescript', 'css', 'go', 'rust', 'c', 'cpp', 'java', 'kotlin'].includes(language) && rest.startsWith('//')) || (language === 'shell' && rest[0] === '#') || (language === 'yaml' && rest[0] === '#') || (language === 'toml' && rest[0] === '#') || (language === 'sql' && rest.startsWith('--'))) {
        push(line.length, 'comment'); break;
      }
      if (['javascript', 'typescript', 'css', 'go', 'rust', 'c', 'cpp', 'java', 'kotlin'].includes(language) && rest.startsWith('/*')) {
        const end = rest.indexOf('*/', 2);
        if (end < 0) { state.blockComment = true; push(line.length, 'comment'); break; }
        push(i + end + 2, 'comment'); continue;
      }
      if ((match = /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/.exec(rest))) { push(i + match[0].length, 'string'); continue; }
      if (language === 'html' && (match = /^<\/?[A-Za-z][^>]*>/.exec(rest))) { push(i + match[0].length, 'tag'); continue; }
      if ((match = /^(?:0x[\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i.exec(rest))) { push(i + match[0].length, 'number'); continue; }
      if ((match = /^(?:#[\da-f]{3,8}\b)/i.exec(rest)) && language === 'css') { push(i + match[0].length, 'number'); continue; }
      const rule = keywords[language];
      if (rule) {
        rule.lastIndex = 0;
        match = rule.exec(rest);
        if (match && match.index === 0) { push(i + match[0].length, 'keyword'); continue; }
      }
      if ((language === 'css' && (match = /^(?:[-.#]?[A-Za-z_][\w.#:-]*)(?=\s*(?:\{|,))/.exec(rest))) ||
          (language === 'css' && (match = /^[-a-zA-Z]+(?=\s*:)/.exec(rest))) ||
          (['javascript', 'typescript', 'python', 'go', 'rust'].includes(language) && (match = /^[A-Za-z_$][\w$]*(?=\s*\()/.exec(rest)))) { push(i + match[0].length, 'function'); continue; }
      if ((match = /^\s+/.exec(rest))) { push(i + match[0].length); continue; }
      push(i + 1);
    }
    return tokens;
  }

  function tokenize(text, language) {
    return tokenizeLines(text, language).flat();
  }

  function tokenizeLines(text, language) {
    text = String(text);
    if (text.length > 65536) return [[{ text }]];
    const state = {};
    return (text.match(/[^\n]*\n|[^\n]+$/g) || []).map(line => tokenizeLine(line, language, state));
  }

  const labels = {
    javascript: 'JS', typescript: 'TS', json: '{}', css: '#', html: '<>', markdown: 'M↓',
    python: 'Py', image: '▣', yaml: 'Y', toml: 'T', shell: '$', git: 'G',
    lock: '◇', env: 'E', docker: 'D', sql: 'DB', rust: 'Rs', go: 'Go',
    c: 'C', cpp: 'C+', solidity: 'Sol', ruby: 'Rb', java: 'J', kotlin: 'Kt', xml: '<>',
  };
  function icon(document, filename) {
    const type = classify(filename).icon;
    const node = document.createElement('span');
    node.className = `file-type-icon file-type-${type}`;
    node.setAttribute('aria-hidden', 'true');
    node.textContent = labels[type] ?? '·';
    return node;
  }

  window.filePresentation = { classify, tokenize, tokenizeLines, tokenizeLine, icon };
})();
