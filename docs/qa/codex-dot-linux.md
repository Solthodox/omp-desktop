# Codex Dot integration: boundaries and Linux QA recipe

**Status:** experimental opt-in candidate; human verification with a real ChatGPT / Codex account, microphone, OAuth connectors, cloud sandbox takeover, and live local PC execution from Dot is pending.

## Architecture and security boundaries

- **Disabled by default:** OMP Desktop stays model-agnostic. Until **Settings → Integrations → Codex Dot** is enabled (`<userData>/codex-dot-preferences.json`), no sidebar entry appears, no `WebContentsView` is created, no network request is sent to `chatgpt.com`, and no `codex` CLI process is spawned.
- **Lightweight Dot dashboard inside AI Assistant, optional chat:** Clicking **AI Assistant** (`#assistant-nav`) in the left sidebar opens Dot's native PC connection dashboard alongside the **OMP chats** rail without creating or loading a chat browser. **Open chat** opens your single persistent Dot assistant (`https://chatgpt.com/dots`) inside OMP Desktop's sandboxed embedded browser session (`partition: persist:omp-browser`, `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`, `webviewTag: false`) with per-`webContents` permission scoping (`desktop/features/browser/session-permissions.cjs`) so workspace Browser tabs remain deny-all while existing embedded ChatGPT/Google logins work cleanly without UA/Client-Hints spoofing. Closing chat or leaving the Dot tab releases the embedded view and its popups and ends its per-view microphone grant. Neither closes an already authorized PC connection. OMP writers, sessions, drafts, and profiles are untouched.
- **No vendored OpenAI code or marks:** Zero files, assets, icons, or patches from `/opt/codex-desktop` or `codex-desktop-linux` are copied into OMP Desktop.
- **Strict URL, popup, and permission gates:**
  - `OMP_DESKTOP_CODEX_DOT_URL`, `OMP_DESKTOP_CODEX_DOT_API_BASE_URL`, and `OMP_DESKTOP_CODEX_DOT_REGISTRY_URL` are honored **only** for loopback (`127.0.0.1`, `localhost`, `[::1]`) endpoints in tests; arbitrary remote overrides are blocked so real bearer tokens can never leave OpenAI's production endpoints.
  - Non-HTTPS navigations/redirects (`file:`, `javascript:`, `data:`) are blocked.
  - OAuth login / connector popups (ChatGPT, Google/Gmail, Slack, etc.) open in sandboxed child windows sharing `persist:omp-browser` with `outlivesOpener: false`.
  - All permissions are denied by default; `media` (microphone for Live calls) is allowed only for trusted `chatgpt.com` / `openai.com` origins **and** only after a native Cancel-default confirmation dialog for the lifetime of the opened chat view.
- **Universal Local PC Dot Connector (`Connect PC` drawer — no Codex Desktop required):**
  - Reads `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`) strictly **read-only** via `desktop/features/settings/codex-auth.cjs`; never copies, writes, refreshes, or exposes tokens, account IDs, or executor IDs to the renderer.
  - Discovers the user's unmodified installed `codex` CLI (`OMP_DESKTOP_CODEX_CLI`, `PATH`, or `/opt/codex-desktop/resources/codex`) and checks `codex exec-server --help` at runtime for `--remote` and `--environment-id` support.
  - Persists an OMP Desktop-owned installation UUID at `<userData>/codex-dot-executor-installation-id` (mode `0600`) without touching `~/.codex` or Codex Desktop's config directory.
  - After a native Cancel-default confirmation dialog (which discloses any other computer currently attached to Dot):
    1. Registers this PC via `POST https://chatgpt.com/backend-api/flora/cca/executor` using Electron's `net.fetch` (`credentials: 'omit'`, `redirect: 'error'`).
    2. Spawns the user's unmodified `codex -c forced_login_method="chatgpt" exec-server --concurrent-requests 32 --remote https://codex-cloud-environments.chatgpt.com/api --environment-id <executor_id>` with `CODEX_EXEC_SERVER_EXIT_ON_STDIN_CLOSE=true`, `LOG_FORMAT=json`, and zero tokens on CLI argv.
    3. Monitors `codex_exec_server::remote` `rendezvous_connection` events (with registry status verification fallback) and attaches this computer to the user's primary Dot via `/tbo/{tbo_id}/computers/{environment_id}/connect` (falling back to `/connect-and-replace` when single-computer mode applies).
    4. Stops cleanly on **Disconnect**, disabling Codex Dot, or quitting OMP Desktop (closing stdin + `SIGTERM`, leaving no orphan processes). **Detach from Dot** stops the executor and calls `/tbo/{tbo_id}/computers/{environment_id}/disconnect`.

