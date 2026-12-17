# Embedded browser popup fix — Linux 1.0.0 candidate

2026-12-16 · branch `feat/file-visualization-1.0.0` from `main` at `a2dbbaf` · installed OMP `19.6.1` · Linux amd64 · structured desktop workspace.

Package from this test run: `dist/omp-desktop-1.0.0-amd64.deb` · SHA-256 `c3aab710b63d0553d1780614e82a6c7fadd1f8c8191a9064e3b1398b9cc01fcd` (built and checked, not installed by the agent; superseded by the code-block rebuild described in [code-blocks-linux-1.0.0.md](code-blocks-linux-1.0.0.md)).

## Behavior changed

The embedded browser previously denied every `window.open` and loaded its URL into the current tab. OAuth-style sign-in pages that rely on a popup, shared cookies and `window.opener.postMessage` could not complete.

Popups now open in a native sandboxed child window using the same per-chat browser session/partition and keep the embedded page in place. Popup and embedded contents allow only `http://`, `https://` and an initial `about:blank`; unsafe navigations, redirects, webviews and popup schemes are refused. Popup windows use `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webviewTag: false` and no preload or desktop bridge. Popups are tracked and destroyed when the workspace browser view closes. Nested popups follow the same policy.

## Agent-run evidence (not human acceptance)

| Command | Exit | Observed result |
| --- | ---: | --- |
| `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test desktop/features/browser/browser-popup.test.cjs desktop/features/workspace/external-links.test.cjs` | 0 | 2/2 passed in a disposable Electron fixture. Loopback `/app` opened `/popup` via `window.open`; the popup shared cookies with the embedded tab, retained `window.opener`, posted a login-complete message that updated the embedded page, and had no `require`, `module` or `ompDesktop` globals. `file:///etc/passwd` popup creation and popup navigation were blocked; an `about:blank` popup was allowed and navigated to an HTTP page; closing the workspace browser closed its popup. External-link routing passed unchanged. |
| `npm test` | 0 | 208 passed, 97 gated skips, 0 failed. The new UI test is skipped in the non-UI run. |
| `npm run package:linux` | 0 | Rebuilt `dist/omp-desktop-1.0.0-amd64.deb` with the popup change. |
| `npm run test:package-linux` | 0 | Debian sandbox helper, AppArmor userns policy and app-menu entry verified. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | 40 passed. |
| `python3 -B scripts/check_parity.py` | 0 | 392 distinct features; 19 Working, 373 Not working. |
| `git diff --check` | 0 | No whitespace errors. |

This was verified against a loopback fixture only. **No real `claude.ai` account, provider sign-in, or other external OAuth service was used**, and no human installed or operated this package for the popup fix. A provider may still impose its own browser policy (for example, rejecting Electron user agents); that remains unverified until tested in the app.

## Human acceptance needed

In a disposable Linux account/VM with installed OMP 19.6.1, inspect the package and hash before installing. Open a saved chat, open **Workspace → + → Browser**, navigate to the sign-in page and use a disposable account/provider. Expect a separate child window to appear, allow completing the provider flow there, and confirm the embedded tab receives the login state/cookies while keeping its original page. Close the workspace Browser tab and verify any open sign-in popup closes. Also confirm a `file:`/other-scheme popup is refused and that a `target="_blank"` link opens without replacing the embedded tab. Record tester, date, exact package hash, OS and observed results; this document does not claim that human check was performed.
