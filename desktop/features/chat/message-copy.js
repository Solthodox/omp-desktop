window.createChatCopyButton = function createChatCopyButton(text, label) {
  const button = document.createElement('button');
  const status = document.getElementById('clipboard-status');
  button.type = 'button';
  button.className = `chat-copy chat-copy-${label}`;
  const defaultLabel = label === 'reply' ? 'Copy reply' : 'Copy code';
  const copiedLabel = label === 'reply' ? 'Copied reply' : 'Copied code';
  button.ariaLabel = button.title = defaultLabel;
  button.append(explorerIcon('copy'));
  const icon = button.querySelector('use');
  let pending = false, resetTimer;
  button.addEventListener('click', async () => {
    if (pending) return;
    pending = true;
    status.textContent = '';
    try {
      const result = await window.ompDesktop.copyChatText(text);
      if (result.status === 'done') {
        status.textContent = `Copied ${label}.`;
        clearTimeout(resetTimer);
        button.dataset.copied = 'true';
        button.ariaLabel = button.title = copiedLabel;
        icon?.setAttribute('href', '#i-check');
        resetTimer = setTimeout(() => {
          delete button.dataset.copied;
          button.ariaLabel = button.title = defaultLabel;
          icon?.setAttribute('href', '#i-copy');
        }, 1400);
      } else {
        status.textContent = 'Could not copy text.';
      }
    } catch {
      status.textContent = 'Could not copy text.';
    } finally { pending = false; }
  });
  return button;
};
