'use strict';

// Small offline lexer for read-only previews, not a parser or language service.
// The only output is literal source text plus a closed vocabulary of color roles.
// null means "show the ordinary paged text view", never "hide the file".
(function expose(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ompFileSyntax = api;
})(typeof window === 'object' ? window : globalThis, function makeFileSyntax() {
  const aliases = new Map();
  function alias(language, others = '') {
    for (const value of [language, ...others.split(' ').filter(Boolean)]) aliases.set(value, language);
  }
  alias('javascript', 'js cjs mjs'); alias('typescript', 'ts cts mts'); alias('jsx'); alias('tsx');
  alias('html', 'htm'); alias('xml', 'svg xhtml xsl xslt'); alias('css', 'scss less');
  alias('json', 'jsonc json5'); alias('yaml', 'yml'); alias('toml', 'ini cfg');
  alias('markdown', 'md mdx mkd'); alias('python', 'py pyi'); alias('shell', 'sh bash zsh ksh env');
  alias('solidity', 'sol language-sol language-solidity'); alias('go'); alias('rust', 'rs'); alias('c', 'h');
  alias('cpp', 'c++ cxx hxx hpp cc'); alias('ruby', 'rb'); alias('java'); alias('kotlin', 'kt kts');
  alias('sql'); alias('diff', 'patch');
  const special = new Map([['.bashrc', 'shell'], ['.zshrc', 'shell'], ['.profile', 'shell'], ['cargo.lock', 'toml']]);

  function languageFor(hint) {
    if (typeof hint !== 'string' || hint.length > 8192) return '';
    const normalized = hint.trim().toLowerCase();
    // Accept an explicit source MIME from a preview/fence, never sniff the contents.
    if (/^(?:text|application)\/(?:x-|vnd\.)?solidity(?:\s*;[^\r\n]*)?$/.test(normalized)) return 'solidity';
    const name = normalized.split(/[\\/]/).pop();
    return special.get(name) || aliases.get(name) || aliases.get(name.slice(name.lastIndexOf('.') + 1)) || '';
  }

  const words = text => new Set(text.split(/\s+/));
  const jsKeywords = 'as async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield';
  const tsKeywords = jsKeywords + ' abstract accessor asserts declare enum implements infer interface is keyof module namespace override private protected public readonly satisfies type';
  const cKeywords = 'abstract alignas auto break case catch class const constexpr continue default do else enum export extends extern finally for friend if implements import inline interface namespace new operator package private protected public register return static struct switch template this throw throws try typedef typename union using virtual volatile while';
  const keyword = {
    javascript: words(jsKeywords), jsx: words(jsKeywords), typescript: words(tsKeywords), tsx: words(tsKeywords),
    python: words('and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield'),
    shell: words('break case cd continue declare do done echo elif else esac eval exec exit export fi for function if in local printf read readonly return select set shift source then time trap type typeset unset until while'),
    solidity: words('abstract after anonymous as assembly break calldata case catch constant constructor continue contract default delete do else emit enum error event external fallback for from function global if immutable import indexed interface internal is leave let library mapping memory modifier new override payable pragma private public pure receive return returns revert storage struct switch throw transient try type unchecked using var view virtual while'),
    rust: words('as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self static struct super trait type unsafe use where while'),
    go: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var'),
    c: words(cKeywords), cpp: words(cKeywords), java: words(cKeywords), kotlin: words(cKeywords + ' as by data fun in is object open override val var when'),
    ruby: words('alias and begin break case class def defined do else elsif end ensure for if in module next not or redo rescue retry return self super then undef unless until when while yield'),
    sql: words('add all alter and as asc begin between by case check column constraint create cross default delete desc distinct drop else end except exists foreign from full group having in index inner insert intersect into is join key left like limit not on or order outer primary references returning right select set table then union unique update values view when where with'),
  };
  const literals = words('true false null undefined NaN Infinity None True False nil nullptr self');
  const types = words('any bigint boolean bool byte bytes char double dynamic error float int long never number object short signed string symbol uint unknown unsigned void address str bytes32 bool usize isize');
  // Source coloring only: declaration names and their uses are remembered within
  // this one bounded preview. Nothing compiles, imports or executes the contract.
  const solidityTypeDecl = words('contract library interface struct enum type');
  const solidityCallDecl = words('function modifier event error');
  const solidityTypes = words('address bool string bytes byte int uint fixed ufixed');
  for (let n = 8; n <= 256; n += 8) {
    solidityTypes.add('int' + n); solidityTypes.add('uint' + n); solidityTypes.add('bytes' + n / 8);
  }
  const solidityUnits = words('wei gwei ether seconds minutes hours days weeks years finney szabo');
  const solidityGlobals = words('true false this super abi block msg tx now');
  const solidityNumber = /(?:0[xX][a-fA-F0-9][a-fA-F0-9_]*|(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)/y;
  const solidityVersion = /\d+(?:\.(?:\d+|[xX*])){1,2}/y;
  const natSpecTag = /@(?:title|author|notice|dev|param|return|inheritdoc|custom:[a-zA-Z0-9_-]+)\b/g;
  function solidityWord(state, word, next) {
    if (state.declaration) {
      const role = state.declaration;
      state.declaration = '';
      state.symbols.set(word, role);
      return role;
    }
    if (state.member) {
      state.member = false;
      return next === '(' ? 'function' : 'property';
    }
    if (state.pragma === 'name') { state.pragma = word; return 'meta'; }
    if (word === 'pragma') state.pragma = 'name';
    if (solidityTypeDecl.has(word)) state.declaration = 'type';
    else if (solidityCallDecl.has(word)) state.declaration = 'function';
    if (keyword.solidity.has(word)) return 'keyword';
    if ((word === 'hex' || word === 'unicode') && (next === '"' || next === "'")) return 'string';
    if (solidityTypes.has(word)) return 'type';
    const fixed = /^u?fixed(\d{1,3})x(0|[1-9]\d?)$/.exec(word);
    if (fixed && solidityTypes.has('uint' + fixed[1]) && Number(fixed[2]) <= 80) return 'type';
    if (solidityGlobals.has(word) || solidityUnits.has(word)) return 'literal';
    return state.symbols.get(word) || (next === '(' ? 'function' : /^[A-Z]/.test(word) ? 'type' : '');
  }

  const cLike = words('javascript jsx typescript tsx solidity rust go c cpp java kotlin');
  const hashComments = words('python shell yaml toml ruby');
  const config = words('json yaml toml');
  const jsx = words('jsx tsx');
  const markup = words('html xml');
  const js = words('javascript jsx typescript tsx');
  const blockComments = new Set([...cLike, 'css', 'json', 'sql']);
  const ident = /[a-zA-Z_$][\w$]*/y;
  const configIdent = /[-a-zA-Z_][\w.-]*/y;
  const tagName = /[A-Za-z_:][\w:.-]*/y;
  const tagStart = /<\/?[A-Za-z_:][\w:.-]*/y;
  const numeric = /(?:0[xX][0-9a-fA-F][\da-fA-F_]*|0[bB][01][01_]*|0[oO][0-7][0-7_]*|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)(?:n\b)?/y;
  const cssSelector = /[.#][a-zA-Z_-][\w-]*/y;
  const cssColor = /#[\da-fA-F]{3,8}(?![\w-])/y;
  const shellVar = /\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*|[0-9@*#?!$-])/y;
  function match(rule, line, i) { rule.lastIndex = i; return rule.exec(line)?.[0]; }
  function nonspace(line, i) { while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++; return line[i]; }

  // Linear scan, bounded even for source made entirely of short alternating tokens.
  // Limit the number of spans as well as bytes (the renderer also pages long files).
  const limits = Object.freeze({ chars: 65536, lines: 3000, lineChars: 4096, tokens: 12000 });
  function tokenize(text, pathOrLanguage) {
    const lang = languageFor(pathOrLanguage);
    if (!lang || typeof text !== 'string' || text.length > limits.chars) return null;
    const rows = text.split('\n');
    if (rows.length > limits.lines || rows.some(row => row.length > limits.lineChars)) return null;
    let count = 0, blockEnd = '', blockKind = '', blockDoc = false, quote = '', inTag = false, tagExpression = 0;
    const sol = lang === 'solidity' ? { declaration: '', member: false, pragma: '', symbols: new Map() } : null;
    const result = [];
    for (const line of rows) {
      let i = 0;
      const tokens = [];
      function take(end, kind = '') {
        const chunk = line.slice(i, end), last = tokens[tokens.length - 1];
        if (last && last.kind === kind) last.text += chunk;
        else { tokens.push({ kind, text: chunk }); count++; }
        i = end;
      }
      function docComment(end) {
        const start = i, source = line.slice(start, end);
        natSpecTag.lastIndex = 0;
        for (let tag; (tag = natSpecTag.exec(source));) {
          if (tag.index && !/[\s/*]/.test(source[tag.index - 1])) continue;
          const pos = start + tag.index;
          if (pos > i) take(pos, 'comment');
          take(pos + tag[0].length, 'tag');
        }
        if (end > i) take(end, 'comment');
      }
      function block(delimiter, kind, start, doc = false) {
        const end = line.indexOf(delimiter, start);
        blockEnd = end === -1 ? delimiter : '';
        blockKind = kind;
        blockDoc = Boolean(blockEnd) && doc;
        const stop = end === -1 ? line.length : end + delimiter.length;
        if (doc) docComment(stop);
        else take(stop, kind);
      }
      function quoted(delimiter, start, continues, escaped = true) {
        let j = start;
        while (j < line.length && !line.startsWith(delimiter, j)) {
          j += escaped && line[j] === '\\' && j + 1 < line.length ? 2 : 1;
        }
        const closed = j < line.length;
        if (sol && !closed) {
          // A quoted Solidity literal crosses a physical newline only via an
          // unescaped trailing backslash (CRLF counts as one newline).
          let k = line.endsWith('\r') ? line.length - 1 : line.length, end = k;
          while (k && line[k - 1] === '\\') k--;
          continues = (end - k) % 2 === 1;
        }
        quote = !closed && continues ? delimiter : '';
        const end = closed ? j + delimiter.length : line.length;
        const property = closed && config.has(lang) && [':', '='].includes(nonspace(line, end));
        take(end, property ? 'property' : 'string');
      }
      while (i < line.length) {
        if (count > limits.tokens) return null;
        if (blockEnd) { block(blockEnd, blockKind, i, blockDoc); continue; }
        if (quote) { quoted(quote, i, true, !(lang === 'shell' && quote === "'")); continue; }
        const ch = line[i];
        if (lang === 'diff') {
          take(line.length, /^(?:\+\+\+|---|@@|diff |index )/.test(line) ? 'meta' : ch === '+' ? 'add' : ch === '-' ? 'remove' : ''); continue;
        }
        if (lang === 'markdown') {
          if (i === 0 && /^\s{0,3}(?:#{1,6}(?:\s|$)|`{3,}|~{3,}|>|[-*_]{3,}\s*$)/.test(line)) { take(line.length, 'meta'); continue; }
          if (ch === '`') { quoted('`', i + 1, false); continue; }
          if (i === 0) {
            const marker = /^(?:\s*)(?:[-*+] |\d+[.)] )(?:\[[ xX]\] )?/.exec(line);
            if (marker) { take(marker[0].length, 'keyword'); continue; }
          }
          // Skip prose in one run; it never becomes markup or a URL.
          const next = line.indexOf('`', i + 1);
          take(next === -1 ? line.length : next); continue;
        }
        let word;
        if (inTag && !tagExpression) {
          if (ch === '>' || line.startsWith('/>', i)) { take(i + (ch === '/' ? 2 : 1), 'tag'); inTag = false; continue; }
          if (jsx.has(lang) && ch === '{') { tagExpression = 1; take(i + 1); continue; }
          if (ch === '"' || ch === "'") { quoted(ch, i + 1, true, false); continue; }
          if ((word = match(tagName, line, i))) { take(i + word.length, 'property'); continue; }
          take(i + 1); continue;
        }
        if (markup.has(lang) || jsx.has(lang) && !tagExpression) {
          if (line.startsWith('<!--', i)) { block('-->', 'comment', i + 4); continue; }
          if (line.startsWith('<![CDATA[', i)) { block(']]>', 'string', i + 9); continue; }
          if (line.startsWith('<?', i)) { block('?>', 'meta', i + 2); continue; }
          if (line.startsWith('<!', i)) { block('>', 'meta', i + 2); continue; }
          if ((word = match(tagStart, line, i))) { inTag = true; take(i + word.length, 'tag'); continue; }
          if (markup.has(lang)) {
            const next = line.indexOf('<', i + 1); take(next === -1 ? line.length : next); continue;
          }
        }
        if (tagExpression && (ch === '{' || ch === '}')) { tagExpression += ch === '{' ? 1 : -1; take(i + 1); continue; }
        if (blockComments.has(lang) && line.startsWith('/*', i)) { block('*/', 'comment', i + 2, sol && line.startsWith('/**', i)); continue; }
        if (sol && line.startsWith('///', i)) { docComment(line.length); continue; }
        if ((cLike.has(lang) || lang === 'json') && line.startsWith('//', i) ||
            lang === 'sql' && line.startsWith('--', i) ||
            hashComments.has(lang) && ch === '#' && (lang !== 'shell' && lang !== 'yaml' || i === 0 || /[\s;|&()]/.test(line[i - 1]))) {
          take(line.length, 'comment'); continue;
        }
        if (ch === '"' || ch === "'" || (js.has(lang) || lang === 'go' || lang === 'shell' || lang === 'sql') && ch === '`') {
          const triple = (lang === 'python' || lang === 'toml') && line.startsWith(ch.repeat(3), i);
          const delimiter = triple ? ch.repeat(3) : ch;
          quoted(delimiter, i + delimiter.length, triple || ch === '`' || lang === 'shell' || lang === 'sql', !(lang === 'shell' && ch === "'"));
          continue;
        }
        if (lang === 'shell' && (word = match(shellVar, line, i))) { take(i + word.length, 'property'); continue; }
        if (lang === 'css' && (word = match(cssColor, line, i))) { take(i + word.length, 'number'); continue; }
        if (lang === 'css' && (word = match(cssSelector, line, i))) { take(i + word.length, 'tag'); continue; }
        if (sol?.pragma === 'solidity' && (word = match(solidityVersion, line, i))) { take(i + word.length, 'number'); continue; }
        if ((word = match(sol ? solidityNumber : numeric, line, i))) { take(i + word.length, 'number'); continue; }
        const key = lang === 'css' || lang === 'yaml' || lang === 'toml';
        if ((word = match(key ? configIdent : ident, line, i))) {
          const end = i + word.length, next = nonspace(line, end);
          if (sol) { take(end, solidityWord(sol, word, next)); continue; }
          const lower = lang === 'sql' ? word.toLowerCase() : word;
          let kind = '';
          if ((lang === 'css' || lang === 'yaml' || js.has(lang)) && next === ':' || lang === 'toml' && next === '=') kind = 'property';
          else if (lang === 'css' && next === '{') kind = 'tag';
          else if (keyword[lang]?.has(lower)) kind = 'keyword';
          else if (literals.has(word) || lang === 'sql' && /^(?:true|false|null)$/.test(lower)) kind = 'literal';
          else if (!key && !config.has(lang) && types.has(word)) kind = 'type';
          else if (next === '(' && !config.has(lang)) kind = 'function';
          else if ((cLike.has(lang) || lang === 'python') && /^[A-Z]/.test(word)) kind = 'type';
          take(end, kind); continue;
        }
        if (sol && !/\s/.test(ch)) {
          // A delimiter cancels a pending name ("type(T)", anonymous functions).
          sol.declaration = '';
          sol.member = ch === '.';
          if (ch === ';') sol.pragma = '';
        }
        take(i + 1);
      }
      if (count > limits.tokens) return null;
      result.push(tokens);
    }
    return result;
  }

  return Object.freeze({ languageFor, tokenize, limits });
});
