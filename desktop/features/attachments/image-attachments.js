window.createImageComposer = function createImageComposer({ onChange, enabled, onCopyImage, onCopyText }) {
  const picker = document.getElementById('png-picker');
  const attach = document.getElementById('attach-png');
  const chips = document.getElementById('draft-images');
  const status = document.getElementById('image-status');
  const preview = document.getElementById('turn-preview');
  const prompt = document.getElementById('prompt-text');
  const dialog = document.getElementById('image-dialog');
  const full = document.getElementById('image-full');
  const fullLabel = document.getElementById('image-full-label');
  const prevBtn = document.getElementById('image-prev');
  const nextBtn = document.getElementById('image-next');
  const counter = document.getElementById('image-counter');
  const copyBtn = document.getElementById('image-copy');
  const promptBar = document.getElementById('image-prompt-bar');
  const promptTextEl = document.getElementById('image-prompt-text');
  const promptCopyBtn = document.getElementById('image-prompt-copy');
  const composerSurface = document.querySelector('.composer-surface');
  const images = [];
  const attachedFiles = [];
  let gallery = [];
  let galleryIndex = -1;
  let currentLightboxImage = null;
  let revision = 0;
  let loading = 0;
  const maxAttachments = 16;
  const maxBytes = 8 * 1024 * 1024;

  const FILE_ICON_PATHS = {
    pdf: '<path d="M6 2h7l5 5v15a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/><path d="M13 2v6h6"/><path d="M8 15h8M8 19h5"/>',
    code: '<path d="M6 2h7l5 5v15a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/><path d="M13 2v6h6"/><path d="m10 13-2 2 2 2m4-4 2 2-2 2"/>',
    video: '<rect x="3" y="5" width="14" height="14" rx="2"/><path d="m17 10 4-2.5v9L17 14"/>',
    audio: '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
    data: '<path d="M8 5c-1.5 0-2 1-2 2v3c0 1-1 2-2 2 1 0 2 1 2 2v3c0 1 .5 2 2 2"/><path d="M16 5c1.5 0 2 1 2 2v3c0 1 1 2 2 2-1 0-2 1-2 2v3c0 1-.5 2-2 2"/>',
    doc: '<path d="M6 2h7l5 5v15a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/><path d="M13 2v6h6"/><path d="M8 13h8M8 17h6"/>',
    archive: '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
    spreadsheet: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18"/>',
    file: '<path d="M6 2h7l5 5v15a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/><path d="M13 2v6h6"/>',
  };

  function createFileIcon(category, badge) {
    const wrap = document.createElement('div');
    wrap.className = `file-tile-icon file-cat-${category || 'file'}`;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = FILE_ICON_PATHS[category] || FILE_ICON_PATHS.file;
    const tag = document.createElement('span');
    tag.className = 'file-tile-badge';
    tag.textContent = badge || 'FILE';
    wrap.append(svg, tag);
    return wrap;
  }

  function fileTile(file, removable) {
    const item = document.createElement('div');
    item.className = 'file-tile';
    item.setAttribute('role', 'listitem');
    item.title = file.path || file.name;
    const icon = createFileIcon(file.category, file.badge);
    const meta = document.createElement('div');
    meta.className = 'file-tile-meta';
    const nameEl = document.createElement('span');
    nameEl.className = 'file-tile-name';
    nameEl.textContent = file.name;
    meta.append(nameEl);
    const sizeText = typeof window.formatAttachmentBytes === 'function' && Number.isFinite(file.size)
      ? window.formatAttachmentBytes(file.size) : '';
    if (sizeText) {
      const sizeEl = document.createElement('span');
      sizeEl.className = 'file-tile-size';
      sizeEl.textContent = sizeText;
      meta.append(sizeEl);
    }
    item.append(icon, meta);
    if (removable) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'file-tile-remove';
      remove.textContent = '×';
      remove.title = `Remove ${file.name}`;
      remove.setAttribute('aria-label', `Remove file: ${file.name}`);
      remove.addEventListener('click', () => {
        const idx = attachedFiles.indexOf(file);
        if (idx !== -1) attachedFiles.splice(idx, 1);
        render();
      });
      item.append(remove);
    }
    return item;
  }

  const dimensions = image => Number.isSafeInteger(image.width) && Number.isSafeInteger(image.height) ?
    ` · ${image.width} × ${image.height}` : '';

  function paintLightbox(image) {
    currentLightboxImage = image;
    full.src = image.uri;
    full.alt = image.name || 'Image preview';
    fullLabel.textContent = (image.name || 'Image') + dimensions(image);
    full.classList.toggle('pixel-preview', image.width <= 32 && image.height <= 32);
    const hasNav = gallery.length > 1;
    if (prevBtn) prevBtn.hidden = !hasNav;
    if (nextBtn) nextBtn.hidden = !hasNav;
    if (counter) {
      counter.hidden = !hasNav;
      counter.textContent = hasNav ? `${galleryIndex + 1} / ${gallery.length}` : '';
    }
    if (promptBar && promptTextEl) {
      const p = typeof image.prompt === 'string' ? image.prompt.trim() : '';
      promptBar.hidden = !p;
      promptTextEl.textContent = p;
    }
  }

  async function triggerCopyCurrentImage() {
    if (!full.src || typeof onCopyImage !== 'function') return;
    await onCopyImage(full);
    if (copyBtn) {
      const span = copyBtn.querySelector('span');
      if (span) {
        span.textContent = 'Copied';
        setTimeout(() => { span.textContent = 'Copy'; }, 1200);
      }
    }
  }

  copyBtn?.addEventListener('click', () => { void triggerCopyCurrentImage(); });
  promptCopyBtn?.addEventListener('click', () => {
    const p = currentLightboxImage?.prompt?.trim();
    if (!p) return;
    onCopyText?.(p);
    promptCopyBtn.textContent = 'Copied';
    setTimeout(() => { promptCopyBtn.textContent = 'Copy prompt'; }, 1200);
  });
  dialog.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'c') {
      const sel = window.getSelection?.()?.toString();
      if (!sel) {
        event.preventDefault();
        void triggerCopyCurrentImage();
      }
    }
  });

  function stepGallery(delta) {
    if (gallery.length < 2) return;
    galleryIndex = (galleryIndex + delta + gallery.length) % gallery.length;
    paintLightbox(gallery[galleryIndex]);
  }

  function showImage(image, options = {}) {
    if (Array.isArray(options.gallery) && options.gallery.length > 1) {
      gallery = options.gallery;
      galleryIndex = Math.max(0, Math.min(options.index ?? 0, gallery.length - 1));
      paintLightbox(gallery[galleryIndex]);
    } else {
      gallery = [];
      galleryIndex = -1;
      paintLightbox(image);
    }
    if (!dialog.open) dialog.showModal();
  }

  function tile(image, removable, number) {
    const item = document.createElement('div');
    item.className = 'image-tile';
    const view = document.createElement('button');
    view.type = 'button';
    view.setAttribute('aria-label', `Open image ${number}: ${image.name} at full size`);
    const picture = document.createElement('img');
    picture.loading = 'lazy';
    picture.decoding = 'async';
    picture.src = image.uri;
    picture.alt = image.name + dimensions(image);
    if (image.width <= 32 && image.height <= 32) picture.classList.add('pixel-preview');
    picture.addEventListener('error', () => {
      view.replaceWith(document.createTextNode('Attachment unavailable.'));
    }, { once: true });
    view.append(picture);
    view.addEventListener('click', () => showImage(image));
    const label = document.createElement('span');
    label.className = 'image-tile-caption';
    const name = document.createElement('span');
    name.className = 'image-tile-name';
    name.textContent = `${number}. ${image.name}`;
    label.append(name);
    if (Number.isSafeInteger(image.width) && Number.isSafeInteger(image.height)) {
      const size = document.createElement('span');
      size.className = 'image-tile-dims';
      size.textContent = `${image.width} × ${image.height}`;
      label.append(size);
    }
    item.append(view, label);
    if (removable) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove image ${number}: ${image.name}`);
      remove.addEventListener('click', () => {
        images.splice(images.indexOf(image), 1);
        render();
      });
      item.append(remove);
    }
    return item;
  }

  function render() {
    chips.replaceChildren(
      ...images.map((image, index) => tile(image, true, index + 1)),
      ...attachedFiles.map(file => fileTile(file, true)),
    );
    status.className = '';
    const total = images.length + attachedFiles.length;
    if (!total) status.textContent = '';
    else if (images.length && !attachedFiles.length) {
      status.textContent = `${images.length} PNG attachment${images.length === 1 ? '' : 's'} ready to send.`;
    } else if (!images.length && attachedFiles.length) {
      status.textContent = `${attachedFiles.length} file attachment${attachedFiles.length === 1 ? '' : 's'} ready to send.`;
    } else {
      status.textContent = `${total} attachments ready to send (${images.length} image${images.length === 1 ? '' : 's'}, ${attachedFiles.length} file${attachedFiles.length === 1 ? '' : 's'}).`;
    }
    onChange();
  }

  async function rasterizeToPng(file, current) {
    const uri = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    if (current !== revision || typeof uri !== 'string') return null;
    const decoded = new Image();
    decoded.src = uri;
    await decoded.decode();
    if (current !== revision) return null;
    if (!decoded.naturalWidth || !decoded.naturalHeight || decoded.naturalWidth * decoded.naturalHeight > 16 * 1024 * 1024) {
      throw new Error('Image dimensions exceed the 16 megapixel limit.');
    }
    if (uri.startsWith('data:image/png;base64,')) {
      return {
        name: file.name || 'pasted.png',
        uri,
        data: uri.slice('data:image/png;base64,'.length),
        width: decoded.naturalWidth,
        height: decoded.naturalHeight,
        bytes: file.size,
      };
    }
    const canvas = document.createElement('canvas');
    canvas.width = decoded.naturalWidth;
    canvas.height = decoded.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not convert image.');
    ctx.drawImage(decoded, 0, 0);
    const pngUri = canvas.toDataURL('image/png');
    if (!pngUri.startsWith('data:image/png;base64,')) throw new Error('Could not convert image.');
    const pngData = pngUri.slice('data:image/png;base64,'.length);
    return {
      name: file.name || 'image.png',
      uri: pngUri,
      data: pngData,
      width: decoded.naturalWidth,
      height: decoded.naturalHeight,
      bytes: Math.ceil(pngData.length * 3 / 4),
    };
  }

  async function addFiles(files) {
    if (!enabled()) {
      status.className = 'error';
      status.textContent = 'Connect to a chat before attaching files.';
      return;
    }
    if (!files.length) return;
    const current = revision;
    loading++;
    status.className = '';
    status.textContent = 'Preparing attachment…';
    onChange();
    for (const file of files) {
      if (images.length + attachedFiles.length >= maxAttachments) {
        status.className = 'error';
        status.textContent = `Attach at most ${maxAttachments} files.`;
        break;
      }
      const meta = typeof window.classifyAttachmentFile === 'function'
        ? window.classifyAttachmentFile(file.name, file.type)
        : { category: file.type === 'image/png' ? 'image' : 'file', badge: 'FILE', ext: '' };
      if (meta.category === 'image') {
        if (file.size > maxBytes || !file.size) {
          status.className = 'error';
          status.textContent = 'Choose an image no larger than 8 MiB.';
          continue;
        }
        try {
          const prepared = await rasterizeToPng(file, current);
          if (!prepared || current !== revision) return;
          if (images.length + attachedFiles.length >= maxAttachments) {
            status.className = 'error';
            status.textContent = `Attach at most ${maxAttachments} files.`;
            break;
          }
          images.push(prepared);
          render();
        } catch {
          if (current !== revision) return;
          status.className = 'error';
          status.textContent = 'Could not decode this image. Nothing was attached.';
        }
      } else {
        const localPath = typeof window.ompDesktop?.getPathForFile === 'function'
          ? window.ompDesktop.getPathForFile(file) : (typeof file.path === 'string' ? file.path : '');
        const entry = {
          kind: 'file',
          name: file.name || (localPath ? localPath.split(/[\\/]/).pop() : 'file'),
          path: localPath || '',
          size: Number.isFinite(file.size) ? file.size : null,
          type: file.type || '',
          category: meta.category,
          badge: meta.badge,
          ext: meta.ext,
        };
        if (attachedFiles.some(existing => existing.path && entry.path && existing.path === entry.path)) continue;
        attachedFiles.push(entry);
        render();
      }
    }
    if (current === revision) {
      loading--;
      if (!loading && status.textContent === 'Preparing attachment…') render();
      onChange();
    }
  }

  attach.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => { void addFiles([...picker.files]); picker.value = ''; });

  // Flicker-free drag-and-drop highlight on the composer and chat pane.
  let dragDepth = 0;
  const hasDraggedFiles = event => Boolean(event.dataTransfer?.types && [...event.dataTransfer.types].includes('Files'));
  function setDropActive(active) {
    composerSurface?.classList.toggle('drop-active', Boolean(active && enabled()));
  }
  function resetDrag() {
    dragDepth = 0;
    setDropActive(false);
  }
  const dropTargets = [preview, composerSurface].filter(Boolean);
  for (const zone of dropTargets) {
    zone.addEventListener('dragenter', event => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      dragDepth++;
      setDropActive(true);
    });
    zone.addEventListener('dragover', event => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = enabled() ? 'copy' : 'none';
      setDropActive(true);
    });
    zone.addEventListener('dragleave', event => {
      if (!hasDraggedFiles(event)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setDropActive(false);
    });
    zone.addEventListener('drop', event => {
      if (!event.dataTransfer?.files?.length) { resetDrag(); return; }
      event.preventDefault();
      event.stopPropagation();
      resetDrag();
      void addFiles([...event.dataTransfer.files]);
    });
  }
  window.addEventListener('dragover', event => {
    if (hasDraggedFiles(event)) event.preventDefault();
  });
  window.addEventListener('drop', event => {
    if (hasDraggedFiles(event)) {
      event.preventDefault();
      resetDrag();
    }
  });
  window.addEventListener('dragend', resetDrag);
  window.addEventListener('blur', resetDrag);
  prompt.addEventListener('paste', event => {
    if (!event.clipboardData?.files.length) return;
    event.preventDefault();
    void addFiles([...event.clipboardData.files]);
  });
  document.getElementById('close-image').addEventListener('click', () => dialog.close());
  prevBtn?.addEventListener('click', () => stepGallery(-1));
  nextBtn?.addEventListener('click', () => stepGallery(1));
  dialog.addEventListener('keydown', event => {
    if (gallery.length < 2) return;
    if (event.key === 'ArrowLeft') { event.preventDefault(); stepGallery(-1); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); stepGallery(1); }
  });
  let wheelLock = 0;
  dialog.addEventListener('wheel', event => {
    if (gallery.length < 2) return;
    const now = performance.now();
    if (now - wheelLock < 180) return;
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (Math.abs(delta) < 8) return;
    event.preventDefault();
    wheelLock = now;
    stepGallery(delta > 0 ? 1 : -1);
  }, { passive: false });
  dialog.addEventListener('close', () => {
    if (!dialog.open) {
      full.removeAttribute('src');
      gallery = [];
      galleryIndex = -1;
    }
  });

  return {
    showImage,
    busy: () => loading > 0,
    count: () => images.length + attachedFiles.length,
    payload: snapshot => snapshot.map(image => ({ type: 'image', mimeType: 'image/png', data: image.data })),
    snapshot: () => images.slice(),
    filesSnapshot: () => attachedFiles.slice(),
    renderSent: (container, sent) => {
      const gallery = document.createElement('div');
      gallery.className = sent.length > 1 ? 'image-gallery is-grid' : 'image-gallery';
      if (sent.length > 1) {
        gallery.dataset.count = String(sent.length);
        if (sent.length > 6) gallery.classList.add('is-many');
      }
      gallery.append(...sent.map((image, index) => tile(image, false, index + 1)));
      container.append(gallery);
    },
    renderSentFiles: (container, sentFiles) => {
      if (!Array.isArray(sentFiles) || !sentFiles.length) return;
      const gallery = document.createElement('div');
      gallery.className = 'file-gallery';
      gallery.append(...sentFiles.map(file => fileTile(file, false)));
      container.append(gallery);
    },
    replace: (replacement, fileReplacement = []) => {
      loading = 0;
      revision++;
      images.splice(0, images.length, ...replacement);
      attachedFiles.splice(0, attachedFiles.length, ...fileReplacement);
      if (dialog.open) dialog.close();
      render();
    },
    setEnabled: active => { attach.disabled = !active; if (!active) resetDrag(); },
  };
};
