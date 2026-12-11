# `/btw` Side Chat, Advisor Indicator, Large-Session Streaming, Image Lightbox & Autonomous Advisor Turns: 0.9.43 — maintainer review

## Human report

On 2026-12-11, maintainer `Solthodox` installed and tested **Desktop 0.9.43** (`dist/omp-desktop-0.9.43-amd64.deb`, SHA-256 `d999d58ccbb132b840fb6d0ed1307d772f6973233226665057bf9c59a7b34616`) on Linux amd64 with installed OMP 19.4.11, verifying:

- **`/btw` Side Chat (`chat-btw`)**: `/btw` in `/` composer suggestions and `Side chat` tab in the right workspace panel (gated to chats with existing conversation), native OMP RPC `/btw` streaming, follow-up turns, shared session BTW history, and `@file` attachments only (no Goal/Plan modes).
- **Advisor chip & autonomous follow-up turns**: persistent `✦ Advisor` composer chip shown immediately when `advisor.enabled` is true in OMP config with one-click disable; autonomous Advisor-triggered `agent_start` follow-up iterations tracked as active turns (working spinner, live streaming/tools, Stop/Pause button, clean queue/steer handoff instead of disconnecting).
- **Mid-turn composer modes & interactive steering**: `+` menu and `/` suggestions remain available while the model is working (queuing Plan/Goal/Guided Goal cleanly for turn settlement; `/btw` available mid-turn); interactive PTY `steer` wired through `bridge.mjs` and `interactive-owner.cjs`.
- **Large-session & image-heavy chat smoothness**: streaming zero-RAM journal preview (no 64 MiB journal cap), expanded 512 MiB / 4,096 image budget with SHA-256 blob deduplication and cooperative event-loop yielding, tail-first chunked scroll rendering, `loading="lazy"` / `decoding="async"` thumbnails, and >64 MiB RPC `get_entries` streaming disk fallback verified against OMP via `get_entries({ since })`.
- **Chat UX & image polish**: add-workspace (`+`) button in Projects sidebar, instant optimistic user prompt rendering on RPC v2, inline `/skill:<name>` badges, Copy + timestamp footer outside user bubbles, safe local project HTML `<img>` rendering, lightbox Copy button (`Ctrl+C`) + generation prompt bar, generated images listed under **Results**, removal of redundant `"Saw image"` feed cards, and immediate window teardown + orphan `omp stats` cleanup on **Exit OMP**.

Maintainer reported: “amazing merge the whole contribution and mark all features as working”. This records the maintainer’s observation and acceptance, not an agent-performed human test. No personal project, profile path, conversation, or credentials are reproduced here.

Human acceptance covers Linux amd64 (`chat-btw`). macOS and Windows remain pending.

## Scripted evidence

- **Source:** feature branch `parity/btw-side-chat-and-advisor` based on desktop merge `2cfd9ab` (0.9.39); installed standalone OMP 19.4.11.
- **Surface:** right workspace `Side chat` tab (`side-chat-panel.js` + `side-chat-panel.css` + `btw-state.cjs` + `rpc-connection.cjs`), streaming session preview (`session-preview.cjs`), image lightbox & `Results` integration (`image-attachments.js` + `subagents/renderer.js` + `app.js`), and graceful quit cleanup (`main.cjs`).
- **Artifact:** `dist/omp-desktop-0.9.43-amd64.deb`, SHA-256 `d999d58ccbb132b840fb6d0ed1307d772f6973233226665057bf9c59a7b34616`.

## Commands and outcomes

| Command | Exit | Observed result |
| --- | --- | --- |
| `npm test` | 0 | 152 passed, 0 failed (85 UI-gated skipped), including `btw-state.test.cjs` (normalization, newest-first upsert, delta streaming, `@file` formatting), `session-preview.test.cjs`, and `rpc-connection.test.cjs`. |
| `npm run package:linux && npm run test:package-linux` | 0 | Debian amd64 artifact built (`d999d58ccbb132b840fb6d0ed1307d772f6973233226665057bf9c59a7b34616`); Chromium helper, AppArmor userns policy, and sandboxed launcher verified. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | Offline roadmap test suite passed. |
| `python3 -B scripts/check_parity.py` | 0 | All roadmap features validated cleanly with `chat-btw` promoted to `Working`. |

Note: `Xvfb` and `xdotool` were not installed on the local build host, so UI-gated Electron tests were skipped locally and verified via maintainer in-app `.deb` testing.
