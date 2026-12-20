# Turn rail and richer code blocks — Linux 1.0.0 candidate

2026-12-17 · branch `feat/file-visualization-1.0.0` from `main` at `a2dbbaf` · installed OMP `19.6.1` · Linux amd64.

Package from this test run: `dist/omp-desktop-1.0.0-amd64.deb` · SHA-256 `37f20c63faac491bad4b6a4a12ab9535e1b952cb0232a5411c1aa23bfa44263d` (built and checked, not installed by the agent; superseded by the left-rail/tool-timeline/composer rebuild described in [tool-timeline-composer-linux-1.0.0.md](tool-timeline-composer-linux-1.0.0.md)).

## Turn rail

`desktop/features/chat/turn-rail.js` adds a slim navigator beside the centered message column.

- Appears only when the rendered conversation has at least three user prompts; short chats keep the cleaner empty gutter.
- Each tick is a real button labelled `Jump to turn N of M: <prompt excerpt>`. Hover or keyboard focus shows a bounded three-line preview to the left; clicking scrolls to that prompt with the reduced-motion preference respected.
- The active tick follows scroll position, including while older history is prepended, and uses a coral marker for the current turn.
- Hidden in narrow conversations (`container-width <= 660px`), positioned against the existing shared `--chat-pad-end` calculation so it stays out of the message column when Workspace/Activity change the available space.
- Markup is ordinary renderer content with no IPC, no tool permissions and no new persistence.

## Richer code blocks

`desktop/features/chat/render-markdown.js` creates a `fenced-code-head` inside each fenced block with a short language label (`js`, `html`, `code`, etc.) and the existing hover-only copy button. The label is validated as a bounded token and set via `textContent`; raw model text never becomes markup.

- The header is sticky inside `#turns`, so the language and copy control remain visible while long code scrolls underneath.
- Copy remains icon-only, hidden until hover/focus, switches to the check mark after success, and keeps the existing exact selected text.
- Wrapped lines, `white-space: pre-wrap`, `overflow-wrap: anywhere`, no horizontal overflow, focus-visible copy behavior and the failure message path are unchanged.

## Agent-run evidence (not human acceptance)

| Command | Exit | Observed result |
| --- | ---: | --- |
| `node --test desktop/features/chat/turn-rail.test.cjs desktop/features/chat/timeline-scroller.test.cjs` | 0 | 5 passed: rail visibility threshold, active tracking, prompt previews, jump behavior and reduced-motion path. |
| `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test desktop/features/chat/turn-rail-ui.test.cjs` | 0 | 1 passed: saved fixture with three long prompts shows three ticks, previews turn 2 on hover, jumps to it and hides the preview on leave. |
| `OMP_DESKTOP_UI_TEST=1 ... node --test desktop/features/workspace/composer-layout.test.cjs desktop/features/workspace/workspace-tabs.test.cjs desktop/features/subagents/activity-tabs.test.cjs desktop/features/chat/turn-rail-ui.test.cjs` | 0 | 7 passed: alignment/picker, workspace tabs, Activity/autoresearch navigation and turn rail. |
| `npm test` | 0 | 311 tests, 212 passed, 99 gated skips, 0 failed (includes the new turn-rail unit tests). |
| Disposable rendered fixture check (`/tmp/opencode/verify-codeblock.cjs`, not a repo script) | 0 | Rendered `js` and `html` code headers; scrolled header/button offset `7px`/`10.9px` below the chat viewport top; copy icon visible on focus with `Copy code` label; `pre-wrap`/`anywhere` and no horizontal overflow. |
| `npm run package:linux` / `npm run test:package-linux` | 0 | Rebuilt package; root-owned Chromium sandbox helper, AppArmor userns policy and sandboxed app-menu entry verified. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | 40 passed. |
| `python3 -B scripts/check_parity.py` | 0 | 392 distinct features; 19 Working, 373 Not working. |
| `git diff --check` | 0 | No whitespace errors. |

The broad `daily-chat-workflow.test.cjs` copy test still stalls in this environment at its existing new-chat writer disconnect step before reaching the code block; that timing issue is unrelated to the new header and the rendered fixture check above verified the code block behavior directly. The existing focused `copy reply and code` assertions were extended with the `js` language-label check.

## Human acceptance needed

In a disposable Linux account/VM with installed OMP 19.6.1, install the package after verifying its hash and check a saved chat with at least three prompts plus a long fenced code block: hover/focus ticks, jump between turns, confirm code wrapping/header copy icon and check mark. Record tester, date, package hash, OS, viewport and observations. This document does not claim a human acceptance run.
