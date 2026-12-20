# Chat code blocks: wrapped lines, hover copy icon and sticky corner — Linux 1.0.0 candidate

2026-12-16 · branch `feat/file-visualization-1.0.0` from `main` at `a2dbbaf` · installed OMP `19.6.1` · Linux amd64 · structured desktop workspace.

Package from this test run: `dist/omp-desktop-1.0.0-amd64.deb` · SHA-256 `24d1b5bac1af16e59f030a9b1ce75dbdb973659fd60b7824b9c32b58c4bbf122` (built and checked, not installed by the agent; superseded by the streaming-scroll rebuild described in [streaming-scroll-linux-1.0.0.md](streaming-scroll-linux-1.0.0.md)).

## Behavior changed

- Fenced code blocks in chat replies wrap long lines (`white-space: pre-wrap; overflow-wrap: anywhere`) inside the message width instead of showing a horizontal scrollbar.
- The text “Copy code” button was replaced with an icon-only copy button (`Copy code` accessible label/title) in the top-right corner of each code block.
- The button is hidden until the code block is hovered or focused (visible on hoverless/touch environments), briefly changes to a check mark and “Copied code” label after copying, then resets.
- The copy button is sticky inside the code block: when a long code block scrolls under the conversation viewport, the button stays floating at the top-right of the visible code region rather than scrolling away with the block’s top edge.

## Agent-run evidence (not human acceptance)

| Command | Exit | Observed result |
| --- | ---: | --- |
| `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test --test-name-pattern='copy reply and code' desktop/features/workspace/daily-chat-workflow.test.cjs` | 0 | Disposable Electron fixture with a 20-line wrapped code block: verified `pre` computed `white-space: pre-wrap`, `overflow-wrap: anywhere`, `scrollWidth <= clientWidth`, hidden copy icon with `pointer-events: none` until hover, opacity `1` and clickable on hover, sticky button remaining at the top of `#turns` after the block top scrolled above the viewport, check-mark feedback and byte-exact real-clipboard copy for live and saved replies. |
| `npm test` | 0 | 208 passed, 97 gated skips, 0 failed. |
| `npm run package:linux` | 0 | Rebuilt `dist/omp-desktop-1.0.0-amd64.deb` with the code-block change. |
| `npm run test:package-linux` | 0 | Debian sandbox helper, AppArmor userns policy and app-menu entry verified. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | 40 passed. |
| `python3 -B scripts/check_parity.py` | 0 | 392 distinct features; 19 Working, 373 Not working. |
| `git diff --check` | 0 | No whitespace errors. |

## Human acceptance needed

In a disposable Linux account/VM with installed OMP 19.6.1, inspect the package and hash before installing. Open a chat containing a long fenced code block (and the provided `scripts/local-text-provider.cjs` `copy markdown fixture` if desired). Verify long lines wrap with no horizontal scrollbar, hovering the code block reveals only an icon button in the top-right corner, clicking copies the exact code and shows a check mark, and scrolling through a tall code block keeps the hover copy icon floating in the top-right of the visible block area. Record tester, date, exact package hash, OS and observed results; this document does not claim that human check was performed.
