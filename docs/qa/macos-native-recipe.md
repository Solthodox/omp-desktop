# macOS native build, contributor checklist and human QA recipe (pending)

> **Status:** The `macos-development` branch contains a partial macOS port, native `.dmg`/`.zip` packaging and an automated native launch check. It is **not** a parity claim and no macOS ledger row is `Working`. The human recipe below is unsigned until a named tester records dated in-app results for the exact revision and artifact.

Work on a feature branch cut from an up-to-date `macos-development`, and target `macos-development` (not `main`) with your PR. Follow the [contribution and evidence contract](../../CONTRIBUTE.md) and place changes in the owning folder in the [feature map](../architecture.md). Keep Linux and macOS host differences explicit; do not weaken Linux safety checks to make a Mac runner pass.

## Build and run natively

### Requirements

- A native Apple Silicon (`arm64`) or Intel (`x64`) Mac. Use a native terminal and native Node binary rather than Rosetta: `node -p process.arch` must print `arm64` or `x64` matching your Mac.
- Node.js 22.12 or newer, Git, and the Apple command-line build tools (`xcode-select --install`).
- Python 3.10+ for contributor checks; Python 3 is also required by the current PTY broker for workspace terminals and interactive chats (`xcode-select --install` or Homebrew `brew install python3`). The app never triggers the CLT installer or installs Python silently.
- For chats, an independently installed `omp` CLI. Native desktop feature gates require OMP 19.4.7 or newer. The app does not bundle, install, or modify the CLI, and no `omp` is needed just to prove the missing-CLI launch state.

```sh
git clone --branch macos-development https://github.com/Solthodox/omp-desktop.git
cd omp-desktop
npm ci
npm start
```

`npm start` launches the source Electron app on the native architecture. Quit with **⌘Q** before packaging so the running app does not lock build inputs.

```sh
npm run package:mac-native   # current architecture: .dmg + .zip
npm run test:package-mac     # inspect the built .app bundle(s)
open "dist/mac-arm64/OMP Desktop.app"   # Apple Silicon
open "dist/mac/OMP Desktop.app"         # Intel
```

Artifacts are `dist/omp-desktop-<version>-arm64.{dmg,zip}` and/or `dist/omp-desktop-<version>-x64.{dmg,zip}`. `npm run package:mac` builds both architectures when both can be produced on that host; `npm run package:mac-dir` builds unpacked `.app` directories and is not a substitute for a native Mac launch. The `Package macOS` workflow uploads per-architecture artifacts named `omp-desktop-macos-<arch>-<sha>`.

Local and CI builds use ad-hoc signing (`identity: '-'`) with the hardened runtime and `build/entitlements.mac.plist`; no signing secrets are required for development. Apple Developer ID signing/notarization is separate release work (`package-macos-signing`). Do not disable Electron's sandbox, install a CLI, publish a release, or remove Gatekeeper quarantine from an untrusted download. If macOS blocks an ad-hoc local build, verify the source and rebuild locally or choose **Right-click → Open** in Finder.

With no `omp` installed, the app must show **No OMP CLI found** and available **Locate existing omp…** / **Detect again** controls. It must not install or invent a CLI. A Finder-launched app uses a login-shell PATH supplement (`desktop/features/platform/shell-env.cjs`) and checks standard Homebrew/MacPorts locations, with manual Locate as the escape hatch. If `omp` was just installed, relaunch or use Detect again before reporting a detection failure.

## Contributor adaptation checklist

Each item is unchecked until the named owner files and the real Mac behavior are verified at the same revision. Existing ledger IDs are referenced rather than duplicated; do not change their status without both scripted and human evidence.

### Host detection, packaging and macOS chrome

- [ ] `host-detect-macos`: compare Finder launch, shell terminal and `omp --version` for an existing CLI in `/opt/homebrew/bin`, `/opt/local/bin`, `~/.local/bin`, and a path containing spaces selected through **Locate existing omp…**. Cancel the picker (state unchanged), choose a non-OMP binary (rejected), and cover missing/invalid/timed-out CLI paths. Keep `desktop/features/installation/discovery.cjs` and `desktop/features/platform/shell-env.cjs` as the owners.
- [ ] `package-macos-install`: verify fresh clone, `npm ci`, `npm start`, native `package:mac-native`, DMG/ZIP installation, Apple Silicon and Intel `lipo` architecture checks, `codesign --verify --deep --strict`, `test:package-mac`, quit with ⌘Q, relaunch and application removal. Keep `package-macos-signing` (Developer ID/notarization), `package-macos-upgrade` and auto-update evidence separate from local ad-hoc builds.
- [ ] `host-macos-integration`: verify the native application menu (Settings `⌘,`, Find `⌘F`), Dock New chat behavior, Dock badge, monochrome template tray icon in Light/Dark menu bars, full-screen Spaces behavior for the mascot, and cleanup of existing OMP/session state on quit and uninstall. Keep the Linux tray and menu behavior intact.
- [ ] The first-window startup path must create exactly one workspace; Dock New chat must not duplicate IPC handlers, and Command shortcut hints must update the Settings row (`#profile-settings-btn`), leaving `/stats` and Audit unchanged.

