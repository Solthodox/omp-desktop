# Autoresearch candidate 1.0.0 on Linux

Contribution `autoresearch-experiment`, based on local `main` at `905d48d`.
The OMP behavior reference is `cb67fc9fe65eda84e9c237e872c14e61d941cfcc`,
`packages/coding-agent/src/autoresearch/`. The implementation calls the installed
extension command and reads schema version 1 using SQLite read-only mode through
an isolated installed-OMP helper. It does not construct OMP's writable storage
class. Source was consulted for behavior; no upstream implementation was copied.

## Scripted checks

All CLI fixtures use disposable homes, profiles and projects. Record the exact
binary with `OMP_DESKTOP_TEST_CLI`; the tested binaries are OMP 19.6.1 and 19.4.7.

```sh
npm test
OMP_DESKTOP_TEST_CLI=/absolute/path/to/omp node --test desktop/features/autoresearch/*.test.cjs
OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI=/absolute/path/to/omp node --test desktop/features/autoresearch/renderer.test.cjs
OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI=/absolute/path/to/omp node --test --test-name-pattern='autoresearch journal|autoresearch reviews' desktop/features/workspace/workspace-tabs.test.cjs
OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI=/absolute/path/to/omp node --test desktop/features/workspace/composer-layout.test.cjs
python3 -B -m unittest discover -s scripts -p 'test_*.py'
python3 -B scripts/check_parity.py
npm run package:linux -- --config.directories.output=dist/autoresearch
npm run test:package-linux -- dist/autoresearch/omp-desktop-1.0.0-amd64.deb
```

The focused CLI tests verify actual extension-command availability, native branch
creation, acknowledged disable, malformed selector rejection, missing database
without initialization, stored metric/description retrieval, unchanged database
bytes, refused external logs and unknown-schema rejection. Persisted iteration
reader tests seed a disposable SQLite fixture; they do not prove that an actual
optimization agent chose the corresponding result. Metric unit tests verify
segment boundaries, metric direction and retained-result selection.

The renderer test verifies composer-first objective entry without a modal,
preservation of an unrelated draft, the optional per-segment maximum-iteration
setting, the exact submitted objective and setting in the transcript, visible
live and settled progress, the active summary card, journal controls and
confirmed stop. The journal window test covers empty and populated history,
trend points, unavailable external logs and narrow keyboard Back navigation.

## Results on 2026-12-15

| Check | Exit | Observed result |
| --- | --- | --- |
| `npm test` | 0 | 204 passed, 96 gated integration cases skipped with flags unset |
| Autoresearch CLI/unit suite with OMP 19.6.1 | 0 | 8 passed; renderer integration skipped without its UI flag |
| Source Autoresearch renderer integration with OMP 19.6.1 | 0 | 1 passed: composer entry, max iterations, preserved draft, objective/progress/card and stop |
| Source focused workspace journal cases with OMP 19.6.1 | 0 | 2 passed: empty and populated journal, diff/log/trend and narrow Back |
| Source composer layout integration with OMP 19.6.1 | 0 | 1 passed at 1280×800, 1550×800, 961×650 and 480×350 |
| Python offline suite | 0 | 40 passed |
| Roadmap checker | 0 | 392 features validated; no new Working claims |
| Changed JavaScript syntax and whitespace checks | 0 | Passed; the project has no configured formatter or linter script |
| Linux Debian build and package validation | 0 | Sandbox helper, AppArmor policy and app-menu launcher verified |
| Extracted final Debian UI checks with OMP 19.6.1 | 0 | Renderer integration and both journal cases passed |

The final package is `dist/autoresearch/omp-desktop-1.0.0-amd64.deb`.
Its SHA-256 is
`16aefc3fde4c44f2fe4678f0f184448db9b2dd35905a3c2075f492a2fa9f6861`.
The package was extracted for testing; it was not installed.

The machine did not have `Xvfb` or `xdotool`, so gated Electron checks were run
against the logged-in disposable X display by launching the existing fixture
window directly over CDP. This exercises the real source and extracted Electron
windows, but is not a substitute for the repository's private-display recipe.
The full composer command suite remains pinned to OMP 19.4.7 and was not claimed
against this machine's installed OMP 19.6.1; focused DOM and pointer checks cover
the Autoresearch icon/order and layout changes in this revision.

The actual-tool fixture uses one deterministic model conversation to initialize
OMP's experiment, measure 10, retain that baseline, measure 12, discard that
variant, and update notes. The reader observes both native records, and the
fixture counter is restored by OMP's discard operation. The same test resumes
and stops a running benchmark, verifying that OMP reports autoresearch disabled
and idle. This passed with both CLI versions. Earlier fixture attempts sent
separate prompts during OMP's automatic continuation and raced its next turn;
the final test follows the autonomous workflow. A two-iteration fixture cap also
ended autoresearch before the notes step; the final fixture allows ten iterations
and explicitly stops after the exercised sequence.

The previously documented broad native-suite failures in the
[0.9.75 workflow record](workflow-linux-0.9.75.md) remain separate. This run does
not claim that the entire gated native suite or provider-specific optimization
behavior passed. Crashes, failed checks, branch changes during execution, and
long-running real optimization workloads still need human verification.

## Human report

On 2026-12-15, the repository operator tested the installed Linux amd64
Desktop 1.0.0 package with OMP 19.6.1. The tested package SHA-256 was
`16aefc3fde4c44f2fe4678f0f184448db9b2dd35905a3c2075f492a2fa9f6861`.
In a test project, the operator confirmed that Autoresearch starts from the
normal chat composer without an objective dialog, accepts the optional maximum
iteration selection, produces recorded iterations visible in the journal, and
stops without starting another run. The operator reported all checks passed.

The accepted human scope covers the composer-first start, maximum-iteration
control, recorded journal and explicit Stop behavior on Linux amd64 with OMP
19.6.1. The ledger does not claim broader provider, platform, concurrency or
destructive-clear coverage.

## Extended verification recipe

Use a disposable profile and project with a harmless benchmark that prints
`METRIC latency=<number>`. Start Autoresearch from the composer, set a maximum
iteration count, and verify OMP records the same per-segment limit in the journal. Inspect the branch
notice and verify the selected OMP session. Let OMP initialize and run multiple
iterations. Compare recorded metrics, outcomes, notes and logs with the CLI.
Exercise keep, discard, failed checks and interrupted runs. Stop during a run and
verify no further automatic turn starts; resume explicitly. Reopen the saved chat,
switch branches, inspect older experiments and switch to a second project while
history is loading. Compare the journal's Unified/Split diff with the recorded
commit and open a modified path as a current file. Test narrow navigation and
keyboard focus. Inspect missing logs and missing discarded diffs as unavailable.

For another platform or OMP revision, record tester, date, architecture, package
hash, OMP version, fixture and observed success/refusal results rather than
carrying this Linux amd64 sign-off across an incompatible runtime.
