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
  const images = [];
  let gallery = [];
  let galleryIndex = -1;
  let currentLightboxImage = null;
  let revision = 0;
  let loading = 0;
  const maxImages = 16;
  const maxBytes = 8 * 1024 * 1024;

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
    label.textContent = `${number}. ${image.name}${dimensions(image)}`;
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
    chips.replaceChildren(...images.map((image, index) => tile(image, true, index + 1)));
    status.className = '';
    status.textContent = images.length ? `${images.length} PNG attachment${images.length === 1 ? '' : 's'} ready to send.` : '';
    onChange();
  }

  async function addFiles(files) {
    if (!enabled()) {
      status.className = 'error';
      status.textContent = 'Connect to a chat before attaching an image.';
      return;
    }
    if (!files.length) return;
    const current = revision;
    loading++;
    status.className = '';
    status.textContent = 'Preparing PNG attachment…';
    onChange();
    for (const file of files) {
      if (images.length >= maxImages) {
        status.className = 'error';
        status.textContent = `Attach at most ${maxImages} PNG images.`;
        break;
      }
      if ((file.type && file.type !== 'image/png') ||
          (!file.name.toLowerCase().endsWith('.png') && file.type !== 'image/png') ||
          file.size > maxBytes || !file.size) {
        status.className = 'error';
        status.textContent = 'Choose a PNG image no larger than 8 MiB.';
        continue;
      }
      try {
        const uri = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        if (current !== revision) return;
        if (typeof uri !== 'string' || !uri.startsWith('data:image/png;base64,')) throw new Error();
        const decoded = new Image();
        decoded.src = uri;
        await decoded.decode();
        if (current !== revision) return;
        if (decoded.naturalWidth * decoded.naturalHeight > 16 * 1024 * 1024) throw new Error();
        if (images.length >= maxImages) {
          status.className = 'error';
          status.textContent = 'Attach at most four PNG images.';
          break;
        }
        images.push({ name: file.name || 'pasted.png', uri, data: uri.slice('data:image/png;base64,'.length),
          width: decoded.naturalWidth, height: decoded.naturalHeight, bytes: file.size });
        render();
      } catch {
        if (current !== revision) return;
        status.className = 'error';
        status.textContent = 'Could not decode this PNG. Nothing was attached.';
      }
    }
    if (current === revision) {
      loading--;
      if (!loading && status.textContent === 'Preparing PNG attachment…') render();
      onChange();
    }
  }

  attach.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => { void addFiles([...picker.files]); picker.value = ''; });
  preview.addEventListener('dragover', event => {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
  });
  preview.addEventListener('drop', event => {
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    void addFiles([...event.dataTransfer.files]);
  });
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
    count: () => images.length,
    payload: snapshot => snapshot.map(image => ({ type: 'image', mimeType: 'image/png', data: image.data })),
    snapshot: () => images.slice(),
    renderSent: (container, sent) => {
      const gallery = document.createElement('div');
      gallery.className = 'image-gallery';
      gallery.append(...sent.map((image, index) => tile(image, false, index + 1)));
      container.append(gallery);
    },
    replace: replacement => {
      loading = 0;
      revision++;
      images.splice(0, images.length, ...replacement);
      if (dialog.open) dialog.close();
      render();
    },
    setEnabled: active => { attach.disabled = !active; },
  };
};