### Shared sessions, preview and journal ownership

- [ ] `shared-preview` and `session-ownership`: compare the same installed-CLI journal ID, file path, recorded cwd, branches, attachments, and owner leases before/after read-only Desktop preview and a Desktop write followed by CLI resume. Cover pin/rename/archive/restore, a swapped symlink, and a busy-owner refusal without copying transcripts, changing providers, or normalizing away an identity change.
- [ ] `host-macos-pinned-fs`: Darwin currently uses the verified descriptor fallback in `desktop/features/platform/pinned-dir.cjs` (`O_NOFOLLOW` plus `dev:ino` re-checks), not the final atomic `openat(2)`/`F_GETPATH` addon. Exercise ancestor-rename and symlink-swap races during session scan, archive/restore, file preview and session maintenance; every swap must be refused with zero path redirection. Keep `defaultPins.open`/`handlePath` callers in `desktop/features/chat/rpc-connection.cjs`, `desktop/features/files/project-files.cjs`, file mentions, metadata and session maintenance intact.

### Workspace, PTY, files and autoresearch

- [ ] `host-interactive` and `host-macos-pty`: test Python detection and missing-Python failure (without an Xcode CLT popup), workspace shell startup, Plan/Goal/Vibe, tab close/Qt shutdown child cleanup, and no signaling of unrelated PIDs. Keep `desktop/features/platform/python-runtime.cjs`, `desktop/features/chat/interactive/pty-transport.cjs`, `desktop/features/chat/interactive/pty-broker.py`, and `desktop/features/workspace/shell-host.cjs` as the owners. A future `kqueue`/native PTY port should be tracked under `host-macos-pty`.
- [ ] `desktop-project-files`: exercise Git changes, Files preview, bounded file mentions and composer skills on a disposable Mac workspace, including a path with spaces and a symlink/symlink-swap case. Verify a successfully detected `omp` profile is used for skill discovery after the platform/version gates allow it.
- [ ] `autoresearch-experiment`: exercise iteration controls, metrics and read-only retained diffs. **Known adaptation gap:** `desktop/features/autoresearch/read-bridge.mjs` still contains a Linux `/proc/self/fd` traversal in `safeFile`. Port that read-only bridge through the anchored adapter in `desktop/features/platform/pinned-dir.cjs` and extend `desktop/features/autoresearch/host.test.cjs` with a Mac-safe descriptor test before claiming native autoresearch support. Do not substitute string replacement for a verified descriptor.
- [ ] Keep `desktop/features/autoresearch/{control,host,read-bridge}.mjs`, `desktop/features/chat/composer-{commands,mcp}.*`, `desktop/features/browser/browser-extension.mjs`, the five audit helpers and the platform adapters in `asarUnpack`; `scripts/check-mac-package.cjs` must keep checking them.

### Embedded Browser and Browser Use

- [ ] `desktop-browser-panel`: open the embedded Browser tab, navigate a harmless local site, verify keyboard shortcuts, downloads, permissions, popup handling, and persistence/isolation between chats. Exercise **Settings → Browser → Browser Use** opt-in and confirm the managed skill is installed only in the active OMP profile on a disposable account. This is the embedded tab, not the user’s external Brave/Chrome window.

### Computer Use on macOS — required backend: native Codex Computer Use from Codex for Mac

