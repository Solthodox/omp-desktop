# Responsive workspace · Linux 1.0.0+polish.2

2026-12-17 · Agent checks only. Human verification is pending. No change to parity status.

## Scope and build

This is a renderer-only refinement of [polish.1](inline-search-drafts-linux-1.0.0-polish.1.md) for the structured desktop workspace. Roadmap scope: `host-accessibility`, `host-workspace`, `composer-complete`, `session-search`. Upstream pin: `cb67fc9fe65eda84e9c237e872c14e61d941cfcc`. Environment: Ubuntu amd64, Node 24.18.0, installed OMP 19.6.1, Electron 45.6.1, Xvfb. No new permissions or dependencies.

The candidate is `dist/polish-2/omp-desktop-1.0.0+polish.2-amd64.deb` (SHA-256 `c88e024ffc906764f33b232a3a34b6866035d75b4987e1ff2abf04b7c3caaa30`). It was extracted, not installed. All 193 desktop files in its ASAR matched the source byte for byte. Only `workspace/renderer/{index.html,style.css}` and `sessions/explorer.css` differ from polish.1 at runtime. Both earlier installers retained their original hashes. The local installation still reports 1.0.0.

## Observed changes

The installed 1.0.0 executable and the extracted candidate were launched in isolated profiles on private displays using the repository's Electron helper and a loopback text provider. The visual comparison used a 32K local test model, generated projects and synthetic chats. The automated test path is not a manual system-menu launch.

- At 1366×768 with Workspace expanded to its keyboard maximum, the chat pane measured 526 px. The old header, assistant and composer each measured 138.875 px. The candidate measures 446.016 px: one composer toolbar row, with the three content edges still aligned. At normal widths the content stays window-centered.
- At 1024×680 the narrow Workspace uses compact rows instead of oversized cards. All ten available tools fit when Side chat is present. Wider panes use a grid with separate icon and text areas. Read-only badges stay on one line.
- The empty chat now shows the heading, command and mention hints, and Workspace settings at 480×350 and 360×480. Previously the 480×350 view clipped the logo and scrolled the useful content out of view.
- The slash list opens above the composer. At 480×350 with reduced motion, nine successive Down-arrow selections remained visible, hit-testable and above the keyboard guide. Session selection, project labels, focus, multi-line search titles, placeholders and disabled Send have distinct treatments.

## Reproduction and results

```bash
npm test
python3 -B -m unittest discover -s scripts -p 'test_*.py'
python3 -B scripts/check_parity.py
git diff --check
npm run package:linux -- --config.directories.output=dist/polish-2 --config.extraMetadata.version=1.0.0+polish.2
deb=dist/polish-2/omp-desktop-1.0.0+polish.2-amd64.deb
npm run test:package-linux -- "$deb"
extract=$(mktemp -d)
dpkg-deb -x "$deb" "$extract"
export OMP_DESKTOP_TEST_BINARY="$extract/opt/OMP Desktop/omp-desktop"
export OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)"
ui() { xvfb-run -a -s '-screen 0 1600x1000x24' node --test "$@"; }
ui --test-concurrency=2 desktop/features/workspace/{composer-layout,workspace-tabs,daily-chat-workflow}.test.cjs
ui --test-concurrency=1 --test-name-pattern='drafts restore text' desktop/features/workspace/daily-chat-workflow.test.cjs
ui --test-name-pattern='saved-chat search pages' desktop/features/sessions/session-library.test.cjs
```

All build, package, ordinary CI, whitespace and offline commands exited 0. The package check covered the launcher, Chrome sandbox and AppArmor policy. 219 ordinary tests passed, with 101 gated cases skipped. All 40 offline checks passed and the roadmap checker validated 392 IDs.

The concurrent workspace command exited 1: 15/16 cases passed. The text, selection and PNG draft case timed out in the first saved-chat switch waiting for the editor to become ready (before the PNG assertions). The same unmodified case passed on the separately run command above, exit 0. No timeout or assertion was changed. Thus all 16 workspace cases passed across runs, not in a single clean batch.

The independent 55-chat search check exited 0, including active-branch results, writer-free previews and stale navigation refusal. Archive import and pin concurrency/history were outside this pass; see the earlier QA note for the two outstanding harness limitations.

## Manual test recipe (not yet performed by a person)

Use a disposable profile on a test account. Open a chat, give the Workspace splitter keyboard focus, and press End. Verify that the header, reply and composer stay aligned and readable. Maximize the Sessions splitter too, then return both splitters to Home. Check Files and Git read-only labels. With a new chat at 480×350, confirm that Workspace settings is visible without scrolling. Type `/`, navigate to a later command with Down, and press Escape without sending. Confirm that at 1024×680 the tool chooser is accessible and at normal desktop size the chat is centered.
