(() => {
  const api = window.ompSecret;
  const form = document.getElementById('secret-form');
  const keySelect = document.getElementById('setting-key');
  const newKey = document.getElementById('new-key');
  const secret = document.getElementById('secret-value');
  const status = document.getElementById('secret-status');
  const replace = document.getElementById('replace');
  const remove = document.getElementById('remove');
  let configured = false, record = false, keys = [], busy = false, finished = false;
  function selectedKey() { return keySelect.value === '' ? newKey.value : keySelect.value; }
  function controls() {
    replace.disabled = finished || busy || !secret.value || record && !selectedKey();
    remove.disabled = finished || busy || !configured || record && (!keySelect.value || !keys.includes(keySelect.value));
    secret.disabled = keySelect.disabled = newKey.disabled = finished;
    newKey.hidden = document.getElementById('new-key-label').hidden = !record || keySelect.value !== '';
  }
  async function submit(mode) {
    if (busy || finished) return;
    if (mode === 'replace' && (!secret.value || record && !selectedKey())) return;
    if (mode === 'remove' && (!configured || record && !keys.includes(keySelect.value))) return;
    busy = true; controls(); status.textContent = 'Waiting for the trusted OMP setting…';
    const answer = { mode, ...(record && { key: selectedKey() }), ...(mode === 'replace' && { value: secret.value }) };
    try {
      const result = await api.submit(answer);
      secret.value = '';
      status.textContent = result?.status === 'saved' ? 'Saved by OMP. Close this editor to refresh Settings.' :
        result?.status === 'conflict' ? 'This setting changed elsewhere. Close and reopen to refresh.' :
        result?.status === 'canceled' ? 'No change was made.' : 'OMP could not verify this change. No success is assumed.';
      if (result?.status === 'saved' || result?.status === 'conflict') finished = true;
    } catch {
      secret.value = '';
      status.textContent = 'OMP did not confirm this change. Check the setting before retrying.';
    } finally { busy = false; controls(); }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void submit('replace'); });
  remove.addEventListener('click', () => void submit('remove'));
  document.getElementById('cancel').addEventListener('click', () => void api.cancel());
  for (const field of [keySelect, newKey, secret]) field.addEventListener('input', controls);
  keySelect.addEventListener('change', controls);
  void api.details().then(info => {
    if (info?.status !== 'ready') { status.textContent = 'This setting is unavailable. Close this editor.'; finished = true; controls(); return; }
    record = info.record === true;
    configured = info.configured === true;
    keys = Array.isArray(info.keys) ? info.keys.filter(key => typeof key === 'string') : [];
    document.getElementById('setting-name').textContent = info.label;
    document.getElementById('setting-scope').textContent = `Scope: ${info.scope}`;
    document.getElementById('setting-state').textContent = configured ? 'Configured; the existing secret is never shown.' : 'Not configured.';
    if (record) {
      keySelect.hidden = document.getElementById('key-label').hidden = false;
      for (const key of keys) { const option = document.createElement('option'); option.value = key; option.textContent = key; keySelect.append(option); }
      const add = document.createElement('option'); add.value = ''; add.textContent = 'New entry…'; keySelect.append(add);
      if (!keys.length) keySelect.value = '';
    } else newKey.hidden = document.getElementById('new-key-label').hidden = true;
    controls();
    (record && !keys.length ? newKey : secret).focus();
  }).catch(() => { status.textContent = 'This setting is unavailable. Close this editor.'; finished = true; controls(); });
})();
