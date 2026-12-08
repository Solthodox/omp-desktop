(() => {
  const terminal = new Terminal({
    allowProposedApi: false,
    convertEol: false,
    cursorBlink: true,
    disableStdin: true,
    fontFamily: 'monospace',
    scrollback: 0,
    theme: { background: '#101216', foreground: '#e6e8ed', cursor: '#e6e8ed' },
  });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  terminal.open(document.getElementById('terminal'));
  const api = window.ompTerminal;
  api.onOutput((encoded, acknowledge) => terminal.write(Uint8Array.fromBase64(encoded), acknowledge));
  terminal.onData(data => api.write(data));
  terminal.onResize(({ cols, rows }) => api.resize(cols, rows));
  api.onEnabled(value => {
    terminal.options.disableStdin = !value;
    if (value) { fit.fit(); terminal.focus(); }
  });
  window.addEventListener('resize', () => { fit.fit(); terminal.refresh(0, terminal.rows - 1); });
  fit.fit();
})();
