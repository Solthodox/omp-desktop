# Left turn rail, tool timeline and composer polish — Linux 1.0.0 candidate

2026-12-17 · branch `feat/file-visualization-1.0.0` from `main` at `a2dbbaf` · installed OMP `19.6.1` · Linux amd64.

Package: `dist/omp-desktop-1.0.0-amd64.deb` · SHA-256 `e5a314c5a8bff3e5274dbc33c214aed0543041fe9d75527128eb5d9ca0769d35` (built and checked, not installed by the agent).

## Changes

- **Turn rail left:** the rail now anchors against `--chat-pad-start`, sitting in the left gutter outside the message column. Its preview opens to the right over the chat rather than into the Sessions rail. The active marker, three-turn visibility threshold, keyboard labels, scroll tracking, reduced-motion jump and narrow-layout hiding are unchanged.
- **Tool activity timeline:** `conversation-activity.js` records every tool update in a dedicated `.tool-trace` inside the expanded `Processed for…` disclosure. Rows show the real tool name, bounded target/intent, state (`Queued`, `Running`, `Done`, `Denied`, `Failed`, `Interrupted`) and real elapsed time when available from live execution or recorded request/result timestamps. Clicking a row reveals/focuses the original detailed tool card. The original cards and their security boundaries are preserved.
- **Composer power polish:** the saved/live context usage pill adds a small conic ring using its real percentage while keeping its exact accessible text; draft image tiles have a dedicated attachment shelf, separate filename/dimension typography and a hover/focus remove control; `#image-status` is a quiet status pill; the composer drop overlay gained an inset dashed target and icon tile; the slash-command and mode menus show descriptions and keyboard hints without changing button text contracts.

## Agent-run checks (not human acceptance)

| Command | Exit | Observed result |
| --- | ---: | --- |
| `node --test desktop/features/chat/turn-rail.test.cjs desktop/features/chat/timeline-scroller.test.cjs` | 0 | 5 passed. |
| `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test desktop/features/workspace/composer-layout.test.cjs` | 0 | 1 passed: left-gutter alignment, composer menu descriptions/hints and pointer targets. |
| `OMP_DESKTOP_UI_TEST=1 ... xvfb-run -a node --test desktop/features/chat/turn-rail-ui.test.cjs desktop/features/workspace/workspace-tabs.test.cjs desktop/features/subagents/activity-tabs.test.cjs` | 0 | 6 passed: turn rail left geometry/preview/jump, workspace tabs, Activity/autoresearch navigation. |
| Disposable rendered fixture check (`/tmp/opencode/verify-polish.cjs`, not a repo script) | 0 | At 1440×900: turn rail right edge `333.7` was left of composer left `350.8`; a real activity timeline rendered three tools with names/targets/states/times; slash menu exposed descriptions and `↑↓ Navigate · Enter Run · Esc Dismiss`; usage pill rendered `42.0%/200K` with `data-usage-level="normal"` and its ring; attachment tray showed the draft PNG with `32 × 32` dimensions. |
| `npm test` | 0 | 311 tests, 212 passed, 99 gated skips, 0 failed. |
| `npm run package:linux` / `npm run test:package-linux` | 0 | Rebuilt package; root-owned Chromium sandbox helper, AppArmor userns policy and sandboxed app-menu entry verified. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | 40 passed. |
| `python3 -B scripts/check_parity.py` | 0 | 392 distinct features; 19 Working, 373 Not working. |
| `git diff --check` | 0 | No whitespace errors. |

The existing broad `daily-chat-workflow.test.cjs` copy test still stalls in this environment at its pre-existing new-chat writer disconnect step; the focused rendered fixture check above verified the updated composer and activity surfaces directly.

## Human acceptance needed

In a disposable Linux account/VM with installed OMP 19.6.1, install the package after verifying its hash and check: long chat with at least three prompts (left rail, hover preview, jump), expanded processed activity (tool trace and original cards), usage ring, attachment tray hover remove, drop/paste overlay and slash menu descriptions/hints. Record tester, date, package hash, OS, viewport and observations. This document does not claim a human acceptance run.
