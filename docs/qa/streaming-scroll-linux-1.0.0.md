# Streaming reply scroll follow — Linux 1.0.0 candidate

2026-12-16 · branch `feat/file-visualization-1.0.0` from `main` at `a2dbbaf` · installed OMP `19.6.1` · Linux amd64 · structured desktop workspace.

Package from this test run: `dist/omp-desktop-1.0.0-amd64.deb` · SHA-256 `2691bd479e9f33caf7569645113f687432016aa9dd32a9cea675f0b521dc773c` (built and checked, not installed by the agent; superseded by the window-centering rebuild described in [composer-alignment-linux-1.0.0.md](composer-alignment-linux-1.0.0.md)).

## Cause and behavior changed

- `#turns > li` used `content-visibility: auto` with `contain-intrinsic-size: auto 96px`. After rendered history replaced the live DOM, Chromium estimated off-screen rows at 96px, then expanded their real heights after the bottom scroll calculation. The scroll height jumped from ~1,100px to ~8,800px while `scrollTop` stayed at the old maximum, leaving the reader thousands of pixels above the end. The collapsing rules were removed so scroll height reflects rendered content.
- `timeline-scroller` now distinguishes its own asynchronous scroll events from user scrolling. A streaming delta that grows content before the browser delivers the programmatic scroll event no longer makes auto-follow look like the user scrolled away.
- Upward wheel movement disengages tail follow immediately. The reader's scroll position is preserved while deltas continue, and **Jump to latest** returns to and resumes following the tail.
- Settled-history refresh preserves the timeline's follow state instead of re-checking geometry after content has already grown.

## Agent-run evidence (not human acceptance)

| Command | Exit | Observed result |
| --- | ---: | --- |
| `node --test desktop/features/chat/timeline-scroller.test.cjs` | 0 | 3/3 passed, including programmatic scroll-event growth, immediate wheel-up disengagement, position preservation during streaming and resume at the tail. |
| `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test --test-name-pattern='streaming follows the tail|copy reply and code' desktop/features/workspace/daily-chat-workflow.test.cjs` | 0 | 2/2 passed. A disposable local provider streamed a 36-paragraph reply through the real OMP RPC path: a bottom-following reader stayed within 24px of the tail through growth and settlement; wheel-up moved away, later deltas did not move `scrollTop`, and Jump to latest returned and resumed following. Code-block wrapping/copy behavior also passed. |
| `npm test` | 0 | 209 passed, 98 gated skips, 0 failed. |
| `npm run package:linux` | 0 | Rebuilt `dist/omp-desktop-1.0.0-amd64.deb` with the scroll fix. |
| `npm run test:package-linux` | 0 | Debian sandbox helper, AppArmor userns policy and app-menu entry verified. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | 40 passed. |
| `python3 -B scripts/check_parity.py` | 0 | 392 distinct features; 19 Working, 373 Not working. |
| `git diff --check` | 0 | No whitespace errors. |

A separate pre-existing workspace window test (`actual OMP boot writer closes on reload…`) did not complete in this environment because its `xdotool search` for the native folder dialog timed out; it does not exercise this scroll change. No human acceptance was performed for this package.

## Human acceptance needed

In a disposable Linux account/VM with installed OMP 19.6.1, inspect the package and hash before installing. Send a prompt that produces a long streamed reply while at the bottom: the newest text should remain visible without scrolling up. While it is still streaming, scroll up with the wheel; the view should stay where you placed it while new text arrives and **Jump to latest** should appear. Click **Jump to latest** and confirm the view returns to the tail and follows new deltas through completion. Record tester, date, exact package hash, OS and observed results; this document does not claim that human check was performed.
