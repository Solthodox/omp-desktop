# Linux workflow checks for desktop 0.9.75

The candidate started from desktop commit `9c76765` on Linux amd64. The principal
OMP source pin is `cb67fc9fe65eda84e9c237e872c14e61d941cfcc`. The historical
19.4.7 settings and workspace pin is `b9b6b55799bc495990d761c4c5f9cd8043e12f9d`.
Runtime tests use the installed OMP 19.6.1 and a separate OMP 19.4.7 compatibility
binary. Profiles, repositories, journals, model servers and X displays are
disposable. The activity card uses OMP's theme and existing navigation controls.

| Area | Ledger IDs and required surface |
| --- | --- |
| Question delivery and review | `tool-ask`, `host-dialogs`, `host-transport` and `plan-refine` through the embedded OMP writer and an isolated desktop form |
| Settings and picker | `shared-config` and `models-selection` through the installed CLI's Settings and session APIs |
| Side chat and workspace | `chat-btw`, `desktop-chat-sidebar` and `desktop-agent-panel` through the selected writer and its workspace tabs |
| Activity | `desktop-tool-feed` and `desktop-git-panel` through the conversation and read-only workspace inspection |

The Git totals compare tracked lines to HEAD, including staged and unstaged
edits. The changed-file count can include untracked files. Terminal-only
settings appear in the full inventory with a terminal-only label and no
editable value. Provider-specific reasoning behavior requires verification
with the affected provider.

## Scripted evidence

Run the tests from the desktop worktree. Set `OMP_DESKTOP_TEST_CLI` to the
absolute path of each OMP executable for the native tests. Put `Xvfb`, `xdotool`
and `xclip` on PATH for Linux UI checks.

```sh
npm test
python3 -B -m unittest discover -s scripts -p 'test_*.py'
python3 -B scripts/check_parity.py
OMP_DESKTOP_UI_TEST=1 node --test --test-concurrency=3 'desktop/features/**/*.test.cjs'
OMP_DESKTOP_UI_TEST=1 node --test --test-concurrency=1 \
  desktop/features/workspace/{interactive-ask,interactive-handoff,plan-ui,plan-review,workspace-tabs,settings-ui,subagents-ui,settings-workflow}.test.cjs \
  desktop/features/{settings/live-settings-workflow,chat/interactive/interactive-resume,chat/side-chat-panel}.test.cjs
npm run package:linux
npm run test:package-linux
fixture_package_dir="$(mktemp -d)"
dpkg-deb -x dist/omp-desktop-0.9.75-amd64.deb "$fixture_package_dir"
OMP_DESKTOP_TEST_BINARY="$fixture_package_dir/opt/OMP Desktop/omp-desktop" \
  OMP_DESKTOP_UI_TEST=1 node --test --test-concurrency=2 \
  --test-name-pattern='activity changes navigate|Plan ask keeps' \
  desktop/features/workspace/{workspace-tabs,interactive-ask}.test.cjs
```

### Results

| Check | Exit | Observed result |
| --- | --- | --- |
| `npm test` | 0 | 195 passed and 87 integration cases skipped with integration flags unset |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | 40 passed |
| `python3 -B scripts/check_parity.py` | 0 | 392 distinct features and 59 docs pages |
| `node --check` on changed JavaScript and `git diff --check` | 0 | Syntax and whitespace checks passed |
| Full integration command on base `9c76765` with OMP 19.4.7 | 1 | 241 passed, 35 failed and one skipped |
| Full integration command during implementation with OMP 19.4.7 | 1 | 249 passed and 28 failed |
| Full integration command during implementation with OMP 19.6.1 | 1 | 240 passed, 30 failed and seven skipped. The composer-command test process had to be terminated after a hang. |
| Focused integration command with OMP 19.6.1 | 0 | 23 passed |
| Focused integration command with OMP 19.4.7 | 0 | 23 passed |
| Packaged Plan Ask with Settings opened while the form is hidden | 0 | Passed with both CLI versions. The form retained its inputs and the provider received the answer once. |
| `npm run package:linux` and `npm run test:package-linux` | 0 | Built the amd64 Debian package and validated its launcher, sandbox helper and AppArmor policy |

The failing full runs include saved-chat management, composer commands and
media presentation. Those areas also had failures on the base revision with
19.4.7. The 19.6.1 full run also reported OMP writer and session fixture
failures. These runs do not establish a clean release gate.

The focused cases cover exactly one provider receipt after an injected Ask
transport refusal, active Plan inventory reads, mutation refusal while an
Ask is waiting, role edits and race protection, saved writer handoff and
native Plan review. Electron fixtures checked the 300-pixel card and Git
totals, new workspace tabs from Side chat, compact behavior and navigation
at 1572, 960 and 560 pixels. The extracted Debian binary passed both the activity and Plan Ask checks
under Xvfb using the test harness. The package SHA-256 is
`4a988e421f8d724b9883e784ba424e6f4963e59b3814e7b7d45b5f2950ff1ed3`.

## Human verification pending

1. Use a disposable profile and a local fixture model. Enter Plan mode and
   switch between a model with adjustable effort and one without it. Check the
   chosen model and effort in the following reply and after resuming through OMP.
2. Ask two questions in sequence. Type a partial answer, hide the form, open
   Settings and switch to another chat. Return, restore the form and submit.
   Repeat with a simulated transport failure and exercise Retry, Cancel and Stop.
   Confirm the corresponding tool outcome in the conversation and journal.
3. Open All settings in preview, during a live reply and during Plan mode.
   Traverse all pages and use a category and search. Verify credentials stay
   redacted and active-turn mutations are refused.
4. Revise a plan, interrupt a second revision and continue. Save and approve
   a fresh execution context. Confirm the new journal has its own Side chat
   topics. Confirm the original journal still has its original topics.
5. Open Side chat, attach a file and refuse the submission using a disposable
   invalid path. Check the draft and attachment remain, then correct the path
   and retry. Create a new workspace tab while Side chat is selected.
6. Compare the wide workspace card, compact trigger and open narrow card
   with the reference interaction. Open Git changes, a source and a result.
   Modify a tracked file, return focus and check additions and deletions.
   Switch chats and confirm each card shows the selected workspace's evidence.

Record the tested revision, date, platform, CLI version, observed results and
any refusals. Roadmap statuses keep their existing evidence requirements.
