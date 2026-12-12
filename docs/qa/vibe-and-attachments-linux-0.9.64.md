# Vibe Workers, Universal File Attachments, Mid-Turn Model Switching & Workspace Fixes: 0.9.64 — maintainer review

## Human report

On 2026-12-12, maintainer `Solthodox` installed and tested **Desktop 0.9.57–0.9.64** (`dist/omp-desktop-0.9.64-amd64.deb`, SHA-256 `7e78b3a2b1a848044ae39b8c011a0fe089fdb3e6de99d53ebf90a36502df6528`) on Linux amd64 with installed OMP 19.4.11, verifying:

- **Vibe mode & persistent workers (`vibe-workers`)**: `/vibe` in `/` suggestions, `+ → Vibe`, violet-teal `Vibe` composer chip with `×` exit, mid-turn queueing & steering, interactive `/btw` side chat via `mainSession.runEphemeralTurn`, distinct Vibe Workers section (`⚡ Fast` / `◆ Good`) with direct per-worker chat tabs and kill actions, live TODO checklist card (Roman numerals, nested sub-items, auto-hide on completion, paused state on error), and inline `.turn-error-card` + self-stopping background worker sync.
- **Universal file attachments & drag-and-drop (`composer-paste`)**: attaching all file types (images + PDF, code, video, audio, data, docs, archives, spreadsheets, generic) via paperclip picker or drag-and-drop with an animated composer drop overlay, per-file-type color-coded SVG icon chips in both the composer and sent/reopened user bubbles (including combined `/skill:...` + attachment prompts), and side-chat (`/btw`) project + local file attachments.
- **Mid-turn model switching & workspace fixes**: Model & Effort picker enabled mid-turn during Plan, Vibe, Goal, and RPC execution; right-click **Open in file explorer** (`shell.showItemInFolder`) on chat images, project file/directory links, and project HTML links; tightened sensitive preview filter in `tool-feed.cjs`; collapsed workspace header working spinner; retained-view sidebar refresh + busy-chat paging; and unhiding `#turn-preview` when opening saved chats in a routed view.

Maintainer reported: “merge everything and mark new fratures as working”. This records the maintainer’s observation and acceptance, not an agent-performed human test. No personal project, profile path, conversation, or credentials are reproduced here.

Human acceptance covers Linux amd64 (`vibe-workers`, `composer-paste`). macOS and Windows remain pending.

## Scripted evidence

- **Source:** feature branch `fix/mid-turn-model-switch` based on desktop merge `0fa3366` (0.9.57, PR #74); installed standalone OMP 19.4.11.
- **Surface:** Vibe workers (`vibe-state.cjs`, `vibe-worker-panel.js`, `bridge.mjs`, `interactive-owner.cjs`), attachments (`file-attachments.js`, `image-attachments.js`, `chat-drafts.js`, `preload.cjs`), side chat (`side-chat-panel.js`, `btw-state.cjs`, `rpc-connection.cjs`), redaction (`tool-feed.cjs`), and workspace navigation (`navigator.js`, `project-files.cjs`, `main.cjs`, `app.js`).
- **Artifact:** `dist/omp-desktop-0.9.64-amd64.deb`, SHA-256 `7e78b3a2b1a848044ae39b8c011a0fe089fdb3e6de99d53ebf90a36502df6528`.

## Commands and outcomes

| Command | Exit | Observed result |
| --- | --- | --- |
| `npm test` | 0 | 171 passed, 0 failed (85 UI-gated skipped), including `vibe-state.test.cjs`, `file-attachments.test.cjs`, `tool-feed.test.cjs`, `project-files.test.cjs`, `btw-state.test.cjs`, and `model-options.test.cjs`. |
| `npm run package:linux && npm run test:package-linux` | 0 | Debian amd64 artifact built (`7e78b3a2b1a848044ae39b8c011a0fe089fdb3e6de99d53ebf90a36502df6528`); Chromium helper, AppArmor userns policy, and sandboxed launcher verified. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | 40 offline roadmap tests passed. |
| `python3 -B scripts/check_parity.py` | 0 | 392 distinct features validated cleanly with `vibe-workers` and `composer-paste` promoted to `Working`. |
