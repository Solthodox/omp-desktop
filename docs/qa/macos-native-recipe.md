# macOS native build — human QA recipe (pending)

> **Status:** Prepared for a human tester. **Not yet performed or signed off.** Do not promote any macOS ledger row to `Working` until a real tester records dated in-app results for the exact revision below.

## Prerequisites

- A disposable macOS user account or VM (Apple Silicon `arm64` and/or Intel `x64`) with your own installed `omp` CLI (`>= 19.4.7`).
- Python 3 via Xcode Command Line Tools (`xcode-select --install`) or Homebrew (`brew install python3`) for workspace terminals and interactive/Vibe chats.
- A built `omp-desktop-0.10.0-arm64.dmg` (or `-x64.dmg`) from `npm run package:mac` or the `Package macOS` GitHub Actions artifact.

## Test steps

1. **Install & first launch from Finder**
   - Open the `.dmg` and drag `OMP Desktop.app` to `/Applications`.
   - Because the build is ad-hoc signed until `package-macos-signing` is completed, right-click `/Applications/OMP Desktop.app` → **Open** (or clear quarantine with `xattr -dr com.apple.quarantine "/Applications/OMP Desktop.app"`).
   - Confirm the app launches from Finder without triggering an Xcode CLT install popup.
2. **CLI detection (`host-detect-macos`)**
   - Compare the displayed `omp` executable path and version in OMP Desktop with `command -v omp && omp --version` in a fresh Terminal window (including when `omp` lives in `/opt/homebrew/bin` or `~/.local/bin`, outside Finder's default `PATH`).
   - Test **Locate…**: cancel the picker once (state unchanged), select a non-OMP binary (rejected), then select a valid `omp` in a spaced path.
3. **Sessions, chat & Vibe mode**
   - Confirm existing CLI sessions appear in the left sidebar without creating a second profile or modifying existing transcripts.
   - Open a saved chat (read-only preview), inspect Files and Git tabs, then send a prompt and confirm the turn streams and settles cleanly.
   - Enter `/vibe` (or `+ → Vibe`), verify the `Vibe` chip and worker panel work, and verify `/btw` side chat works mid-turn.
   - Test pinning, renaming, archiving, and restoring a disposable test chat.
4. **Workspace terminal & shortcuts**
   - Open the right-rail **Terminal** tab; verify a shell starts in the chat's workspace directory and `⌘C` / `⌘V` / `⌘K` work.
   - Verify `⌘,` opens Settings and `⌘F` opens Find in chat, and shortcut hints show `⌘`.
   - Close the terminal tab and verify no orphaned shell child processes remain (`ps -A`).
5. **Shutdown & uninstall (`package-macos-uninstall`)**
   - Quit with `⌘Q` and verify no stray `OMP Desktop` or `pty-broker.py` processes remain.
   - Move `OMP Desktop.app` to Trash; open Terminal and confirm `omp --version` and your saved sessions are untouched.

## Human acceptance record

- **Tester:** _pending_
- **Date:** _pending_
- **macOS version & arch:** _pending_
- **Revision / artifact:** _pending_
- **Observed results (including failure/decline paths):** _pending_
