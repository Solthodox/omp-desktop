# UI facelift — Linux 1.0.0 candidate

2026-12-17 · branch `feat/file-visualization-1.0.0` from `main` at `a2dbbaf` · installed OMP `19.6.1` · Linux amd64.

Package from this test run: `dist/omp-desktop-1.0.0-amd64.deb` · SHA-256 `f0bc2dd658f8a836b4cbed27656a3fe61a024be31e002f06946900fccd928abf` (built and checked, not installed by the agent; superseded by the turn-rail/code-header rebuild described in [turn-rail-code-blocks-linux-1.0.0.md](turn-rail-code-blocks-linux-1.0.0.md)).

## Direction

The workbench now uses an ink-and-slate palette with a warm coral signal. The change is intentionally restrained: the chat stays editorial and window-centered, the composer is the tactile focus surface, and the workspace chooser is a compact tool grid instead of a list of large cards.

- **Color:** canvas `#0b1016`, rails `#0f151d` / `#111923`, raised surfaces `#17212d` / `#1c2836`, borders `#233142` / `#2e4054`, text `#edf3f9`, coral `#ff7b5c` for brand/focus/send, sky `#8ec8f7` for links and sage `#8bd2a8` for positive states.
- **Type:** bundled Inter Regular/Italic/Medium/SemiBold/Bold (OFL/Apache notice in `desktop/features/workspace/renderer/fonts/NOTICE.txt`), with a 15.1 px conversation body, 1.72 line height and tighter display/section tracking.
- **Layout:** shared window-centering variables are unchanged. Sessions gain an inset selected row with a coral rail and more breathing room; Workspace uses a tab bar with a single elevated active tab and a two-column tool launcher where space allows; popovers, dialogs, search, Activity and Settings use one surface/elevation scale.
- **Motion:** only action-driven hover/focus/drop feedback; `prefers-reduced-motion` disables animation and transition durations.
- **Second polish pass:** the Workspace launcher uses icon tiles, a short purpose line per tool and a coral open-state dot; the welcome mark sits in a framed emblem; the chat folder appears as a compact breadcrumb chip with a status dot; completed processing rows are subtle disclosure chips; Markdown headings/lists/code blocks gained slightly richer rhythm; and Browser/Side chat use the same slate-and-coral tokens.

## Agent-run visual review

Disposable OMP fixture, no personal transcripts, rendered at 1440×900 in Xvfb with the local text provider. Captured and inspected: welcome/new chat, saved-chat top and tail, long fenced code block, Files panel with source preview, collapsed Workspace with floating Activity open, inline session search, chat details popover and Workspace & CLI Settings. The workspace chooser was updated after the first capture to remove the oversized empty tab field, then a second capture confirmed the icon-tile tool cards, descriptions, open-state dots, processing chips, breadcrumb/status treatment and welcome emblem.

## Agent-run checks (not human acceptance)

| Command | Exit | Observed result |
| --- | ---: | --- |
| `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test desktop/features/workspace/composer-layout.test.cjs desktop/features/workspace/workspace-tabs.test.cjs desktop/features/subagents/activity-tabs.test.cjs` | 0 | 6 passed, 0 failed. Alignment/picker, workspace tabs and activity/autoresearch navigation verified with the new styling. |
| `npm test` | 0 | 210 passed, 98 gated skips, 0 failed. |
| `npm run package:linux` / `npm run test:package-linux` | 0 | Rebuilt package after the second pass; root-owned Chromium sandbox helper, AppArmor userns policy and sandboxed app-menu entry verified. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | 40 passed. |
| `python3 -B scripts/check_parity.py` | 0 | 392 distinct features; 19 Working, 373 Not working. |
| `git diff --check` | 0 | No whitespace errors. |

## Human acceptance needed

Install the package after verifying its SHA-256, open a saved chat and a new chat in a disposable account/VM, and check Sessions, composer focus, workspace tool grid, Files preview, Activity, search, Settings and a compact window. Record tester, date, package hash, OS, viewport and any visual issues. This document does not claim a human acceptance run.