## Human test recipe (not performed)

Use a disposable Linux amd64 OS account or VM (or explicitly review and install the candidate `.deb` package) with an authorized ChatGPT / Codex account that has Dot access and `codex` CLI signed in (`codex login`). Do not log tokens, cookies, personal transcripts, or private paths.

1. **Default-off model-agnostic check:** Launch OMP Desktop with a fresh profile. Confirm **AI Assistant** does not appear in the left sidebar and ordinary OMP chats work normally.
2. **Opt-in enable:** Open **Settings → Integrations → Codex Dot**. Verify the local Codex sign-in and CLI (`exec-server ready`) status card renders without exposing any token/account ID. Toggle **Show AI Assistant (Codex Dot) in left sidebar** on and return to the app. Confirm a single **AI Assistant** item appears in the left sidebar.
3. **Single persistent Dot chat & mobile sync:** Click **AI Assistant** in the left sidebar. Confirm Dot's dashboard and **OMP chats** rail are visible without loading chat. Select **Open chat**, then sign into ChatGPT inside the view. Send a non-sensitive message to Dot and verify the same single persistent thread updates on the ChatGPT mobile app (and vice versa).
4. **Live voice call confirmation & audio:** Start a live voice call inside Dot. Verify OMP Desktop opens a native Cancel-default microphone dialog naming ChatGPT Dot.
   - Click **Cancel** first: confirm the call does not receive microphone access.
   - Retry and click **Allow microphone**: confirm two-way voice works cleanly, then hang up.
5. **Connectors & cloud sandbox remote takeover:** In Dot, test connecting an authorized connector (e.g. Gmail or Slack) via its OAuth popup and confirm the popup closes cleanly after completion. Ask Dot to open its cloud computer/browser and click **Take over**; confirm keyboard/mouse input works inside the Dot view.
6. **Connect this Linux PC to Dot without Codex Desktop open:** Ensure Codex Desktop is completely closed. Close the optional chat view and use the **Connect PC** controls in the native dashboard.
   - Verify no Dot `WebContentsView` is needed and the connection panel displays your read-only Codex sign-in, `codex` CLI `exec-server ready` status, and any currently attached Dot computer.
   - Click **Connect this PC**, click **Cancel** once (confirm status stays Disconnected), then click **Connect this PC** and confirm.
   - Verify status transitions to **Connected to \<Dot\>** (`PC connected` pill in header). Open chat and close it again; confirm the connection is unchanged. Switch to an OMP chat and return; confirm the browser has not reopened automatically.
   - Confirm Dot reports this Linux PC as **online/connected** without Codex Desktop open, and test a harmless command from Dot (desktop or phone, e.g., checking `pwd` or listing a disposable directory).
   - Click **Disconnect** (confirm the PC goes offline in Dot and no `codex exec-server` child remains running). Optionally test **Detach from Dot**.
7. **OMP isolation & teardown:** Keep an OMP chat open with an unsent draft (or active session), switch to **Dot**, then click **OMP chat** or a saved OMP session in the left rail. Confirm the OMP writer, draft, and workspace tabs remain intact. In Settings, test **Clear Dot session…** (cancel once, confirm once) and disable **Codex Dot**; confirm the sidebar button disappears cleanly and any running local executor stops.

## Agent-run scripted verification (2026-12-23)

- Branch/worktree: `feat/codex-dot` merged with `origin/main` (`c57cd21`), isolated sibling worktree.
- Runtime: Linux x86_64, Node `v24.18.0`, installed OMP `omp/19.6.1`, Electron `45.6.1`. All tests used disposable `HOME`, synthetic non-real JWTs in disposable `$HOME/.codex/auth.json`, a loopback mock Dot & Codex backend server, and a disposable fake `codex` CLI binary. No real account, personal transcript, keychain, microphone, or remote OpenAI service was touched.
- Syntax check (`node --check` on all new/modified `.cjs`/`.js` files): **exit 0**.
- Focused unit/host tests:
  - `node --test desktop/features/codex-dot/codex-dot.test.cjs desktop/features/browser/browser-layout.test.cjs desktop/features/browser/browser-bridge.test.cjs` → **12 passed, 0 failed, exit 0**.
  - Verified default-off preferences, atomic persistence, loopback-only URL overrides for Dot view / API base / registry base, scheme/popup filtering, stable `0600` installation ID, JSON & plain-text `codex_exec_server::remote` rendezvous parsing, full synthetic `/flora/cca/executor` registration + `codex exec-server --remote` spawn (zero token in argv or renderer snapshot) + `/tbo/{id}/computers/{envId}/connect` → `/connect-and-replace` fallback + reconnect event handling + clean child teardown + `/disconnect` detach + admin-blocked handling + unsupported CLI detection, zoom-scaled DIP bounds, suspend/relayout, native confirmation cancel/approve paths, and per-`webContents` permission isolation on `persist:omp-browser`.
