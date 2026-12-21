window.createFilesView = function createFilesView({ projectFiles, openGeneratedHtml, icon, text, onUnavailable, onReturnToDiff }) {
  const heading = document.getElementById('files-heading');
  const refresh = document.getElementById('refresh-files');
  const status = document.getElementById('files-status');
  const location = document.getElementById('files-location');
  const list = document.getElementById('files-list');
  const treeToggle = document.getElementById('files-toggle-tree');
  const preview = document.getElementById('file-preview');
  const fileName = document.getElementById('file-name');
  const fileText = document.getElementById('file-text');
  const fileMarkdown = document.getElementById('file-markdown');
  const toggleRaw = document.getElementById('file-toggle-raw');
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
  let sourceLines = [], sourceTokens, plainFallback = false, markdownReady = false, targetLine, firstLine = 0, matches = [], matchIndex = -1;
  const icons = { directory: 'folder', symlink: 'symlink', parent: 'parent', file: 'file', unsupported: 'file' };
  let scope, revision = 0, needsRefresh = true, directory = '';
  let treeCollapsed = false;

  function syncTreeDisclosure() {
    const hasPreview = !preview.hidden;
    treeToggle.hidden = !hasPreview;
    if (hasPreview && treeCollapsed) panel.dataset.treeCollapsed = 'true';
    else delete panel.dataset.treeCollapsed;
    // Let CSS decide split vs drill-down. The actual list visibility reflects
    // both the available rail width and the user's explicit disclosure.
    const expanded = !hasPreview || getComputedStyle(list).display !== 'none';
    if (treeToggle.getAttribute('aria-expanded') !== String(expanded)) {
      treeToggle.setAttribute('aria-expanded', String(expanded));
      treeToggle.title = expanded ? 'Collapse directory tree' : 'Expand directory tree';
      treeToggle.setAttribute('aria-label', treeToggle.title);
    }
  }

  function showTree(expanded) {
    if (preview.hidden) return;
    treeCollapsed = !expanded;
    if (expanded) delete panel.dataset.reading;
    else panel.dataset.reading = 'true';
    // Disclosure changes layout only. Keep the existing list, file, scroll
    // container, active match, and any in-flight request intact.
    syncTreeDisclosure();
  }
  treeToggle.addEventListener('click', () => showTree(getComputedStyle(list).display === 'none'));

  function clearPreview() {
    preview.hidden = fileText.hidden = fileImage.hidden = fileNote.hidden = searchTools.hidden = returnToDiff.hidden = true;
    delete panel.dataset.reading;
    syncTreeDisclosure();
    sourceLines = [];
    sourceTokens = undefined;
    plainFallback = false;
    markdownReady = false;
    fileMarkdown.hidden = toggleRaw.hidden = true;
    fileMarkdown.replaceChildren();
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
    return item;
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
      const fragment = document.createDocumentFragment();
      if (directory) {
        const parent = directory.split('/').slice(0, -1).join('/');
        fragment.append(fileButton('parent', 'Parent directory', parent));
      }
      for (const entry of result.entries) {
        const itemPath = directory ? `${directory}/${entry.name}` : entry.name;
        fragment.append(fileButton(entry.kind, entry.name, itemPath));
      }
      list.append(fragment);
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

  function appendTokens(container, tokens) {
    for (const token of tokens) {
      if (!token.kind) container.append(document.createTextNode(token.text));
      else {
        const span = document.createElement('span');
        span.className = 'syntax-' + token.kind;
        span.textContent = token.text;
        container.append(span);
      }
    }
  }

  function highlightedTokens(source, language) {
    try { return window.ompFileSyntax?.tokenize(source, language); }
    catch { return null; }
  }

  function fenceHighlighter() {
    let remaining = 8000;
    return (element, code, language) => {
      if (!remaining || !language) return;
      const lines = highlightedTokens(code, language);
      if (!lines) return;
      const cost = lines.reduce((total, line) => total + line.length + 1, 0);
      if (cost > remaining) { remaining = 0; return; }
      remaining -= cost;
      const fragment = document.createDocumentFragment();
      for (const [i, tokens] of lines.entries()) {
        if (i) fragment.append('\n');
        appendTokens(fragment, tokens);
      }
      element.replaceChildren(fragment);
    };
  }

  function showTextMode(useMarkdown) {
    useMarkdown = useMarkdown && markdownReady;
    fileMarkdown.hidden = !useMarkdown;
    fileText.hidden = useMarkdown;
    toggleRaw.textContent = useMarkdown ? 'Show raw Markdown' : 'Show Markdown preview';
    // Find is always available. Searching source exposes the numbered Raw
    // view, rather than suggesting markup hidden by Preview is not in the file.
    if (useMarkdown) {
      previousLines.hidden = nextLines.hidden = true;
      previousMatch.disabled = nextMatch.disabled = true;
      searchStatus.textContent = '';
    } else if (!fileText.firstChild) paintLines();
    else updateTextControls();
    status.className = '';
    status.textContent = useMarkdown ? 'Read-only Markdown preview.' : plainFallback ?
      'Read-only text preview. Syntax highlighting is not available for this file.' : 'Read-only text preview.';
  }

  toggleRaw.addEventListener('click', () => showTextMode(fileMarkdown.hidden));

  async function openLocalHtml(target, current) {
    if (current !== revision || !scope || !openGeneratedHtml) return;
    try {
      const result = await openGeneratedHtml({ ...scope, target });
      if (current === revision && result?.status !== 'ready') showError({
        status: result?.status,
        message: result?.message || 'This generated page is unavailable.',
      });
    } catch {
      if (current !== revision) return;
      status.className = 'error';
      status.textContent = 'This generated page is unavailable.';
    }
  }

  function paintLines() {
    const fragment = document.createDocumentFragment();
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
      appendTokens(content, sourceTokens?.[index] || [{ text: sourceLines[index] }]);
      content.append('\n');
      row.append(number, content);
      fragment.append(row);
    }
    fileText.replaceChildren(fragment);
    updateTextControls();
  }

  function updateTextControls() {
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
    if (query && !fileMarkdown.hidden) showTextMode(false);
    if (fileText.hidden) return;
    if (query) sourceLines.forEach((line, index) => { if (line.toLocaleLowerCase().includes(query)) matches.push(index); });
    matchIndex = matches.length ? 0 : -1;
    if (matches.length) scrollToLine(matches[0]);
    else paintLines();
  }

  function stepMatch(delta) {
    if (!matches.length) return;
    if (fileText.hidden) showTextMode(false);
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
    showTree(true);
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
      syncTreeDisclosure();
      returnToDiff.hidden = !fromDiff;
      fileName.textContent = relative;
      if (panel.checkVisibility()) fileName.focus({ preventScroll: true });
      if (result.status === 'unsupported') {
        fileNote.hidden = false;
        fileNote.textContent = result.message;
        status.textContent = 'Preview unavailable for this file.';
      } else if (result.kind === 'text') {
        sourceLines = result.text.split('\n');
        if (sourceLines.length > 1 && sourceLines.at(-1) === '') sourceLines.pop();
        targetLine = Number.isSafeInteger(line) && line > 0 && line <= sourceLines.length ? line - 1 : undefined;
        sourceTokens = highlightedTokens(result.text, relative);
        plainFallback = !sourceTokens && Boolean(window.ompFileSyntax?.languageFor(relative));
        const markdown = /\.(?:md|markdown|mdown|mkd|mdx)$/i.test(relative);
        if (markdown) {
          const fragment = window.ompFileMarkdown?.render(result.text, {
            sourcePath: relative,
            highlightCode: fenceHighlighter(),
            openProjectHtml: target => void openLocalHtml(target, current),
            openProjectPath: (target, { directory } = {}) => {
              if (current !== revision || !scope) return;
              if (directory) void load(target);
              else void openFile(target);
            },
          });
          if (fragment) {
            fileMarkdown.replaceChildren(fragment);
            markdownReady = true;
          }
        }
        toggleRaw.hidden = !markdownReady;
        searchTools.hidden = false;
        showTextMode(targetLine === undefined);
        fileText.scrollTop = fileText.scrollLeft = fileMarkdown.scrollTop = fileMarkdown.scrollLeft = 0;
        if (targetLine !== undefined) scrollToLine(targetLine);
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

  async function openFile(relative, options) {
    const parent = relative.split('/').slice(0, -1).join('/');
    if ((directory === parent && !location.hidden) || await load(parent)) return previewFile(relative, options);
  }

  refresh.addEventListener('click', () => { if (!refresh.disabled) void load(directory); });
  return {
    setScope(next, available) {
      ++revision;
      scope = available ? next : undefined;
      needsRefresh = true;
      treeCollapsed = false;
      refresh.disabled = !available;
      clearView();
      const chat = 'handle' in next;
      heading.textContent = chat ? 'Files · selected chat' : 'Files · selected project';
      status.className = '';
      status.textContent = chat && !next.handle ? 'Files unavailable until the selected chat’s project is verified.' :
        available ? 'Refresh to browse files.' : 'Project unavailable.';
    },
    show() {
      if (needsRefresh) void load('');
      // The workspace rail calls show() on tab activation and resize.
      else syncTreeDisclosure();
    },
    openDirectory(relative) {
      if (scope) void load(relative);
    },
    preview: previewFile,
    openFile,
  };
};
