# Three-pane workspace budget · Linux 1.0.0 candidate

2026-12-18 · Automated and visual checks using disposable profiles only. No parity or human sign-off status changed.

The old divider budget reserved 360 px for the center pane. On top of that, chat padding could mirror an unequal rail to center against the entire window. The candidate centers the chat header, transcript and composer in the actual remaining pane. It uses small balanced gutters until the reading-width cap applies, and only reserves extra space on the side occupied by a visible wide Activity card.

Above 960 px, the docked center reserves 49% of available width, clamped between 540 and 704 px. The room beyond that floor determines the rail maxima; the actual center can be wider if the rails are not at their maxima. Sessions and Files keep their preferred divider widths when the layout temporarily clamps them. At 960 px or less, the Sessions and Workspace buttons show one full-width pane at a time, without remounting the conversation.

## Independent before/after measurements

Linux amd64, Electron 45.6.1 and OMP 19.6.1, with an isolated profile, a synthetic chat, an unsent draft and real Files entries. Measurements use CSS pixels. Before is the installed app; after is this checkout. Both dividers were moved to End at 1366 px, then the width was reduced without moving the dividers again. Screenshots were saved as `omp-pane-before-20261218.png` and `omp-pane-after-20261218.png`.

| Viewport | Old center / composer | New center / composer |
| ---: | ---: | ---: |
| 1366 (Files at max, Sessions at default) | 526 / 446 | 712 / 651 |
| 1366 (both at max) | 361 / 310 | 670 / 611 |
| 1280 (both expanded) | 360 / 309 | 628 / 570 |
| 1100 (both expanded) | 361 / 310 | 541 / 487 |
| 1024 (both expanded) | 361 / 310 | 541 / 487 |
| 961 (both expanded) | 361 / 310 | 541 / 487 |

The default-width 1366 px center was already 812 px; removing unequal gutters widened the composer from approximately 698 to 746 px without changing either rail. At 960 and 768 px, the conversation occupies the full viewport when neither full-width side panel is selected. On very wide windows, extra space becomes symmetric margins after the line-length cap, not additional text width.

## Verification

```sh
OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$HOME/.local/bin/omp" \
  node --test desktop/features/workspace/composer-layout.test.cjs
node --check desktop/features/workspace/rails.js
node --check desktop/features/workspace/composer-layout.test.cjs
git diff --check
```

The focused real Electron test and the two syntax checks and whitespace check exited 0. The Electron test exercises 961, 1024, 1280, 1366, 1440 and 1920 px using actual divider keyboard events, as well as compact full-width panels, menu clicks, the active file preview, draft, and transcript scroll retention. Browser's explicit fullscreen mode is unchanged. This change was tested in Linux Electron, not manually on macOS or Windows.

### Packaged candidate and neighboring checks

`dist/workspace-layout/omp-desktop-1.0.0-amd64.deb` was built and passed the Debian package check, both exit 0; its rail and style files matched the tested checkout. SHA-256: `f93ae97e06e5bd0e98fb1989f1c9f8498808e80369d5191ded40a3d1ba7b6fa0`. Neither the installed app nor preceding packages were replaced.

```sh
npm run package:linux -- --config.directories.output=dist/workspace-layout
node scripts/check-linux-package.cjs dist/workspace-layout/omp-desktop-1.0.0-amd64.deb
export OMP_DESKTOP_TEST_BINARY="$PWD/dist/workspace-layout/linux-unpacked/omp-desktop"
export OMP_DESKTOP_TEST_CLI="$HOME/.local/bin/omp" OMP_DESKTOP_UI_TEST=1
node --test --test-concurrency=1 --test-reporter=tap desktop/features/workspace/{composer-layout,workspace-tabs}.test.cjs
node --test --test-reporter=tap --test-name-pattern='autoresearch reviews recorded' desktop/features/workspace/workspace-tabs.test.cjs
node --test --test-reporter=tap --test-name-pattern='saved preview keeps its real shell' desktop/features/workspace/workspace-terminal.test.cjs
```

The combined package run was 5/6 (exit 1): compact Autoresearch Back focus timed out once at `workspace-tabs.test.cjs:343`. That test passed when rerun in isolation on both the package and the installed baseline (1/1 each, exit 0). All five workspace-tabs tests also passed in a checkout run. The targeted packaged terminal regression passed (1/1, exit 0), including real PTY resize and preserved session. `node --check` on `rails.js`, `composer-layout.test.cjs` and `workspace-terminal.test.cjs`, `git diff --check`, `python3 -B -m unittest discover -s scripts -p 'test_*.py'` (40 tests) and `python3 -B scripts/check_parity.py` all exited 0.

The wider checkout window/terminal runs also exposed existing non-green CLI/settings, new-chat and modal cases, not a layout failure. Both `window.test.cjs` failures were reproduced against the installed baseline at lines 61 and 224 (exit 1); the older unfiled-terminal new-chat modal check also failed on the baseline. No existing journals were used to test or reproduce any of these cases.
