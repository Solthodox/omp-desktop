window.createChatCopyButton = function createChatCopyButton(text, label) {
  const button = document.createElement('button');
  const status = document.getElementById('clipboard-status');
  button.type = 'button';
  button.className = `chat-copy chat-copy-${label}`;
  if (label === 'reply') {
    button.ariaLabel = button.title = 'Copy reply';
    button.append(explorerIcon('copy'));
  } else button.textContent = 'Copy code';
  let pending = false;
  button.addEventListener('click', async () => {
    if (pending) return;
    pending = true;
    status.textContent = '';
    try {
      const result = await window.ompDesktop.copyChatText(text);
      status.textContent = result.status === 'done' ? `Copied ${label}.` : 'Could not copy text.';
    } catch {
      status.textContent = 'Could not copy text.';
    } finally { pending = false; }
  });
  return button;
};
