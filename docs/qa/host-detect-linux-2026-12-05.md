# host-detect — Linux maintainer sign-off

- **Reported:** 2026-12-05 UTC; transcribed by the assistant from the maintainer’s answers in this conversation, at the maintainer’s explicit request. The assistant did **not** observe the human actions or invent screenshots.
- **Reporter:** repository maintainer `Solthodox` (the user who provided the four pass results).
- **Scope:** Linux x86_64, installed local `omp-desktop` Debian package 0.1.0 (amd64); source tree [merge `a70a73c`](https://github.com/Solthodox/omp-desktop/commit/a70a73cdc879873f053010239e424ccfd0ad3305). The package is an OMP **client**, not an OMP installer. CLI version in prior automated probing was 19.4.4; the maintainer did not supply the exact text displayed during the manual run.
- **Not covered:** macOS, Windows, conversations, provider authentication, CLI installation, the unreleased development menu entry and future sandbox/packaging releases.

## Scripted acceptance

[CI on the merged source](https://github.com/Solthodox/omp-desktop/actions/runs/47542910083) completed successfully: contributor tests and ledger checks, Node host tests and construction/inspection of the Debian package. The package inspection checked a root-owned Chromium helper, AppArmor `userns` policy, app-menu launcher without `--no-sandbox`, and no OMP CLI, test fixtures or session store in the application archive. Separately, `OMP_DESKTOP_UI_TEST=1 npm test` on Linux with a display passed 8 tests, including the actual Electron window with a disposable HOME, missing CLI, detection of a fixture executable in a path with spaces, version changes and re-detection. That isolated *automated* UI test disables the OS sandbox; **it is not evidence of the secure installed app**. A direct host probe reported OMP 19.4.4; no account login or session data was opened.

## Human acceptance

The maintainer first reported that the original unpackaged app-menu entry opened no window. After installing the Debian package, they reported that the local app opens. The assistant then asked for the following exact checklist; the maintainer answered **“1. passes , 2.passes, 3. passes 4. passes”** and requested that this report be created and the feature marked complete:

1. Open **OMP Desktop** from the app menu; displayed executable path and version match `command -v omp` and `omp --version` in a fresh terminal — **pass reported**. Actual displayed strings were not posted; no private path is reproduced here.
2. **Detect again** still finds the same installed CLI, including with empty CLI configuration — **pass reported**.
3. **Locate existing omp…**: cancellation leaves the selection unchanged; choosing a valid executable from a path with spaces works; choosing a non-OMP file shows an error — **pass reported for all three actions**.
4. No CLI installation or profile import occurred — **pass reported**.

These are user-reported outcomes, **not** assertions that an agent independently performed human testing. No screenshots were supplied. The named Linux detection scope is complete on this evidence; other platforms require their own build and sign-off.
