# Combined native workspace enhancements — 2026-12-24

Candidate code at `bdd9cd0`, based on merged main `b1f0968` (Usage ring PR #80). Four contributions tested using installed OMP 19.6.1, disposable profiles, deterministic local provider and private Xvfb, with no personal journals or credentials. No claim of real-provider review quality or human acceptance.

- [Chat fork](native-chat-fork.md): native RPC fork from an idle, verified connected chat; reconnect explicitly from a preview. Source preserved, child and parent navigation verified; held preview cannot implicitly open a writer.
- [Text selection actions](chat-selection-actions.md): editable quote to main or OMP native BTW side chat, no send until explicit action.
- [Plugins explorer](plugins-explorer.md): installed inventory, native cached catalog discovery, confirmed marketplace registration and scoped local install. Remote marketplace fetch remains untested.
- [Code Review](code-review.md): native bundled local review workflow for uncommitted changes, base branch, and recent commit; confirmed one native request admission with fixture provider, empty/declined no review request, original draft retained.

## Agent-run verification

- Combined default `npm test`: 527 pass, 153 opt-in skips, 0 fail. Offline Python checks: 40/40; parity, syntax and whitespace checks passed.
- Combined source native/renderer focused run: 37/40 passed with three concurrent Electron timing failures. The same unchanged three tests passed serially (3/3). Native fork and both selected-text paths also independently passed on installed OMP. Earlier unrelated conversation/image/lease test failures reproduced on unchanged main; not concealed or treated as new feature results.
- `npm run package:linux -- --config.directories.output=dist/native-workspace-enhancements`: exit 0. `node scripts/check-linux-package.cjs dist/native-workspace-enhancements/omp-desktop-1.0.0-amd64.deb`: exit 0; ASAR and unpacked helper presence checked for all features.
- Packaged UI tests using `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" OMP_DESKTOP_TEST_BINARY="$PWD/dist/native-workspace-enhancements/linux-unpacked/omp-desktop"`: selected text, Plugins, Usage and Code Review 4/4 pass serially. Both `native reply fork` cases 2/2 pass on unchanged repeat after an initial temporary fixture-directory ENOTEMPTY cleanup race. No behavioral assertion failed in that run.

Package SHA-256: `6fa658d455b3d87ddb89f2a74e763498fa0da5e955e26e65c33e1ed9107c6555`. All human gates remain pending; no package installation or remote publishing performed for these four features.

## Sidebar polish (2026-12-24)

Workspace navigation uses one shared flat style, consistent icons and spacing, New chat first, and only the active Dot or Plugins destination gets a persistent highlight. Dot visibility and connection badge are unchanged. No new IPC, theme assets, permissions or registry changes. Linux amd64, installed OMP 19.6.1, disposable profile/project and private Electron display: `OMP_DESKTOP_TEST_CLI="$HOME/.local/bin/omp" OMP_DESKTOP_UI_TEST=1 node --test --test-concurrency=1 desktop/features/plugins/plugins-ui.test.cjs desktop/features/codex-dot/codex-dot-ui.test.cjs desktop/features/review/review-ui.test.cjs` (4/4 pass). The packaged Plugins and Dot tests passed 3/3 with `OMP_DESKTOP_TEST_BINARY="$PWD/dist/native-sidebar-polish/linux-unpacked/omp-desktop"`. Scripted tests assert order, flat inactive fill, aligned icons, active selection and unchanged navigation; inspected synthetic UI screenshot. Offline 40/40, parity, syntax, diff, package build/inspection passed. Debian candidate SHA-256 94f002e618a28f1d845e24dad0cd9d2aa421244aae73386ef211471f7f01842e. No human sign-off or installation.

## Provider SVG marks and Codex Store adoption (2026-12-24)

42 passive local SVGs from pinned MIT-licensed OpenCode UI with adjacent LICENSE/NOTICE; deterministic original SVG fallback for unknown provider IDs, including custom/extension providers. Native identity, credentials and sign-in logic unchanged. Actual installed OMP 19.6.1 provider roster, image decoding, group/method dialogs, custom marks, filters, synthetic API-key/OAuth, logout and cancellation passed **3/3** on the packaged Electron binary after explicitly isolating synthetic credentials from the OS keyring and portal, and adding bounded private-fixture teardown retry. Earlier runs timed out in native fixture setup/sign-in or failed during temporary directory cleanup; the final isolated run passed. No personal credentials. Codex catalog scope and tests: [Plugins explorer](plugins-explorer.md). Linux amd64 candidate built/inspected, SHA-256 `7a1976f36ea7673be52573e094f11a1a2d422efcc55575176de8aef49a138c5b`, `dist/native-provider-marks-codex-store/omp-desktop-1.0.0-amd64.deb`. No actual installation or human acceptance performed.
