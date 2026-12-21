# Host Slither and Desktop recovery verification

## Changes in this pass

- Host Slither: `desktop/features/audit/{audit-extension.mjs,audit-playbooks.js,audit-profile.cjs,audit-profile.test.cjs,audit-recon.cjs,audit-server.cjs,audit-static.cjs,audit-static.test.cjs,audit-ui-state.cjs,static-adapters/slither.cjs}` and `docs/audit-recon-operation.md`. The operator opt-in selects host mode directly; there is no fallback from or to OCI. Both modes retain the approved scope, sealed compiler input, revision checks and atomic findings/receipt path. Session and server cancellation now reach the runner.
- Profile shutdown: `desktop/{main.cjs,preload.cjs}`, `desktop/features/workspace/{chat-windows.cjs,shell-host.cjs,profile-release.test.cjs}`, and `desktop/features/chat/{rpc-connection.cjs,rpc-process-stop.cjs,interactive/interactive-owner.cjs,interactive/pty-transport.cjs,interactive/pty-broker.py}`.
- Composer recovery and shared view integration: `desktop/features/workspace/{renderer/app.js,renderer/index.html,composer-lifecycle.test.cjs}`.
- Model picker and explicit saved-model recovery: `desktop/features/models/{chat-options.cjs,model-options.js,model-retry.cjs,model-recovery.test.cjs}` and `desktop/features/chat/interactive/bridge.mjs`, plus the shared host/renderer files above. Cancellation leaves the journal unchanged. Selection replaces the model in the same verified chat without sending the draft or changing the default.
- No-chat global settings: `desktop/features/settings/{settings-host.cjs,settings-bridge.mjs,live-settings-bridge.mjs,no-chat-settings.test.cjs}` plus the shared main-process integration.
- Accessible loading status: `desktop/features/sessions/{session-load-status.js,session-load-status.css,session-load-status.test.cjs}` plus the shared renderer. Reduced motion is respected. A 30-second wait replaces the spinner with a status message; it does not kill an otherwise valid writer.
- Existing unrelated uncommitted changes were preserved. No commit or push.

## Local setup

Host opt-in is configured in `~/.config/environment.d/90-omp-audit-slither.conf`, the user-level `~/.local/share/applications/omp-desktop.desktop`, the login shell profile, and the current systemd user environment. Verified Slither **0.11.6** at `~/.local/bin/slither` and native solc **0.8.34** at `~/.local/share/svm/0.8.34/solc-0.8.34`. Use a trusted compiler matching the project pragma. This is host execution, not an OS sandbox. Remove or set `OMP_AUDIT_SLITHER_HOST=0` in the launch configuration to return to OCI.

The installed system package was not replaced. Close existing Desktop/War Room and OMP processes, reinstall the candidate from this checkout, reopen Desktop, and choose **Security → Set up** to refresh the managed OMP extension for new CLI sessions:

```sh
sudo apt install --reinstall ./dist/host-slither-desktop-fixes/omp-desktop-1.0.0-amd64.deb
```

Candidate SHA-256: `018519a49e79dd13db6bcc89c4428402605ab0832692de4144b8f66a1b95fe6b`.

## Agent-run evidence

| Command or probe | Exit | Result |
| --- | ---: | --- |
| `node --test desktop/features/audit/*.test.cjs` | 0 | 62/62, including host statuses, cancellation, revisions and no fallback |
| Installed Slither/solc with two disposable Solidity fixtures | 0 | Clean report succeeded; naming report retained 2 observations as partial on exit 255 |
| Installed host scanner via isolated managed extension (unified and legacy tools) and loopback War Room static route | 0 | Both reimports were no-ops |
| `node --check` on all 47 changed or new JS files; Python PTY broker syntax; `git diff --check` | 0 | Clean |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` and `python3 -B scripts/check_parity.py` | 0 / 0 | 40 roadmap tests; ledger intact |
| `npm run package:linux -- --config.directories.output=dist/host-slither-desktop-fixes` and `node scripts/check-linux-package.cjs dist/host-slither-desktop-fixes/omp-desktop-1.0.0-amd64.deb` | 0 / 0 | Packaged and verified the launcher and Chromium sandbox |

One optional broader CLI lifecycle run returned exit 1 (32/33): the unchanged version assertion at `desktop/features/chat/rpc-turn.test.cjs:119` only accepts OMP 19.4.5 or 19.4.7, not the installed 19.6.1. All four profile release tests passed in that run. No live OCI scan was run. Detached global setting edits keep native confirmation and refuse stale changes. Credential and live role-catalog editors still require a configured-tools chat. Profile shutdown targets Desktop-owned processes, not unrelated system tasks. No real chats or keychains were used.

The final combined Electron/OMP run returned **exit 0, 23/23, no skips**:

```sh
OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$HOME/.local/bin/omp" \
  node --test --test-concurrency=1 --test-reporter=tap \
  desktop/features/workspace/{profile-release,composer-lifecycle,audit-recon-ui,settings-ui,settings-workflow}.test.cjs \
  desktop/features/sessions/session-load-status.test.cjs \
  desktop/features/settings/{no-chat-settings,live-settings-workflow}.test.cjs \
  desktop/features/models/{model-recovery,model-options}.test.cjs
```

The focused retained-chat/draft/full-composer run returned **exit 0, 4/4**:

```sh
OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$HOME/.local/bin/omp" \
  node --test --test-concurrency=1 \
  --test-name-pattern='held writer stays live|drafts restore text|composer recovers' \
  desktop/features/workspace/{daily-chat-workflow,composer-lifecycle}.test.cjs
```

The optional version-gated run described above used:

```sh
OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$HOME/.local/bin/omp" \
  node --test desktop/features/workspace/profile-release.test.cjs \
  desktop/features/chat/{rpc-connection,rpc-turn}.test.cjs \
  desktop/features/chat/interactive/{interactive,interactive-resume}.test.cjs
```
