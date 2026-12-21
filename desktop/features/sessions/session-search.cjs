const PAGE_SIZE = 24;
const JOURNAL_LIMIT = 8;

function normalizeQuery(query) {
  return normalizeText(query).toLowerCase();
}

function normalizeText(text) {
  return text.trim().replace(/\s+/gu, ' ');
}

function titlePage(rows, query, exact, offset, limit, makeRow, titleKeys) {
  const hits = [];
  let index = offset;
  while (index < rows.length && hits.length < limit) {
    const row = rows[index];
    if (typeof row.savedTitle !== 'string') { index++; continue; }
    const title = titleKeys ? (titleKeys[index] ??= normalizeQuery(row.savedTitle)) : normalizeQuery(row.savedTitle);
    index++;
    if ((title === query) === exact && (exact || title.includes(query)))
      hits.push({ row: makeRow(row), kind: 'title' });
  }
  return { hits, offset: index, done: index === rows.length };
}

function messageSnippet(displayed, query) {
  const text = normalizeText(displayed);
  const folded = text.toLowerCase();
  let match = folded.indexOf(query);
  if (match < 0) return;
  if (folded.length !== text.length) {
    // Lowercasing can expand a character (e.g. capital dotted I).
    let offset = 0, foldedOffset = 0;
    for (const char of text) {
      foldedOffset += char.toLowerCase().length;
      if (foldedOffset > match) break;
      offset += char.length;
    }
    match = offset;
  }
  const width = 160;
  let start = Math.max(0, Math.min(match - Math.floor((width - query.length) / 2), text.length - width));
  let end = start + width;
  if (start && text.codePointAt(start - 1) > 0xffff) ++start;
  if (text.codePointAt(end - 1) > 0xffff) --end;
  return text.slice(start, end);
}

module.exports = { PAGE_SIZE, JOURNAL_LIMIT, normalizeQuery, titlePage, messageSnippet };
