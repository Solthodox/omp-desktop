(() => {
  const query = new URLSearchParams(window.location.search);
  const label = query.get('label') || 'Interactive OMP terminal';
  const workspaceShell = query.get('workspaceShell') === 'true';
  const requestedScrollback = Number(query.get('scrollback'));
  const terminal = new Terminal({
    allowProposedApi: false,
    convertEol: false,
    cursorBlink: true,
    disableStdin: true,
    fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    fontSize: 13,
    lineHeight: 1.25,
    scrollback: Number.isInteger(requestedScrollback) ? Math.max(0, Math.min(requestedScrollback, 5000)) : 0,
    theme: {
      background: '#101216',
      foreground: '#e6e8ed',
      cursor: '#e6e8ed',
      cursorAccent: '#101216',
      selectionBackground: 'rgba(130, 170, 255, 0.32)',
      black: '#1c1f26',
      red: '#f7768e',
      green: '#9ece6a',
      yellow: '#e0af68',
      blue: '#7aa2f7',
      magenta: '#bb9af7',
      cyan: '#7dcfff',
      white: '#c0caf5',
      brightBlack: '#565f89',
      brightRed: '#ff899d',
      brightGreen: '#b9f27c',
      brightYellow: '#ffca80',
      brightBlue: '#89b4fa',
      brightMagenta: '#cfa9ff',
      brightCyan: '#9ae2ff',
      brightWhite: '#ffffff',
    },
  });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  terminal.open(document.getElementById('terminal'));
  const safeFit = () => {
    try {
      const dims = fit.proposeDimensions();
      if (dims && dims.cols > 0 && dims.rows > 0) fit.fit();
    } catch {}
  };
  const api = window.ompTerminal;
  api.onOutput((encoded, acknowledge) => terminal.write(Uint8Array.fromBase64(encoded), acknowledge));
  api.onClear(() => terminal.clear());
  terminal.onData(data => api.write(data));
  terminal.onResize(({ cols, rows }) => api.resize(cols, rows));
  api.onEnabled((value, focus) => {
    terminal.options.disableStdin = !value;
    if (value) {
      safeFit();
      if (workspaceShell) api.resize(terminal.cols, terminal.rows);
      if (focus) terminal.focus();
    }
  });
  document.title = label;
  document.getElementById('terminal').setAttribute('aria-label', label);
  if (workspaceShell) {
    const isMac = /mac/iu.test(navigator.platform || '');
    terminal.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown') return true;
      const key = event.key.toLowerCase();
      if (isMac && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        if (key === 'c' && terminal.hasSelection()) {
          event.preventDefault();
          api.copy(terminal.getSelection());
          return false;
        }
        if (key === 'v') {
          event.preventDefault();
          api.requestPaste();
          return false;
        }
        if (key === 'k') {
          event.preventDefault();
          terminal.clear();
          return false;
        }
      }
      if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
        if (event.key === 'F6') {
          event.preventDefault();
          api.escape();
          return false;
        }
        if (key === 'c') {
          event.preventDefault();
          if (terminal.hasSelection()) api.copy(terminal.getSelection());
          return false;
        }
        if (key === 'v') {
          event.preventDefault();
          api.requestPaste();
          return false;
        }
        if (key === 'k') {
          event.preventDefault();
          terminal.clear();
          return false;
        }
      }
      return true;
    });
  }
  window.addEventListener('resize', () => { safeFit(); terminal.refresh(0, terminal.rows - 1); });
  safeFit();
})();
