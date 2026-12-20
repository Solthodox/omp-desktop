window.createFilesView = function createFilesView({ projectFiles, openGeneratedHtml, icon, text, onUnavailable, onReturnToDiff }) {
  const heading = document.getElementById('files-heading');
  const refresh = document.getElementById('refresh-files');
  const status = document.getElementById('files-status');
  const location = document.getElementById('files-location');
  const list = document.getElementById('files-list');
  const preview = document.getElementById('file-preview');
  const fileName = document.getElementById('file-name');
  const fileText = document.getElementById('file-text');
  const fileImage = document.getElementById('file-image');
  const fileNote = document.getElementById('file-note');
  const panel = document.getElementById('files-panel');
  const searchTools = document.getElementById('file-search-tools');
  const search = document.getElementById('file-search');
  const searchStatus = document.getElementById('file-search-status');
  const previousLines = document.getElementById('file-previous-lines');
  const nextLines = document.getElementById('file-next-lines');
  const previousMatch = document.getElementById('file-find-prev');
  const nextMatch = document.getElementById('file-find-next');
  const returnToDiff = document.getElementById('file-back-to-changes');
  const PAGE_LINES = 1000;
  let sourceLines = [], textPath, targetLine, firstLine = 0, matches = [], matchIndex = -1;
  const icons = { directory: 'folder', symlink: 'symlink', parent: 'parent', file: 'file', unsupported: 'file' };
  let scope, revision = 0, needsRefresh = true, directory = '';

  function clearPreview() {
    preview.hidden = fileText.hidden = fileImage.hidden = fileNote.hidden = searchTools.hidden = returnToDiff.hidden = true;
    delete panel.dataset.reading;
    sourceLines = [];
    search.value = '';
    firstLine = 0;
    matches = [];
    matchIndex = -1;
    targetLine = undefined;
    fileName.textContent = fileText.textContent = fileNote.textContent = '';
    fileImage.removeAttribute('src');
    fileImage.alt = '';
    fileImage.classList.remove('pixel-preview');
  }

  function clearView() {
    clearPreview();
    directory = '';
    list.replaceChildren();
    location.hidden = true;
    location.textContent = '';
  }

  function fileButton(kind, label, path) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.path = path;
    if (kind === 'file') button.append(window.filePresentation.icon(document, label));
    else button.append(icon(icons[kind]));
    button.append(text('entry-name', label));
    button.title = kind === 'parent' ? `Parent directory: ${path || '.'}` : `${path} (${kind})`;
    button.setAttribute('aria-label', button.title);
    button.addEventListener('click', () => kind === 'directory' || kind === 'parent' ? load(path) : previewFile(path));
    item.append(button);
    list.append(item);
  }

  function showError(result) {
    if (result.status === 'unavailable' && scope.handle) onUnavailable();
    status.className = 'error';
    status.textContent = result.message;
  }

  async function load(relative) {
    if (!scope) return;
    const current = ++revision;
    refresh.disabled = true;
    needsRefresh = false;
    status.className = '';
    status.textContent = 'Reading project files…';
    const navigating = list.contains(document.activeElement);
    const previous = directory;
    clearView();
    try {
      const result = await projectFiles({ ...scope, relative, action: 'list' });
      if (current !== revision) return;
      if (result.status !== 'ready') { showError(result); return; }
      directory = result.relative;
      location.hidden = false;
      location.textContent = `Project: ${result.root}${directory ? ` / ${directory}` : ''}`;
      status.textContent = result.entries.length ?
        `${result.entries.length} ${result.entries.length === 1 ? 'entry' : 'entries'}. Select a directory or file.` : 'This directory is empty.';
      if (directory) {
        const parent = directory.split('/').slice(0, -1).join('/');
        fileButton('parent', 'Parent directory', parent);
      }
      for (const entry of result.entries) {
        const itemPath = directory ? `${directory}/${entry.name}` : entry.name;
        fileButton(entry.kind, entry.name, itemPath);
      }
      if (navigating && document.activeElement === document.body) {
        const back = list.querySelector(`[data-path="${CSS.escape(previous)}"]`);
        (back || list.querySelector('button') || refresh).focus();
      }
      return true;
    } catch {
      if (current === revision) {
        status.className = 'error';
        status.textContent = 'Could not browse this project. Try again.';
      }
    } finally {
      if (current === revision) refresh.disabled = false;
    }
  }

  function appendText(container, source, relative) {
    const current = revision;
    const markdown = /\.(?:md|markdown)$/i.test(relative);
    const links = markdown ? /\[([^\]\n]+)\]\((file:\/\/\/[^)\s]+\.html?(?:#[^)\s]*)?)\)/gi : /$^/g;
    let offset = 0;
    for (const match of source.matchAll(links)) {
      container.append(document.createTextNode(source.slice(offset, match.index)));
      const link = document.createElement('a');
      link.href = '#';
      link.className = 'project-html-link';
      link.textContent = match[1];
      link.addEventListener('click', async event => {
        event.preventDefault();
        if (!scope || !openGeneratedHtml) return;
        try {
          const result = await openGeneratedHtml({ ...scope, target: match[2] });
          if (current === revision && result?.status !== 'ready') {
            status.className = 'error';
            status.textContent = result?.message || 'This generated page is unavailable.';
          }
        } catch {
          if (current !== revision) return;
          status.className = 'error';
          status.textContent = 'This generated page is unavailable.';
        }
      });
      container.append(link);
      offset = match.index + match[0].length;
    }
    container.append(document.createTextNode(source.slice(offset)));
  }

  function paintLines() {
    const fragment = document.createDocumentFragment();
    const language = window.filePresentation.classify(textPath).language;
    const syntaxState = {};
    for (let index = 0; index < firstLine; index++)
      window.filePresentation.tokenizeLine(sourceLines[index], language, syntaxState);
    for (let index = firstLine; index < Math.min(sourceLines.length, firstLine + PAGE_LINES); index++) {
      const row = document.createElement('span');
      row.className = 'file-source-line';
      row.dataset.line = String(index + 1);
      row.classList.toggle('file-line-target', targetLine === index);
      row.classList.toggle('file-line-match', matches[matchIndex] === index);
      const number = text('diff-line-no', '');
      number.dataset.number = String(index + 1);
      number.setAttribute('aria-hidden', 'true');
      const content = document.createElement('span');
      if (language === 'markdown') appendText(content, sourceLines[index], textPath);
      else for (const token of window.filePresentation.tokenizeLine(sourceLines[index], language, syntaxState)) {
        if (!token.kind) content.append(document.createTextNode(token.text));
        else {
          const span = document.createElement('span');
          span.className = `syntax-${token.kind}`;
          span.textContent = token.text;
          content.append(span);
        }
      }
      content.append('\n');
      row.append(number, content);
      fragment.append(row);
    }
    fileText.replaceChildren(fragment);
    previousLines.hidden = nextLines.hidden = sourceLines.length <= PAGE_LINES;
    previousLines.disabled = firstLine === 0;
    nextLines.disabled = firstLine + PAGE_LINES >= sourceLines.length;
    previousMatch.disabled = nextMatch.disabled = matches.length === 0;
    searchStatus.textContent = search.value ? matches.length ? (matchIndex + 1) + ' of ' + matches.length + ' matching lines' : 'No matching lines' :
      sourceLines.length > PAGE_LINES ? (firstLine + 1) + '–' + Math.min(sourceLines.length, firstLine + PAGE_LINES) + ' of ' + sourceLines.length : '';
  }

  function scrollToLine(index) {
    if (index < 0 || index >= sourceLines.length) return;
    firstLine = Math.floor(index / PAGE_LINES) * PAGE_LINES;
    paintLines();
    const row = fileText.querySelector('[data-line="' + (index + 1) + '"]');
    if (row) fileText.scrollTop += row.getBoundingClientRect().top - fileText.getBoundingClientRect().top;
  }

  function searchFile() {
    const query = search.value.toLocaleLowerCase();
    matches = [];
    if (query) sourceLines.forEach((line, index) => { if (line.toLocaleLowerCase().includes(query)) matches.push(index); });
    matchIndex = matches.length ? 0 : -1;
    if (matches.length) scrollToLine(matches[0]);
    else paintLines();
  }

  function stepMatch(delta) {
    if (!matches.length) return;
    matchIndex = (matchIndex + delta + matches.length) % matches.length;
    scrollToLine(matches[matchIndex]);
  }

  search.addEventListener('input', searchFile);
  search.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); stepMatch(event.shiftKey ? -1 : 1); }
  });
  previousMatch.addEventListener('click', () => stepMatch(-1));
  nextMatch.addEventListener('click', () => stepMatch(1));
  previousLines.addEventListener('click', () => scrollToLine(firstLine - PAGE_LINES));
  nextLines.addEventListener('click', () => scrollToLine(firstLine + PAGE_LINES));
  returnToDiff.addEventListener('click', () => onReturnToDiff());
  document.getElementById('files-back').addEventListener('click', () => {
    delete panel.dataset.reading;
    (list.querySelector('[aria-current]') || list.querySelector('button') || refresh).focus();
  });

  async function previewFile(relative, { line, fromDiff = false } = {}) {
    if (!scope) return;
    const current = ++revision;
    refresh.disabled = true;
    status.className = '';
    status.textContent = 'Reading file preview…';
    clearPreview();
    list.querySelector('[aria-current]')?.removeAttribute('aria-current');
    list.querySelector(`[data-path="${CSS.escape(relative)}"]`)?.setAttribute('aria-current', 'true');
    try {
      const result = await projectFiles({ ...scope, relative, action: 'preview' });
      if (current !== revision) return;
      if (result.status !== 'ready' && result.status !== 'unsupported') { showError(result); return; }
      preview.hidden = false;
      panel.dataset.reading = 'true';
      returnToDiff.hidden = !fromDiff;
      fileName.textContent = relative;
      if (panel.checkVisibility()) fileName.focus({ preventScroll: true });
      if (result.status === 'unsupported') {
        fileNote.hidden = false;
        fileNote.textContent = result.message;
        status.textContent = 'Preview unavailable for this file.';
      } else if (result.kind === 'text') {
        fileText.hidden = false;
        textPath = relative;
        sourceLines = result.text.split('\n');
        if (sourceLines.length > 1 && sourceLines.at(-1) === '') sourceLines.pop();
        targetLine = Number.isSafeInteger(line) && line > 0 && line <= sourceLines.length ? line - 1 : undefined;
        searchTools.hidden = false;
        if (targetLine !== undefined) scrollToLine(targetLine);
        else { paintLines(); fileText.scrollTop = 0; }
        status.textContent = 'Read-only text preview.';
      } else {
        fileImage.alt = `Preview of ${relative}`;
        fileImage.src = `data:${result.mime};base64,${result.data}`;
        // decode() belongs to this image request, unlike an event handler on
        // the reused element. Keep pixels hidden until that revision is ready.
        try {
          await fileImage.decode();
        } catch {
          if (current !== revision) return;
          clearPreview();
          status.className = 'error';
          status.textContent = 'Could not decode this image.';
          return;
        }
        if (current !== revision) return;
        fileImage.classList.toggle('pixel-preview', fileImage.naturalWidth <= 32 && fileImage.naturalHeight <= 32);
        fileImage.hidden = false;
        status.textContent = `Read-only image preview: ${fileImage.naturalWidth} × ${fileImage.naturalHeight}.`;
      }
    } catch {
      if (current === revision) {
        status.className = 'error';
        status.textContent = 'Could not preview this file. Try again.';
      }
    } finally {
      if (current === revision) refresh.disabled = false;
    }
  }

  refresh.addEventListener('click', () => { if (!refresh.disabled) void load(directory); });
  return {
    setScope(next, available) {
      ++revision;
      scope = available ? next : undefined;
      needsRefresh = true;
      refresh.disabled = !available;
      clearView();
      const chat = 'handle' in next;
      heading.textContent = chat ? 'Files · selected chat' : 'Files · selected project';
      status.className = '';
      status.textContent = chat && !next.handle ? 'Files unavailable until the selected chat’s project is verified.' :
        available ? 'Refresh to browse files.' : 'Project unavailable.';
    },
    show() { if (needsRefresh) void load(''); },
    openDirectory(relative) {
      if (scope) void load(relative);
    },
    preview: previewFile,
    async openFile(relative, options) {
      const parent = relative.split('/').slice(0, -1).join('/');
      if ((directory === parent && !location.hidden) || await load(parent)) return previewFile(relative, options);
    },
  };
};
