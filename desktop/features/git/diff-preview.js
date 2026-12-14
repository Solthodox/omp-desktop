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

  const api = { parsePatch, splitRows, workingLine };
  if (typeof module === 'object') module.exports = api;
  else root.ompDiffPreview = api;
})(globalThis);
