# Goal mode, Guided Goal, Background Tray, Pip Mascot, and CLI Forward-Compatibility: 0.9.39 — maintainer review

## Human report

On 2026-12-10, maintainer `Solthodox` installed and tested **Desktop 0.9.39** (`dist/omp-desktop-0.9.39-amd64.deb`, SHA-256 `fc1fb595a8ca39a451b13ad12e27a38801176215f50d168d594bbd9a999f6950`) on Linux amd64 with installed OMP 19.4.7, verifying:

- **Goal mode (`goal-objective`)**: inline Goal arming from `+` and `/goal`, clickable `Token budget (optional)` chip with presets/slider/live approximate `$` cost estimate (turning green when set), Codex-style Goal Card above the composer with status/budget progress and working Edit / Pause / Resume / Delete controls, and live `goal_updated` telemetry across active/paused/completed/budget-limited states.
- **Guided Goal (`goal-guided`)**: `/guided-goal` from `+` and `/` suggestions running OMP's real interactive interview over PTY, indigo `Guided goal` interview chip while answering questions in `#omp-ask-dialog`, and automatic transition to the active Goal chip + Goal Card once OMP activates the goal.
- **Background System Tray & Floating Pip Mascot**: closing the main window hides OMP to the system tray (`Open OMP`, `Show/Hide Mascot`, `Exit OMP`) while keeping active chats running; Profile menu `Mascot` toggles the floating animated Pip companion window with work-finished LLM response notifications, hover `Follow up…` bar, left-click drag, and right-click `Open OMP` / `Close` menu.
- **Forward-compatible OMP CLI semver support**: replaced hardcoded exact `19.4.7` / `['19.4.5', '19.4.7']` version allowlists with minimum-version semver checks (`>= 19.4.7` / `>= 19.4.5` / `>= 19.4.4`) and forward-compatible settings discovery so future OMP CLI updates work without breaking OMP Desktop.

Maintainer reported: “everything perfect, merge and mark as working”. This records the maintainer’s observation and acceptance, not an agent-performed human test. No personal project, profile path, conversation, or credentials are reproduced here.

Human acceptance covers Linux amd64 (`goal-objective`, `goal-guided`). macOS and Windows remain pending.

## Scripted evidence

- **Source:** feature branch `parity/goal-and-guided-goal` based on desktop merge `813bed5` (0.9.38); installed standalone [OMP 19.4.7](https://github.com/can1357/oh-my-pi/tree/b9b6b55799bc495990d761c4c5f9cd8043e12f9d).
- **Surface:** interactive in-app OMP PTY (`bridge.mjs` + `interactive-owner.cjs` + `goal-state.cjs` + `goal-card.js`), background system tray (`tray-host.cjs`), isolated floating mascot `BrowserWindow` (`mascot-host.cjs` + `mascot-preload.cjs` + `mascot-state.cjs`), and centralized semver compatibility (`version-compat.cjs`).
- **Artifact:** `dist/omp-desktop-0.9.39-amd64.deb`, SHA-256 `fc1fb595a8ca39a451b13ad12e27a38801176215f50d168d594bbd9a999f6950`.

## Commands and outcomes

| Command | Exit | Observed result |
| --- | --- | --- |
| `npm test` | 0 | 148 passed, 0 failed (86 UI-gated skipped), including `goal-state.test.cjs` (budget parsing, goal state normalization, lifecycle actions), `tray-host.test.cjs`, `mascot-state.test.cjs`, `version-compat.test.cjs`, and updated forward-compatibility assertions in `session-catalog.test.cjs`, `settings-workflow.test.cjs`, and `rpc-connection.test.cjs`. |
| `npm run package:linux && npm run test:package-linux` | 0 | Debian amd64 artifact built (`fc1fb595a8ca39a451b13ad12e27a38801176215f50d168d594bbd9a999f6950`); Chromium helper, AppArmor userns policy, and sandboxed launcher verified. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | Offline roadmap test suite passed. |
| `python3 -B scripts/check_parity.py` | 0 | 392 features validated (15 Working, 377 Not working, 59 docs pages). |

Note: `Xvfb` and `xdotool` were not installed on the local build host, so UI-gated Electron tests were skipped locally and verified via maintainer in-app `.deb` testing.
