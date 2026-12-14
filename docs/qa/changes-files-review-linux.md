# Changes and Files review on Linux

This candidate builds on the local 0.9.75 worktree and exercises
`desktop-git-panel`, `desktop-file-panel` and `desktop-project-files`.
The OMP source baseline is `cb67fc9fe65eda84e9c237e872c14e61d941cfcc`.
Run desktop tests with the installed OMP 19.6.1 and the standalone 19.4.7
compatibility binary. Both use disposable profiles, worktrees and a loopback
provider. The review itself reads Git and files through the selected workspace
handle and can run while a saved chat is in preview.

The list counts tracked lines against HEAD. Staged and unstaged views show their
separate patches, including added and removed lines with independent numbering.
Untracked files open in Files via their list entry and have no tracked patch.
Binary changes, unmerged entries and truncated patches are labeled. A staged
line is mapped through unstaged changes before opening the working file. When
the line has been removed or the mapping is unavailable, Files opens without
a target line. Files remains confined to the chat's recorded directory, even
when Git reports changes elsewhere in the enclosing worktree.

## Scripted checks

Set `OMP_DESKTOP_TEST_CLI` to the absolute path of the intended CLI executable.
Run the focused command for each version with `Xvfb` and `xdotool` on PATH.
The package has its own output folder so earlier local builds are preserved.

```sh
npm test
python3 -B -m unittest discover -s scripts -p 'test_*.py'
python3 -B scripts/check_parity.py
OMP_DESKTOP_UI_TEST=1 node --test --test-concurrency=2 \
  desktop/features/{git,files}/*.test.cjs \
  desktop/features/workspace/{workspace-tabs,chat-panels,generated-html-preview}.test.cjs
npm run package:linux -- --config.directories.output=dist/file-review
npm run test:package-linux -- dist/file-review/omp-desktop-0.9.75-amd64.deb
```

### Results

| Check | Exit | Observation |
| --- | --- | --- |
| `npm test` | 0 | 201 passed, 88 integration cases skipped with integration flags unset |
| Python offline suite and roadmap checker | 0 | 40 tests passed and 392 ledger rows validated |
| Changed JavaScript syntax and `git diff --check` | 0 | Passed |
| Focused Git, Files and Workspace suites with OMP 19.4.7 | 0 | 25 passed |
| Focused Git, Files and Workspace suites with OMP 19.6.1 | 1, then 0 on focused rerun | 24 passed initially. The Files test asserted layout before Chromium applied the viewport change. After waiting for the compact layout, both cross-worktree panel tests passed. |
| Updated multi-hunk review test with OMP 19.6.1 and OMP 19.4.7 | 0 | Passed on each CLI, including the staged-to-working-file line mapping, narrow keyboard navigation and preserved hunk |
| Debian build and validation | 0 | Sandbox helper, AppArmor policy and launcher validated |
| Extracted Debian build under Xvfb with OMP 19.6.1 | 0 | The new multi-hunk review test passed |
| Generated HTML browser smoke test, OMP 19.4.7 and 19.6.1 | 1 | Timed out waiting for the fixture browser. The same test failed on base `9c76765` with OMP 19.4.7. |

The package SHA-256 is
`d6e8c5e4df0147379e0917b71a473fbc066d9b3659319602843d76e7e977fa9e`.
The packaged test captures `split-diff.png` and `full-file.png` in the
local `dist/file-review` directory.

## Human verification pending

1. Launch the candidate with a disposable profile and two seeded chats on
   different worktrees. Open **Changes** from the activity card. Compare the
   workspace list and staged and unstaged patches with Git for the same cwd.
2. Open a renamed file and a file with staged and unstaged changes. Switch
   between Unified and Split. Select a hunk, open a numbered line in Files,
   search for text, then return to the same diff. Try a deleted file and a
   binary change.
3. Open a verified chat reference with a line number. Verify target
   highlighting and check an image preview. Try a missing path and a symlink.
4. Repeat at narrow and wide workspace widths using the keyboard. Check that
   Back returns focus to the selected file. Switch chats while a preview loads
   and check that the previous chat's contents do not appear.
5. Compare files and the Git index before and after review and record the
   build, CLI version, platform, date and observed behavior. Keep ledger
   statuses unchanged until the human and scripted evidence gates are met.
