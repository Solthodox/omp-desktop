# Codex Dot integration: boundaries and Linux QA recipe

**Status:** experimental opt-in candidate; human verification with a real ChatGPT / Codex account, microphone, OAuth connectors, cloud sandbox takeover, and mobile remote control is pending.

## Architecture and security boundaries

- **Disabled by default:** OMP Desktop stays model-agnostic. Until **Settings → Integrations → Codex Dot** is enabled (`<userData>/codex-dot-preferences.json`), no sidebar entry appears, no `WebContentsView` is created, no network request is sent to `chatgpt.com`, and no `codex` CLI process is spawned.
- **Single persistent Dot view:** Clicking **Dot** in the left sidebar switches the main pane to your single persistent Dot assistant (`https://chatgpt.com/dots`) inside OMP Desktop's sandboxed embedded browser session (`partition: persist:omp-browser`, `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`, `webviewTag: false`) with per-`webContents` permission scoping (`desktop/features/browser/session-permissions.cjs`) so workspace Browser tabs remain deny-all while existing embedded ChatGPT/Google logins work cleanly without UA/Client-Hints spoofing. OMP writers, sessions, drafts, and profiles are untouched.
- **No vendored OpenAI code or marks:** Zero files, assets, icons, or patches from `/opt/codex-desktop` or `codex-desktop-linux` are copied into OMP Desktop.
- **Strict URL, popup, and permission gates:**
  - `OMP_DESKTOP_CODEX_DOT_URL` is honored **only** for loopback (`127.0.0.1`, `localhost`, `[::1]`) endpoints in tests; arbitrary remote overrides are ignored.
  - Non-HTTPS navigations/redirects (`file:`, `javascript:`, `data:`) are blocked.
  - OAuth login / connector popups (ChatGPT, Google/Gmail, Slack, etc.) open in sandboxed child windows sharing `persist:omp-dot` with `outlivesOpener: false`.
  - All permissions are denied by default; `media` (microphone for Live calls) is allowed only for trusted `chatgpt.com` / `openai.com` origins **and** only after a native Cancel-default confirmation dialog per Desktop launch.
- **Local PC remote-control bridge (`This PC` drawer):**
  - Reads `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`) strictly **read-only** via `desktop/features/settings/codex-auth.cjs`; never copies, refreshes, or exposes tokens or account IDs to the renderer.
  - Discovers the user's already-installed `codex` executable (`OMP_DESKTOP_CODEX_CLI`, `PATH`, or `/opt/codex-desktop/resources/codex`) without installing or updating any CLI.
  - Inspects `codex app-server daemon version` and `systemctl --user is-active codex-remote-control.service` before taking action. Refuses to spawn a competing daemon if Codex Desktop or systemd already owns the local host, refuses to stop a systemd-managed service, and requires a native Cancel-default confirmation before running `codex remote-control start` or `stop`.

## Human test recipe (not performed)

Use a disposable Linux amd64 OS account or VM (or explicitly review and install the candidate `.deb` package) with an authorized ChatGPT / Codex account that has Dot access. Do not log tokens, cookies, pairing codes, personal transcripts, or private paths.

1. **Default-off model-agnostic check:** Launch OMP Desktop with a fresh profile. Confirm **Dot** does not appear in the left sidebar and ordinary OMP chats work normally.
2. **Opt-in enable:** Open **Settings → Integrations → Codex Dot**. Verify the local Codex sign-in and CLI status card renders without exposing any token/account ID. Toggle **Show Codex Dot in left sidebar** on and return to the app. Confirm a single **Dot** item appears in the left sidebar.
3. **Single persistent Dot chat & mobile sync:** Click **Dot** in the left sidebar. Sign into ChatGPT inside the isolated view. Send a non-sensitive message to Dot and verify the same single persistent thread updates on the ChatGPT mobile app (and vice versa).
4. **Live voice call confirmation & audio:** Start a live voice call inside Dot. Verify OMP Desktop opens a native Cancel-default microphone dialog naming ChatGPT Dot.
   - Click **Cancel** first: confirm the call does not receive microphone access.
   - Retry and click **Allow microphone**: confirm two-way voice works cleanly, then hang up.
