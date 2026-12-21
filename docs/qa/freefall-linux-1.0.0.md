# Freefall Linux preview — `desktop-freefall`

Status: **Not working** in the [feature ledger](../../README.md#essential-desktop-workspace) until same-build human evidence is reviewed. This is agent-run evidence, not human sign-off.

## Scripted evidence — 2026-12-21

Linux x86_64, Node 24.18.0, Electron 45.6.1 and installed OMP 19.6.1 ([source pin](https://github.com/can1357/oh-my-pi/tree/5ab17fa19e9128932c8cf8a923704e82870fd913)). The test used the `parity/desktop-freefall` worktree based on `b9126bee74fe03e3f2dd4ca9908397b921b64942`, including uncommitted changes. The inspected `dist/omp-desktop-1.0.0-amd64.deb` has SHA-256 `8dd30633d9a42907cdd451480b4cf492ba1258f89d2521f9fcddf34ce77e776e`.

Freefall [v0.3.0 source](https://github.com/walidboulanouar/freefall/tree/8fc22dd0255aebf05d1aa777dd2920ebdcdd472a) and [release](https://github.com/walidboulanouar/freefall/releases/tag/v0.3.0); upstream MIT license, no vendored AppImage. The x86_64 asset was 77,621,752 bytes, SHA-256 `40750bd353c954faa61611cdf4afc6e819dec972d1028a6199eb9b20e6834327`. Explicit installation through the real HTTPS installer in an empty temporary store succeeded and reverified the file before use. `APPIMAGE_EXTRACT_AND_RUN=1 … brain --help` and real Guide ran in isolation without mounting via FUSE.

Use a verified copy of the upstream asset, the installed OMP, Xvfb, dbus-daemon, xdotool and xmessage. The scripts use private displays, temporary HOME/XDG directories, two scoped projects, a named OMP profile and synthetic journals. Codex is a test-only app-server protocol fixture on disposable PATH; no real sign-in, project code or private screen is used. Desktop production keeps the real Freefall brain on loopback with the fixed ChatGPT provider. No renderer-selectable endpoint or test provider is exposed.

```sh
export OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)"
export OMP_DESKTOP_FREEFALL_IMAGE=/absolute/path/to/verified/Freefall-linux-x86_64.AppImage
node --test desktop/features/freefall/freefall.test.cjs
node --test desktop/features/{freefall/freefall-ui,workspace/workspace-tabs}.test.cjs
npm run package:linux && npm run test:package-linux
OMP_DESKTOP_TEST_BINARY="$PWD/dist/linux-unpacked/omp-desktop" \
  node --test desktop/features/{freefall/freefall-ui,workspace/workspace-tabs}.test.cjs
```

| Check | Exit | Observed |
| --- | --- | --- |
| [Host tests](../../desktop/features/freefall/freefall.test.cjs) | 0 | 7 passed. No download on decline; truncated, oversized, tampered and symlinked images refused. Installation serialized. Missing Codex, bad owner diagnostics, portal/PipeWire errors, timeout, Stop during startup, stale leases, busy requests and hostile multiline output handled. Voice tests covered role refusal, mic denial, matching replacement previews, duplicate finals and cancellation. |
| [Electron comparison](../../desktop/features/freefall/freefall-ui.test.cjs) plus Workspace tabs | 0 | 9 passed on isolated rerun. A concurrent run passed both Freefall tests but timed out waiting for the Workspace terminal's existing close dialog. Narrow and wide panel screenshots were inspected. |
| Debian build and package inspection | 0 | `dist/linux-unpacked/omp-desktop` produced; packaged helper ownership and sandboxed app-menu policy verified. No system install. |
| Packaged Electron comparison plus Workspace tabs | 0 | 9 passed with the just-built unpacked binary on private Xvfb. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | 40 offline contributor checks passed. |
| `python3 -B scripts/check_parity.py` | 0 | 393 distinct feature IDs, 19 Working, 374 Not working and 59 audited docs pages. |

The real pinned client sent neither a frame nor the question when the owner token did not match. With the verified brain, both the direct client and Desktop sent an image to the local fixture and displayed `FREEFALL-FIXTURE-GUIDANCE`. The direct run left the pointer and the synthetic window unchanged. Desktop decline launched no additional fixture turn. **Add to chat draft** preserved the existing draft and added one quoted answer without a completion call or a journal/lease change. Stop, hiding Workspace, switching to the other saved project and quitting released the fixture child and task directory. Missing dictation setup left the question editable; direct installed OMP RPC and the draft-only bridge both refused disabled STT.

Not exercised: GNOME Wayland portal approval/denial, real Codex account compatibility, successful live microphone transcription and named human acceptance. The fixture verifies that a real frame arrived, not that a hosted model interpreted its pixels. If Desktop cannot verify an eligible role in a read-only preview, open the matching configured-tools chat to expose its OMP model registry; never swap in a local model. OMP owns transcription credentials and model availability.

## Human recipe — pending

Use a disposable GNOME Wayland Linux amd64 account or VM. Inspect and install the candidate package. Use authorized test-only ChatGPT and OMP accounts, a synthetic project with a visible type error, and a display that shows no private material. Confirm the system PipeWire and ScreenCast portal are available. Sign in with `codex login` separately from OMP. In **Model roles** set **Dictation** to an eligible OpenAI transcription model and enable OMP speech-to-text.

1. Open a saved fixture chat. In **Workspace → + → Freefall**, decline Install: nothing downloads. Install explicitly and check the reported version. The panel must not start capture on open.
2. **Dictate** “Explain the visible type error.” Accept the microphone prompt, **Finish dictation**, and correct a word in the question. Repeat with denial and mid-recording Cancel. No draft or prompt should be submitted.
3. **Ask with screen** and approve only the synthetic display in the Wayland picker. Compare the returned advice with the known erroneous line. Type independent chat draft text first; **Add to chat draft** should preserve it and append quoted context. Review and Send explicitly once. Compare the exact saved chat ID, journal and OMP result.
4. Retry and refuse the app confirmation, then the portal sharing request. No frame or answer should reach the test account. Use **Stop** while sharing, then repeat by hiding the panel, switching project and quitting/relaunching. Verify that only owned capture stops, that no old question or answer appears in the other project, and that no extra send or child survives.

Record named tester, date, OS/arch, Desktop revision and package hash, OMP and Freefall versions, and redacted observed outcomes. This recipe is not a completed human run.
