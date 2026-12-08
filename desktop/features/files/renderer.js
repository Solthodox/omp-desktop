window.createFilesView = function createFilesView({ projectFiles, openGeneratedHtml, icon, text, onUnavailable }) {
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
  const icons = { directory: 'folder', symlink: 'symlink', parent: 'parent', file: 'file', unsupported: 'file' };
  let scope, revision = 0, needsRefresh = true, directory = '';

  function clearPreview() {
    preview.hidden = fileText.hidden = fileImage.hidden = fileNote.hidden = true;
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
    button.append(icon(icons[kind]), text('entry-name', label));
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
    } catch {
      if (current === revision) {
        status.className = 'error';
        status.textContent = 'Could not browse this project. Try again.';
      }
    } finally {
      if (current === revision) refresh.disabled = false;
    }
  }

  function showText(source, relative) {
    fileText.replaceChildren();
    const markdown = /\.(?:md|markdown)$/i.test(relative);
    const links = markdown ? /\[([^\]\n]+)\]\((file:\/\/\/[^)\s]+\.html?(?:#[^)\s]*)?)\)/gi : /$^/g;
    let offset = 0;
    for (const match of source.matchAll(links)) {
      fileText.append(document.createTextNode(source.slice(offset, match.index)));
      const link = document.createElement('a');
      link.href = '#';
      link.className = 'project-html-link';
      link.textContent = match[1];
      link.addEventListener('click', async event => {
        event.preventDefault();
        if (!scope || !openGeneratedHtml) return;
        try {
          const result = await openGeneratedHtml({ ...scope, target: match[2] });
          if (result?.status !== 'ready') {
            status.className = 'error';
            status.textContent = result?.message || 'This generated page is unavailable.';
          }
        } catch {
          status.className = 'error';
          status.textContent = 'This generated page is unavailable.';
        }
      });
      fileText.append(link);
      offset = match.index + match[0].length;
    }
    fileText.append(document.createTextNode(source.slice(offset)));
  }

  async function previewFile(relative) {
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
      fileName.textContent = relative;
      if (result.status === 'unsupported') {
        fileNote.hidden = false;
        fileNote.textContent = result.message;
        status.textContent = 'Preview unavailable for this file.';
      } else if (result.kind === 'text') {
        fileText.hidden = false;
        showText(result.text, relative);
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
  };
};
