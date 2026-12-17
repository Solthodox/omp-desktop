# Chat window-centering when Workspace collapses — Linux 1.0.0 candidate

2026-12-16 · branch `feat/file-visualization-1.0.0` from `main` at `a2dbbaf` · installed OMP `19.6.1` · Linux amd64 · structured desktop workspace.

Package from this test run: `dist/omp-desktop-1.0.0-amd64.deb` · SHA-256 `2b9a4e15c01b85335c53c6bb9c6047f8902ac07963ae34a306f07e868ef65c23` (built and checked, not installed by the agent; superseded by the preview-speed rebuild described in [session-preview-speed-linux-1.0.0.md](session-preview-speed-linux-1.0.0.md)).

## Cause and behavior changed

- The composer retained the old inspector width through `--closed-inspector-width`, shifting it left while messages re-centered.
- When Workspace collapses on wide windows, the floating Activity panel opens and `.timeline.activity-gutter` used to override `#turns` padding with an asymmetric 332px right gutter, shrinking and shifting the message column away from center.
- The chat header, message column and composer now share one window-centered measure calculation based on the actual side rail widths and a reserved right inset for the Activity panel when present. They stay horizontally aligned and centered in the window in open, collapsed, and reopened states, with scrollbar gutters on both sides and matching internal scrollbar gutters on the composer.
- Activity panel reservation is symmetric for centering: messages and composer avoid overlapping the panel while their center remains `window.innerWidth / 2`.

## Agent-run evidence (not human acceptance)

| Command | Exit | Observed result |
| --- | ---: | --- |
| `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test desktop/features/workspace/composer-layout.test.cjs` | 0 | Electron fixture checked message, composer and chat-header edges and centers with Workspace open, closed with floating Activity, closed without Activity, and reopened at 1280px, 1550px; picker pointer tests passed. |
| `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test --test-name-pattern='activity changes navigate' desktop/features/workspace/workspace-tabs.test.cjs` | 0 | Activity changes, navigation and floating panel placement passed. |
| `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test --test-name-pattern='workspace tabs are lazy' desktop/features/workspace/workspace-tabs.test.cjs` | 0 | Desktop and compact workspace tab/rail layouts passed. |
| `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test --test-name-pattern='streaming follows the tail' desktop/features/workspace/daily-chat-workflow.test.cjs` | 0 | Long streaming reply remains bottom-following, wheel-up preservation and Jump to latest still pass after centering changes. |
| `npm test` | 0 | 209 passed, 98 gated skips, 0 failed. |
| `npm run package:linux` / `npm run test:package-linux` | 0 | Rebuilt `dist/omp-desktop-1.0.0-amd64.deb`; sandbox helper, AppArmor policy and app-menu entry verified. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | 40 passed. |
| `python3 -B scripts/check_parity.py` | 0 | 392 distinct features; 19 Working, 373 Not working. |
| `git diff --check` | 0 | No whitespace errors. |

## Human acceptance needed

In a disposable Linux account/VM with installed OMP 19.6.1, install the package after verifying its hash. With a chat and composer visible, toggle Workspace off and on at normal desktop widths and resize the window: the header, messages and composer should stay horizontally centered in the window and aligned with each other, including while the floating Activity panel is open. Record tester, date, exact package hash, OS and observed results; this document does not claim that human check was performed.
