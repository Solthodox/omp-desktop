window.createChatCopyButton = function createChatCopyButton(text, label) {
  const button = document.createElement('button');
  const status = document.getElementById('clipboard-status');
  button.type = 'button';
  button.className = `chat-copy chat-copy-${label}`;
  if (label === 'reply') {
    button.ariaLabel = button.title = 'Copy reply';
    button.append(explorerIcon('copy'));
  } else button.textContent = 'Copy code';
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
        if (label !== 'reply') button.textContent = 'Copied';
        resetTimer = setTimeout(() => {
          delete button.dataset.copied;
          if (label !== 'reply') button.textContent = 'Copy code';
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
