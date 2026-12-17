# Inline search and file-only drafts · Linux 1.0.0+polish.1

2026-12-17 · agent-run checks, **not human acceptance**. Roadmap scope: `session-search`, `composer-history`, `composer-complete`, `chat-queue`, `host-accessibility`. No overall parity status change. Desktop structured chat on Ubuntu 26.04 amd64, Node 24.18.0, installed OMP CLI 19.6.1. Upstream roadmap pin: `cb67fc9fe65eda84e9c237e872c14e61d941cfcc`. Requires the installed CLI, Electron dependencies, Xvfb and desktop test helpers. No new privileges, credentials, or remote services.

## Baseline and candidate

The installed `omp-desktop` package was 1.0.0. Its launcher runs `/opt/OMP Desktop/omp-desktop`. The installed, original .deb and original unpacked `app.asar` all had SHA-256 `0061c12699a0a2cc0efd0f3c0aa74a08fa7fd58b8379ca0b49473d428b8dfa7b`. All 193 packaged desktop files matched the checkout before the change. The original .deb SHA-256 was `0cc99ffb228c4f24fb66b7fc5af112130b8975af3a9ebcd7007a364dd1a04ac0`.

The separate candidate `dist/polish-1/omp-desktop-1.0.0+polish.1-amd64.deb` had SHA-256 `ff48ca175506a80e7102f4c3233293de4af341252498c4bb815c1acde45a2d83`. All 193 packaged desktop files matched the edited tree at build time; eight differed from the installed build. The candidate was extracted, **not installed**. Later edits or rebuilds require their own checks.

- Installed sidebar search showed an error on a successful query: the visible handler expected `matches` instead of `hits`. The candidate uses one inline controller for results, paging, keyboard selection and the read-only jump to a matched message. Escape returns focus to the search trigger.
- Switching chats used to lose an unsent draft containing just a file. The candidate parks it under its filename, restores attachments independently per chat, and keeps files when editing queued prompts. Changing an unfinished file mention invalidates the previous choices immediately.
- The composer grows with multiline drafts, scrolls at its cap and shrinks again. Holding Enter no longer adds a newline or submits another turn.

## Verification

Disposable HOME, project and profile, loopback provider, private virtual displays. UI tests select the actual binary with the repository's Electron harness and temporary user-data directory; the harness's test-only flags do not replace a normal system-launch check. No personal sessions used.

```bash
npm test
python3 -B -m unittest discover -s scripts -p 'test_*.py'
python3 -B scripts/check_parity.py
git diff --check
npm run package:linux -- --config.directories.output=dist/polish-1 --config.extraMetadata.version=1.0.0+polish.1
deb=dist/polish-1/omp-desktop-1.0.0+polish.1-amd64.deb
npm run test:package-linux -- "$deb"
```

All six checks/build steps exited 0: 219 ordinary tests passed, 101 gated cases skipped; 40 roadmap tests passed; 392 roadmap IDs validated. The packaging check covered the launcher, sandbox helper and AppArmor metadata.

Recorded UI commands in Bash. To run only search, use `--test-name-pattern='saved-chat search pages'` against the session-library file; the negative expression below did not filter as intended.

```bash
extract=$(mktemp -d)
dpkg-deb -x "$deb" "$extract"
export OMP_DESKTOP_TEST_BINARY="$extract/opt/OMP Desktop/omp-desktop"
export OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)"
ui() { xvfb-run -a -s '-screen 0 1600x1000x24' node --test "$@"; }
ui --test-concurrency=2 --test-name-pattern='^(?!restore imports|session pins are shared)' \
  desktop/features/workspace/{composer-layout,daily-chat-workflow,workspace-tabs}.test.cjs \
  desktop/features/sessions/session-library.test.cjs
ui --test-concurrency=1 --test-name-pattern='a held writer stays live' \
  desktop/features/workspace/daily-chat-workflow.test.cjs
OMP_DESKTOP_TEST_BINARY='/opt/OMP Desktop/omp-desktop' ui --test-concurrency=2 \
  --test-name-pattern='restore imports|session pins are shared' desktop/features/sessions/session-library.test.cjs
```

- **Candidate, exit 1:** the negative pattern did not exclude the older scenarios on this Node version. 16 of 19 passed on the first run, including title/message paging over 55 saved chats, stale navigation refusal, file-only drafts and queue editing, mention refusal, streaming, retry, usage, tabs and composer layout at 1280×800, 1550×800, 961×650 and 480×350.
- **Candidate serial rerun, exit 0:** both background-writer scenarios passed, including returning via a saved row after background completion. The first run had timed out waiting for the editor during initial chat selection. That makes 17 distinct passing scenarios across the runs, not a fully green suite.
- **Installed comparison, exit 1:** the other two failures reproduced at the same steps on installed 1.0.0. Archive restore tries to click a hidden control before leaving first-run setup and opening Settings → Archived chats. The pin test dereferences a removed `.row-actions` sibling instead of the current `.row-hover-actions` controls.
- **Separate candidate UI smoke, exit 0:** found an inline title match, switched chats and saw the parked filename, pinned then unpinned the synthetic saved chat, and reached a visible enabled Restore archive button under Settings → Archived chats without an additional provider call. This does **not** verify archive import or full cross-CLI pin concurrency.

## Human follow-up (not performed)

On a disposable profile, use Up/Down and Enter to open a matching saved message. Check Escape and return focus. Attach a file without text in a new chat, visit another chat, return to the unsent draft and confirm the filename. Queue and edit a file-only prompt during a reply. Paste a long draft in a narrow window; check the send button remains reachable and one held Enter cannot submit twice. Record OS, exact package hash, tester, date and observed results separately.
