# Files icons, source coloring and OMP Changes — Linux 1.0.0 candidate

2026-12-16 · branch `feat/file-visualization-1.0.0` from `main` at `a2dbbaf` · installed OMP `19.6.1` · Linux amd64 · structured desktop workspace.

Package from this test run: `dist/omp-desktop-1.0.0-amd64.deb` · SHA-256 `4a2de9272df816b97179044f8e97ab59763285e407a48c871f24eb1f9969e41f` (built and checked, not installed; superseded by the browser-popup rebuild described in [browser-popups-linux-1.0.0.md](browser-popups-linux-1.0.0.md)).

The candidate adds file-type badges to Git/Files, read-only bounded source coloring in Files, and a separate Changes workspace tab for completed OMP `edit` and `write` projections in the verified chat. The latter does **not** monitor the filesystem, infer Git status or open paths. Proposed, denied, failed and redacted changes are excluded; writes without a projected diff show their path and an explicit no-diff note. Git still shows the staged/unstaged worktree. The visible Disconnect actions were removed; continuation decline and window-close release remain.

## Agent-run evidence (not human acceptance)

All Electron checks used the installed `omp` with disposable projects, profile, local provider and Xvfb. No real chat or credentials were used.

| Command | Exit | Observation |
| --- | ---: | --- |
| `npm test` | 0 | 209 passed, 95 gated skips, no failures. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | 40 passed; disposable CLI export agreed with fixture. |
| `python3 -B scripts/check_parity.py` | 0 | 392 distinct features; statuses unchanged. |
| `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test desktop/features/workspace/chat-panels.test.cjs desktop/features/workspace/workspace-tabs.test.cjs desktop/features/tools/rpc-tools.test.cjs` | 0 | 8/8 passed: Git/Files workspace flows and live/reopened OMP tools in disposable fixtures, including source badge/token and denied/write/edit Changes checks. |
| `npm run package:linux` / `npm run test:package-linux` / `git diff --check` | 0 | 1.0.0 amd64 Debian package rebuilt after runtime changes; sandbox helper, AppArmor policy and desktop entry verified. |

An additional broader gated session-navigation run reported two failures: one test still referenced an obsolete `#settings-summary` element (updated in this branch, but its later stale-catalog expectation still fails), and the held-writer lease assertion observed no lease despite a running writer. This is **not** a passing session-navigation gate; investigate separately before claiming that suite. The first Files badge assertion initially raced the asynchronous preview and was corrected to wait for its text; a separate Git fixture-cleanup `ENOTEMPTY` occurred on one rerun. Neither is human in-app proof.

## Human acceptance needed

In a disposable Linux account or VM with installed OMP 19.6.1, inspect the package and SHA before installing. Open two disposable saved chats, one in a non-Git directory. In Files, preview JS/TS with keywords, numbers and comments, plus HTML-looking text: verify literal text only and correct badges. In Git, compare staged and unstaged changes. In the non-Git chat, drive an approved write and edit and a denied edit through OMP: Changes should show only completed paths and applied diff, and still show them after reopening the chat. Switch chats to verify no stale OMP changes. Verify no Disconnect button in chat info or the profile menu, and close the window to verify the writer releases. Record tester, date, exact build hash, OS, and observed results for maintainer review. **No human acceptance has been performed here**; `desktop-file-panel`, `desktop-git-panel` and `desktop-tool-feed` remain `Not working` in the ledger.
