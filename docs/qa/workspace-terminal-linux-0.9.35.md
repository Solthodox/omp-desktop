# Workspace tabs and Linux terminal: 0.9.35 — maintainer review

## Human report

On 2026-12-10, maintainer `Solthodox` installed and tested **Desktop 0.9.35** (`dist/omp-desktop-0.9.35-amd64.deb`, SHA-256 `a011954015de6dab3db0558eb90ad1295ec435c8b8a35a0d961e429ca5ca33e5`) on Linux amd64 with installed OMP 19.4.7, verifying the workspace tabs, embedded terminal (`clear`, `Ctrl+L`, shortcuts/UX), and fast switching back to conversations with an open terminal and chat history, and reported: “good all working. merge this contribution and mark everything as working”. This records the maintainer’s observation and acceptance, not an agent-performed human test. No personal project, profile path, conversation, or credentials are reproduced here.

Human acceptance covers Linux amd64 workspace tabs and the embedded per-chat Linux terminal (`desktop-terminal-panel`). macOS, Windows, left-docking (`desktop-chat-sidebar`), and the Browser tab (`desktop-browser-panel`) remain outside this sign-off.

## Scripted evidence

- **Source:** feature worktree based on desktop merge `9e97b4c443fcc23e2f47b5dceea027dbd1548802` (0.9.34); installed standalone [OMP 19.4.7](https://github.com/can1357/oh-my-pi/tree/b9b6b55799bc495990d761c4c5f9cd8043e12f9d). Includes the right-rail portion of `desktop-chat-sidebar`, not docking or Browser.
- **Surface:** structured Workspace rail and an isolated native xterm view running the local Linux account’s shell. Separate from OMP’s writer, tools and compatibility PTY. The shell is not sandboxed from the local user’s files. Linux amd64, Node 24.18.0, Electron 45.6.1, `/usr/bin/python3` with pidfd support.
- **Artifact:** `dist/omp-desktop-0.9.35-amd64.deb`, SHA-256 `a011954015de6dab3db0558eb90ad1295ec435c8b8a35a0d961e429ca5ca33e5`.
- **Isolation:** disposable HOME, Bash, two same-directory chat IDs and a different-project control, loopback providers, private Xvfb and D-Bus. No package installation, real transcripts, account login or personal CLI profile changes.

## Commands and outcomes

With `OMP_DESKTOP_TEST_CLI` set to the absolute installed executable and `OMP_DESKTOP_UI_TEST=1`:

| Command | Exit | Observed result |
| --- | --- | --- |
| `node --test desktop/features/chat/interactive/interactive.test.cjs desktop/features/subagents/renderer.test.cjs` | 0 | 13 passed. PTY, sideband isolation, resize, final output, paused-output/startup cleanup, and scoped child transcript and action races. |
| `node --test --test-concurrency=2 desktop/features/workspace/{workspace-tabs,workspace-terminal,subagents-ui,interactive-handoff}.test.cjs` | 0 | 6 passed. Both rail layouts, two real child details, preview and provisional shells, same-cwd and retained-writer isolation, and compatibility OMP showing without accepting input into the hidden shell. |
| `node --test desktop/features/workspace/chat-panels.test.cjs` | 0 | Both Git and Files passed, including failed cwd resolution, stale reads, and different chat scopes. |
| `node --test --test-name-pattern='a held writer stays live' desktop/features/workspace/daily-chat-workflow.test.cjs` | 0 | Both selected held-writer cases passed. |
| `npm run package:linux && npm run test:package-linux` | 0 | Debian amd64 artifact built; packaging check passed for the Chromium helper, AppArmor userns policy, and sandboxed launcher. |
| `node --test --test-concurrency=2 desktop/features/workspace/{workspace-tabs,workspace-terminal,subagents-ui}.test.cjs` with the extracted executable | 0 | 5 passed, none skipped. Actual input reached packaged Bash; verified `pwd -P`, TTY, resized dimensions, Ctrl+C, exit and restart, job survival while hidden, focus, and cancellation/confirmation. |

For the packaged run, extract with `dpkg-deb -x dist/omp-desktop-0.9.35-amd64.deb "$extract"` into a fresh directory and set `OMP_DESKTOP_TEST_BINARY="$extract/opt/OMP Desktop/omp-desktop"`. The passive-preview case compares the original journal bytes, leases and provider-call count before and after terminal work. The retained case refuses input to the old document, then reuses its same shell and still-running OMP writer on return.

Combined development run:

```sh
node --test --test-concurrency=2 \
  desktop/features/workspace/{workspace-tabs,workspace-terminal,subagents-ui,chat-panels,generated-html-preview,interactive-handoff,first-run}.test.cjs \
  desktop/features/sessions/session-navigation.test.cjs
```

Exit 0: 15 passed, none skipped. The navigation fixture now parks the stale draft before switching profiles and tests busy-disconnect refusal by checking the original writer PID, lease, and provider-call count. The suite reaches the stale cursor, selection and resume refusals, and confirms writer isolation and the original journal round trip. Retained busy-chat switching is exercised separately with the real writer and workspace terminal.

Both roadmap checks exited 0: `python3 -B -m unittest discover -s scripts -p 'test_*.py'` passed 40 tests; `python3 -B scripts/check_parity.py` validated 392 feature rows and 59 documentation pages.

### 2026-12-10 terminal UX follow-up

Added `TERM=xterm-256color` and `COLORTERM=truecolor` to `shellLaunch()`, enabled `setIgnoreMenuShortcuts(true)` on terminal views, added bounded `Ctrl+Shift+C`/`V`/`K` and native Copy/Paste/Clear context menu, removed the resize-drag hide flicker, raised scrollback to 5,000 lines, and added a 16-color dark ANSI theme.

- `npm test`: exit 0 (131 passed, 0 failed, 86 UI-gated skipped).
- `npm run package:linux && npm run test:package-linux`: exit 0 (`dist/omp-desktop-0.9.35-amd64.deb`, SHA-256 `a011954015de6dab3db0558eb90ad1295ec435c8b8a35a0d961e429ca5ca33e5`).
- Live extracted-`.deb` Electron verification (disposable `HOME`, `OMP_PROFILE=qa`, `SHELL=/bin/bash`): verified `TERM=xterm-256color`, `COLORTERM=truecolor`, `clear` exit 0 + viewport clear, `Ctrl+L` viewport clear, `Ctrl+W`/`Ctrl+R` staying in the shell, and `Ctrl+Shift+C` copying without interrupting a foreground `sleep` job followed by single-paste `Ctrl+Shift+V`.
- Note: `Xvfb` and `xdotool` were not installed on this machine, so the full `privateDisplay` Electron suite (`workspace-terminal.test.cjs` / `workspace-tabs.test.cjs`) was not re-run here and should be re-run in CI or an `Xvfb`-equipped environment.

## Human recipe reference

For reproducing the Linux walkthrough on a disposable fixture, see the [Workspace tabs and Linux shell recipe](../../CONTRIBUTE.md#test-workspace-tabs-and-the-linux-shell). macOS and Windows remain pending.

## 2026-12-24 follow-up: workspace zoom (scripted, not a new human sign-off)

On Linux amd64 with OMP 19.6.1, Node 24.18.0 and Electron 45.6.1, the
`desktop-terminal-panel` fixture uses a disposable profile, private Xvfb/D-Bus,
and a real Bash PTY. Run from the source tree:

```sh
OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" \
  node --test --test-name-pattern='stays inside the slot' desktop/features/workspace/workspace-terminal.test.cjs
```

The previous host passed CSS pixels directly to a native view; the fixture
failed at Ctrl+- before the fix. The fixed host uses the owning workspace
renderer’s page zoom (not the monitor’s pixel scale), as the browser panel
does. The test checks native dimensions and physical pointer hits on either
side of the left and top edges, including after rail resizing and zooming while
the terminal is hidden. It checks that hidden input is refused and that the
same shell PID and variable survive reopening. No real profile or provider is
used. For a manual retest, open **Workspace → Terminal**, run `echo $$`, zoom
the workspace out and in, drag the divider and switch away and back. The prompt
should stay inside the panel, accept input there, and return the same PID.

The same zoom regression passed in the inspected Debian amd64 build
`dist/terminal-zoom-fix/omp-desktop-1.0.0-amd64.deb` (10.7 seconds; SHA-256
`d18e07c25948ae064ff7cfa41d01086ef7e2bdac731fcbb3c66301daa6e691b8`).
The package was not installed for this test.

Wider source check: 9/11 passed (browser layout, workspace regressions and
terminal UI). Two failures predate this change: the existing new-chat modal
assertion also failed in the preceding active-filter build, and the shell
clear-marker check timed out at the same assertion on pristine source
`861b54e`. The clear/shortcuts test passed in both the preceding and new
packaged binaries. The zoom, rail resize, saved and retained shell cases passed.
Syntax, diff, parity and all 40 offline roadmap checks passed.
