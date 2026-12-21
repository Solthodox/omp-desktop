(function (root) {
  const MAX_CHARS = 96 * 1024;
  const MAX_LINES = 400;

  function parsePatch(source, oversized = false) {
    const hunks = [], metadata = [];
    const patch = source || '';
    const lines = patch.slice(0, MAX_CHARS).split('\n');
    if (lines.at(-1) === '' || patch.length > MAX_CHARS) lines.pop();
    let hunk, oldLine, newLine;
    for (const line of lines.slice(0, MAX_LINES)) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (header) {
        oldLine = Number(header[1]);
        newLine = Number(header[3]);
        hunk = { header: line, oldStart: oldLine, newStart: newLine,
          oldCount: Number(header[2] ?? 1), newCount: Number(header[4] ?? 1), lines: [] };
        hunks.push(hunk);
      } else if (line.startsWith('diff --git ') || line.startsWith('diff --cc ') || line.startsWith('@@@')) {
        hunk = undefined;
        metadata.push(line);
      } else if (hunk && [' ', '-', '+'].includes(line[0])) {
        const kind = { ' ': 'context', '-': 'remove', '+': 'add' }[line[0]];
        hunk.lines.push({ kind, text: line.slice(1), old: kind === 'add' ? undefined : oldLine++,
          new: kind === 'remove' ? undefined : newLine++ });
      } else if (hunk && line.startsWith('\\ ')) {
        hunk.lines.push({ kind: 'note', text: line });
      } else if (!hunk) metadata.push(line);
    }
    return { hunks, metadata, truncated: oversized || patch.length > MAX_CHARS || lines.length > MAX_LINES,
      binary: metadata.some(line => /^(Binary files |GIT binary patch)/.test(line)) };
  }

  function splitRows(lines) {
    const rows = [];
    let removed = [], added = [];
    function flush() {
      for (let i = 0; i < Math.max(removed.length, added.length); i++) rows.push([removed[i], added[i]]);
      removed = [];
      added = [];
    }
    for (const line of lines) {
      if (line.kind === 'remove') removed.push(line);
      else if (line.kind === 'add') added.push(line);
      else {
        flush();
        rows.push([line, line]);
      }
    }
    flush();
    return rows;
  }

  function workingLine(line, patch) {
    if (!line || patch.truncated || patch.binary) return undefined;
    let offset = 0;
    for (const hunk of patch.hunks) {
      const firstOld = hunk.oldStart + (hunk.oldCount === 0 ? 1 : 0);
      if (line < firstOld) break;
      if (line < firstOld + hunk.oldCount) return hunk.lines.find(row => row.old === line)?.new;
      offset = hunk.newStart + hunk.newCount + (hunk.newCount === 0 ? 1 : 0) - firstOld - hunk.oldCount;
    }
    return line + offset;
  }

  // OMP's completed edit projection can carry numbered lines (-12|...),
  // bare +/- lines, or a unified patch. Keep its *original* order, prefix,
  // and newline text; this display format is not authoritative file offsets.
  function reportedPatch(source) {
    const clipped = source.slice(0, MAX_CHARS);
    const rows = [], groups = [];
    let group, position = 0, inUnifiedHunk = false;
    while (position < clipped.length && rows.length < MAX_LINES) {
      const end = clipped.indexOf('\n', position);
      const raw = clipped.slice(position, end < 0 ? clipped.length : end), newline = end < 0 ? '' : '\n';
      position = end < 0 ? clipped.length : end + 1;
      let kind = 'context', prefix = '';
      if (/^@@/.test(raw)) { kind = 'hunk'; inUnifiedHunk = true; }
      else if (/^(?:diff --|index |Index:|\\ No newline|Binary files |GIT binary patch)/.test(raw) ||
          !inUnifiedHunk && /^(?:---|\+\+\+)(?:[ \t]|$)/.test(raw)) {
        kind = 'meta';
        if (raw.startsWith('diff --')) inUnifiedHunk = false;
      } else {
        const marker = /^[+ -](?: *\d+\|)?/.exec(raw);
        if (marker) {
          prefix = marker[0];
          kind = prefix[0] === '+' ? 'add' : prefix[0] === '-' ? 'remove' : 'context';
        }
      }
      const row = { kind, prefix, text: raw.slice(prefix.length), newline };
      rows.push(row);
      if (kind === 'hunk' || kind === 'meta') { group = null; continue; }
      if (!group) { group = []; groups.push(group); }
      group.push(row);
    }
    return { rows, groups, truncated: position < source.length };
  }

  // Bound both text and DOM. Lex each side of each hunk independently so
  // removed strings/comments never color the added side or another hunk.
  function tokensFor(groups, hint, syntax, clipped) {
    if (clipped || !syntax?.languageFor(hint)) return null;
    const byLine = new Map();
    let remaining = 6000;
    try {
      for (const lines of groups) {
        for (const side of ['old', 'new']) {
          const rows = lines.filter(r => r.kind === 'context' || r.kind === (side === 'old' ? 'remove' : 'add'));
          if (!rows.length) continue;
          const lexed = syntax.tokenize(rows.map(r => r.text).join('\n'), hint);
          if (!lexed) return null;
          for (const [i, row] of rows.entries()) {
            remaining -= lexed[i].length;
            if (remaining < 0) return null;
            if (!byLine.has(row)) byLine.set(row, {});
            byLine.get(row)[side] = lexed[i];
          }
        }
      }
    } catch { return null; }
    return byLine;
  }

  function appendCode(parent, raw, tokens) {
    // The local lexer returns fixed color roles, never markup from a highlighter.
    if (!tokens) { parent.append(raw); return; }
    const doc = parent.ownerDocument;
    for (const token of tokens) {
      if (!token.kind) { parent.append(token.text); continue; }
      const node = doc.createElement('span');
      node.className = 'syntax-' + token.kind;
      node.textContent = token.text;
      parent.append(node);
    }
  }

  const api = { parsePatch, splitRows, workingLine, reportedPatch, tokensFor, appendCode };
  if (typeof module === 'object') module.exports = api;
  else root.ompDiffPreview = api;
})(globalThis);