This is an **unchecked contributor requirement for a future port**, not an implementation in the current sync. The required backend is the **user’s installed native Codex Computer Use component from Codex for Mac** (not Linux’s `computer-use-linux`, not OMP’s native eval `computer-control`, not Browser Use, and not an alternative input driver). Building, launching or chatting does not require Codex. See [OpenAI’s Computer Use guide](https://developers.openai.com/codex/app/computer-use/) for the user-facing macOS permission model; documentation of the app is not proof that it exposes a supported interface for third-party integration.

- [ ] Before coding, establish a **supported, permitted integration interface** for native Codex Computer Use, compatible installed Codex/OMP versions, and the process that owns Codex’s permission grants on a real Mac. No supported third-party interface is verified here. If no interface is available, report the exact blocker, leave the feature unavailable, and do not bundle, extract or reverse-engineer proprietary components or credentials. Do not fall back to a different input backend.
- [ ] Propose a distinct macOS Computer Use ledger row before implementation; do not change the meaning of `computer-control` or `computer-use-linux`. Implement through the existing Desktop Settings/consent/Stop boundary only after the interface and permission owner are established; keep Codex optional for build, launch and ordinary chat.
- [ ] Acceptance on a disposable Mac with Codex installed and Computer Use enabled: distinguish **macOS Screen Recording** and **Accessibility** grants owned by Codex Computer Use from target-app approvals and OMP's own policy. Missing or incompatible Codex, denied screen or control access, revoked approvals and busy ownership must fail without unintended capture or input. After explicit authorization, observation reads the fixture marker and harmless typing affects only the intended window; a second window remains unchanged; Stop and quit release control. Require real native proof and no fallback backend.

### Dot

Dot is external development tooling used in this repository’s development session. It is not a bundled plugin, a user-facing feature, or a macOS porting deliverable. Do not add Codex/Dot credentials or private Slack integration to the application package.

## Human QA recipe (unsigned)

Run on a disposable macOS user account or VM with a canonical temporary HOME/workspace. Never point fixtures at real transcripts, a real keychain or private credentials. Record the exact revision, artifact/DMG hash, macOS version/architecture, OMP version and any redacted observations. Automated CI screenshots and launch checks are not human sign-off.

1. **Install and first launch from Finder:** verify the artifact/hash; open the matching DMG (or ZIP), move `OMP Desktop.app` to `/Applications`, release quarantine only through Finder/Open after checking trust, and confirm the app opens without an Xcode CLT popup. Repeat for Apple Silicon and Intel when claiming both.
2. **CLI detection (`host-detect-macos`):** compare the path/version shown by the app with `command -v omp && omp --version` in Terminal; test Finder launch with Homebrew/MacPorts paths; cancel Locate (unchanged), select a non-OMP binary (rejected), then select a valid `omp` in a spaced path.
3. **Sessions and shared state:** confirm existing CLI sessions appear without a second profile or transcript copy; open a read-only preview, inspect Files/Git, send a prompt and verify the turn settles; compare ID, cwd, branches, attachments and owner with the CLI. Test pin/rename/archive/restore and busy-owner refusal.
4. **Workspace and interactive surfaces:** open a workspace terminal and an interactive/Vibe chat; verify ⌘C/⌘V, resize, Plan/Goal and `/btw` side chat; close the tab and check no orphaned broker/child processes remain. Verify ⌘, opens Settings, ⌘F opens Find, and shortcut hints show ⌘.
5. **Browser:** open a harmless local site in the embedded Browser tab, verify downloads/permissions/popup behavior and chat isolation; exercise Browser Use opt-in on a disposable profile.
6. **Autoresearch and Computer Use:** exercise what the branch actually supports. Until a separate implementation and ledger row exist, Computer Use must remain visibly unavailable and must not claim backend parity. When the Codex-backed port is proposed, run the permission/denial/evidence matrix above on a disposable Mac.
7. **Shutdown and uninstall:** quit with ⌘Q, verify no stray `OMP Desktop`, `pty-broker.py` or helper processes remain; move the app to Trash and confirm the existing `omp` and saved sessions are untouched.

## Verification commands

On Linux, run the focused suites and packaging checks after the final edit; skip only platform-specific tests whose guards intentionally require Linux or macOS:

```sh
node --test desktop/features/platform/*.test.cjs \
  desktop/features/installation/{discovery,version-compat}.test.cjs \
  desktop/features/chat/rpc-connection.test.cjs \
  desktop/features/files/project-files.test.cjs \
  desktop/features/sessions/{session-catalog,session-resume}.test.cjs \
  desktop/features/computer-use/{backend,controller,host,preferences,plugin}.test.cjs \
  desktop/features/linux-integration/package.test.cjs
python3 -B -m unittest discover -s scripts -p 'test_*.py'
python3 -B scripts/check_parity.py
npm run package:linux && npm run test:package-linux
npm run package:mac-dir && npm run test:package-mac
```

On each native Mac CI runner, the workflow runs `npm test`, the Python checks, the source `desktop/features/platform/macos-launch.test.cjs` with `OMP_DESKTOP_UI_TEST=1`, then `npm run package:mac-native`, `npm run test:package-mac`, signature/architecture checks and the packaged launch test against the built executable. A skipped Mac launch test is not native proof.

## Human acceptance record

- **Tester:** _pending_
- **Date:** _pending_
- **macOS version, arch, app revision and artifact SHA:** _pending_
- **OMP version and disposable profile/workspace:** _pending_
- **Observed results, including decline/error paths:** _pending_
- **Open OS/Codex permissions or blockers:** _pending_