5. **Connectors & cloud sandbox remote takeover:** In Dot, test connecting an authorized connector (e.g. Gmail or Slack) via its OAuth popup and confirm the popup closes cleanly after completion. Ask Dot to open its cloud computer/browser and click **Take over**; confirm keyboard/mouse input works inside the Dot view.
6. **Local PC remote control (`This PC`):** Click **Connect PC** / **PC connected** in the Dot header.
   - Verify the Dot `WebContentsView` hides cleanly while the drawer is open.
   - If Codex Desktop or `codex-remote-control.service` is already running, verify OMP Desktop reports the existing owner and does not start a duplicate daemon.
   - With no other host running, click **Start remote host**, cancel once (confirm daemon stays stopped), then confirm once (confirm daemon starts). Click **Pair phone / Get code**, verify a short-lived code appears, test **Clear**, and test issuing a harmless command to this PC from Dot on your phone. Click **Stop remote host** and verify it stops cleanly.
7. **OMP isolation & teardown:** Keep an OMP chat open with an unsent draft (or active session), switch to **Dot**, then click **OMP chat** or a saved OMP session in the left rail. Confirm the OMP writer, draft, and workspace tabs remain intact. In Settings, test **Clear Dot session…** (cancel once, confirm once) and disable **Codex Dot**; confirm the sidebar button disappears cleanly.

## Agent-run scripted verification (2026-12-22)

- Branch/worktree: `feat/codex-dot` rebased cleanly onto `main` (`bf0543f`, including the graphite UI, Live UX, and performance pass), isolated sibling worktree.
- Runtime: Linux x86_64, Node `v24.18.0`, installed OMP `omp/19.6.1`, Electron `45.6.1`. All tests used disposable `HOME`, synthetic non-real JWTs in disposable `$HOME/.codex/auth.json`, a loopback mock Dot HTTP server, and a disposable fake `codex` CLI binary. No real account, personal transcript, keychain, microphone, or remote OpenAI service was touched.
- Syntax check (`node --check` on all new/modified `.cjs`/`.js` files): **exit 0**.
- Focused unit/host tests:
  - `node --test desktop/features/codex-dot/codex-dot.test.cjs desktop/features/settings/live-preferences.test.cjs desktop/features/settings/codex-provider.test.cjs desktop/features/browser/browser-layout.test.cjs` → **10 passed, 0 failed, exit 0**.
  - Verified default-off preferences, atomic persistence, loopback-only test URL override, scheme/popup/UA filtering, read-only auth parsing (missing/expired/valid) with zero token/account-ID leakage, single-owner daemon safety (external and systemd refusal), zoom-scaled DIP bounds, suspend/relayout, and native confirmation cancel/approve paths (microphone, remote-host start, session clear).
- Real Electron UI tests (private Xvfb + disposable `HOME`):
  - `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" node --test desktop/features/codex-dot/codex-dot-ui.test.cjs desktop/features/settings/live-preferences-ui.test.cjs desktop/features/workspace/settings-ui.test.cjs` → **3 passed, 0 failed, exit 0**.
  - Verified default-off sidebar hiding with zero requests to the loopback Dot server, opt-in toggle via **Settings → Integrations → Codex Dot**, left-sidebar single **Dot** activation and loopback page load, **This PC** drawer status without token/account leakage, clean return to OMP chat with the existing OMP writer intact, clean sidebar removal when disabled, and no regression to the **Settings → Integrations → Live assistant** tab.
- Linux Debian package build & inspection:
  - `npm run package:linux` → **exit 0**, artifact `dist/omp-desktop-1.0.0-amd64.deb`, SHA-256 `577044eaa326557c45d3d48fdf3882ead2e2316fa135772b7f997108937c526c`.
  - `npm run test:package-linux` → **exit 0** (root-owned Chromium sandbox helper, AppArmor policy, sandboxed app-menu entry, all 7 `codex-dot` runtime assets packaged, zero `*.test.cjs` files packaged).
  - Packaged-binary UI run: `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" OMP_DESKTOP_TEST_BINARY="$PWD/dist/linux-unpacked/omp-desktop" node --test desktop/features/codex-dot/codex-dot-ui.test.cjs` → **1 passed, 0 failed, exit 0**.
- Offline roadmap / parity checks:
  - `python3 -B scripts/check_parity.py` → **exit 0** (`393 distinct features; 20 Working; 373 Not working; 59 docs pages`).
  - `python3 -B scripts/test_check_parity.py` → **8 tests OK, exit 0**.
- `git diff --check` → **exit 0** (clean).
- **Human gate still open:** Real `chatgpt.com/dots` sign-in, live microphone call, Gmail/Slack OAuth popups, cloud sandbox remote takeover, and phone-to-PC remote control have **not** been performed by a human tester.