- Real Electron UI tests (private Xvfb + disposable `HOME`):
  - `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" node --test desktop/features/codex-dot/codex-dot-ui.test.cjs desktop/features/browser/browser-popup.test.cjs` → **2 passed, 0 failed, exit 0**.
  - `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" node --test desktop/features/workspace/settings-ui.test.cjs` → **1 passed, 0 failed, exit 0**.
- Linux Debian package build & inspection:
  - `npm run package:linux` → **exit 0**, artifact `dist/omp-desktop-1.0.0-amd64.deb`, SHA-256 `ed84696b606727791b746d76bb5b062e64ebccd98175b8dff9dc28514e46bd31`.
  - `npm run test:package-linux` → **exit 0** (root-owned Chromium sandbox helper, AppArmor policy, sandboxed app-menu entry, all `codex-dot` runtime assets packaged, zero `*.test.cjs` files packaged).
  - Packaged-binary UI run: `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" OMP_DESKTOP_TEST_BINARY="$PWD/dist/linux-unpacked/omp-desktop" node --test desktop/features/codex-dot/codex-dot-ui.test.cjs` → **1 passed, 0 failed, exit 0** (verifying real Dot name display in sidebar/header/drawer and `#toggle-workspace` hidden without overlap).
- Offline roadmap / parity checks:
  - `python3 -B scripts/check_parity.py` → **exit 0** (`393 distinct features; 20 Working; 373 Not working; 59 docs pages`).
  - `python3 -B scripts/test_check_parity.py` → **8 tests OK, exit 0**.
- `git diff --check` → **exit 0** (clean).
- **Human gate still open:** Real live microphone call, Gmail/Slack OAuth popups, cloud sandbox remote takeover, and live PC execution from Dot without Codex Desktop open have **not** yet been signed off by a human tester on this revision.

## Lightweight dashboard follow-up (2026-12-24)

The browser is no longer allocated on Dot tab activation. Explicit Open chat creates a single guest, Close chat disposes it (including its popups and media grant), and switching to another workspace releases the guest without disconnecting the already-authorized local PC executor. The owning workspace reload/crash/destruction also releases its guest; stale documents cannot resize or control another workspace's view. The existing native PC connection, control authorization, revoke, disable and quit paths remain independent and unchanged.

- Local Linux amd64, installed OMP 19.6.1; disposable display, synthetic account and loopback service only. No live account, user credentials, actual PC grant or media used.
- Integrated focused host/browser/permission tests: `node --test desktop/features/codex-dot/codex-dot.test.cjs desktop/features/codex-dot/dot-computer-host.test.cjs desktop/features/codex-dot/preferences.test.cjs desktop/features/browser/browser-bridge.test.cjs desktop/features/browser/browser-layout.test.cjs` — 18/18, exit 0.
- Source and packaged tests: `OMP_DESKTOP_TEST_CLI="$HOME/.local/bin/omp" OMP_DESKTOP_UI_TEST=1 node --test --test-concurrency=1 desktop/features/codex-dot/codex-dot-ui.test.cjs` — 2/2 source, 2/2 packaged with `OMP_DESKTOP_TEST_BINARY="$PWD/dist/native-dot-lightweight/linux-unpacked/omp-desktop"`. Native Cancel/approve/Disconnect, synthetic attachment, exact zero Dot page loads before Open chat, zero/one/zero guest target counts, saved OMP chat navigation, attachment preserved, and disable verified. Dashboard screenshot visually checked. Exact RSS savings not measured.
- `python3 -B -m unittest discover -s scripts -p 'test_*.py'` 40/40, parity, syntax, diff check passed. Debian build and inspection passed. Candidate: `dist/native-dot-lightweight/omp-desktop-1.0.0-amd64.deb`; SHA-256 111a320e0cb67977cf4dffa720d0e1c188e5392b4a0f6b84f86faddf5fa0ec68. Real-account human gate remains open; no install or remote publication.
