// OMP may persist a sent PNG as WebP after its normal image processing.
// Convert the displayed, host-validated saved image back to sendable PNG bytes
// only when the user explicitly recalls or edits that prompt.
window.restoreSavedPromptImages = async function restoreSavedPromptImages(images) {
  if (!Array.isArray(images) || images.length > 16) throw new Error('Original attachments are unavailable.');
  const restored = [];
  for (const [index, image] of images.entries()) {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(image?.mimeType) ||
        typeof image.data !== 'string' || !image.data ||
        image.data.length > Math.ceil(8 * 1024 * 1024 / 3) * 4 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(image.data)) {
      throw new Error('An original attachment cannot be restored.');
    }
    const decoded = new Image();
    decoded.src = `data:${image.mimeType};base64,${image.data}`;
    try { await decoded.decode(); }
    catch { throw new Error('An original attachment cannot be decoded.'); }
    const width = decoded.naturalWidth, height = decoded.naturalHeight;
    if (!width || !height || width * height > 16 * 1024 * 1024) {
      throw new Error('An original attachment exceeds the image limit.');
    }
    let uri = decoded.src;
    if (image.mimeType !== 'image/png') {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('An original attachment cannot be converted.');
      context.drawImage(decoded, 0, 0);
      uri = canvas.toDataURL('image/png');
    }
    const prefix = 'data:image/png;base64,';
    if (!uri.startsWith(prefix)) throw new Error('An original attachment cannot be converted.');
    const data = uri.slice(prefix.length);
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    const bytes = data.length * 3 / 4 - padding;
    if (!bytes || bytes > 8 * 1024 * 1024) throw new Error('The restored PNG exceeds the 8 MiB limit.');
    restored.push({ name: image.mimeType === 'image/png' ? `Recalled image ${index + 1}.png` :
      `Recalled OMP ${image.mimeType.slice(6).toUpperCase()} ${index + 1}.png`,
    uri, data, width, height, bytes });
  }
  return restored;
};
