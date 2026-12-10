# Embedded workspace browser and Browser Use: 0.9.36 — maintainer review

## Human report

On 2026-12-10, maintainer `Solthodox` installed and tested **Desktop 0.9.36** (`dist/omp-desktop-0.9.36-amd64.deb`, SHA-256 `7e124b04211f804bce70ff962a2aa562fdd8e22bf40c416cab9e2a5a63f565c3`) on Linux amd64 with installed OMP 19.4.7, verifying the per-chat embedded **Browser** tab, default chat-link and local HTML preview routing, persistent cookies and per-chat tab/URL restoration across restarts, **Settings → Browser** controls (link targets, browsing-data clear, on-request screenshots, navigation approval, persistence), opt-in `browser-use` skill + native `desktop_browser` OMP extension with ARIA tree snapshots, and the agent-only animated cursor lifecycle, and reported: “NOW IT WORKS AMAZING! … amazing, merge and mark it as working”. This records the maintainer’s observation and acceptance, not an agent-performed human test. No personal project, profile path, conversation, or credentials are reproduced here.

Human acceptance covers Linux amd64 (`desktop-browser-panel`). macOS and Windows remain pending.

## Scripted evidence

- **Source:** feature worktree based on desktop merge `a1d8601` (0.9.35); installed standalone [OMP 19.4.7](https://github.com/can1357/oh-my-pi/tree/b9b6b55799bc495990d761c4c5f9cd8043e12f9d).
- **Surface:** isolated per-chat Electron `WebContentsView` (`sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webviewTag: false`, zero preload/IPC, all web permissions denied by default, `http:`/`https:`-only navigation), opt-in `browser-use` skill + native `desktop_browser` OMP `--extension` talking to a per-chat bearer-token-authenticated `127.0.0.1` loopback bridge.
- **Artifact:** `dist/omp-desktop-0.9.36-amd64.deb`, SHA-256 `7e124b04211f804bce70ff962a2aa562fdd8e22bf40c416cab9e2a5a63f565c3`.

## Commands and outcomes

| Command | Exit | Observed result |
| --- | --- | --- |
| `npm test` | 0 | 137 passed, 0 failed (86 UI-gated skipped), including `browser-skill.test.cjs` (URL scheme filtering, managed skill install/uninstall/conflict refusal, browser prefs defaults/updates, per-chat tab store persistence/migration/removal) and `browser-bridge.test.cjs` (loopback-only bind, bearer token auth, action allowlist, token revocation). |
| `npm run package:linux && npm run test:package-linux` | 0 | Debian amd64 artifact built (`7e124b04211f804bce70ff962a2aa562fdd8e22bf40c416cab9e2a5a63f565c3`); Chromium helper, AppArmor userns policy, unpacked `browser-extension.mjs`, and sandboxed launcher verified. |
| Live extracted-`.deb` Electron verification (disposable `HOME`, `OMP_PROFILE=qa`, loopback HTTP fixture) | 0 | Verified Browser Use starts off by default and persistence defaults to on; chat link opens in embedded Browser tab by default and displays/dismisses the skill-install banner; zero host/OMP IPC exposed and native permissions denied; URL bar navigation, form submission, and Back button work; per-chat browser isolation and restoration work. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | 40 passed. |
| `python3 -B scripts/check_parity.py` | 0 | 392 features validated (13 Working, 379 Not working, 59 docs pages). |

Note: `Xvfb` and `xdotool` were not installed on the local build host, so the `privateDisplay` Electron test files (`external-links.test.cjs`) were not executed in `Xvfb` here and should be run in CI or an `Xvfb`-equipped environment.
