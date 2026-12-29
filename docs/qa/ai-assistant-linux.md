# AI Assistant (`desktop-ai-assistant`): boundaries, scripted verification, and Linux human QA recipe

**Issue / Roadmap ID / Folder:** [Issue #83](https://github.com/Solthodox/omp-desktop/issues/83) · `desktop-ai-assistant` · `desktop/features/ai-assistant/` (provider transport remains in `desktop/features/codex-dot/`)
**Status:** `Not working` (focused scripted checks passed; the broader Gate 1 run is not green and Gate 2 live Dot sign-off is pending).
**Baseline pin:** Oh My Pi 19.4.4 (`cb67fc9fe65eda84e9c237e872c14e61d941cfcc`, [RPC protocol](https://github.com/can1357/oh-my-pi/blob/cb67fc9fe65eda84e9c237e872c14e61d941cfcc/docs/rpc.md), [Session persistence](https://github.com/can1357/oh-my-pi/blob/cb67fc9fe65eda84e9c237e872c14e61d941cfcc/docs/session.md)); runtime negotiates the installed `omp` binary.

## Permissions, effects, and limits

- **Optional startup connection:** Connect manually once in **Settings → Integrations → AI Assistant**, then enable **Reconnect this PC on startup** and approve its separate native dialog. This permission is off by default and only resumes a previously attached PC for the same installation, account, Dot and active OMP profile. It neither opens the web chat nor grants Computer Use or OMP access. Use the separate OMP **Restore OMP access…** checkbox + **Allow OMP access**, or Computer Use **Duration** + **Grant access…**, to remember just those permissions you want. The startup attempt does not register, attach, or replace another computer, and does not retry if offline. **Disconnect**, **Detach**, turning off the integration, or clearing the Dot session forgets auto-connect. Turning only the startup switch off preserves an existing connection.
- **Startup QA (no live account required):** The Codex Dot host test uses disposable profiles, a fake CLI, synthetic sign-in, and a loopback backend to compare a manual first connection with a fresh second host using the same saved preference. It checks that the second connection performs only GETs, another profile performs no network requests, another attached PC is left alone, revocation/sign-out prevent restoration, and no hosted chat is opened. The private-display Electron test exercises the actual native Cancel/Allow dialog and switch state. Neither is a live service or human acceptance claim.
- **Provider-neutral shell, Dot first:** Enabling **Settings → Integrations → AI Assistant** (default off) reveals **AI Assistant** (`#assistant-nav`) in the left sidebar. No browser loads until **Open chat** is clicked.
- **Separate OMP access grant:** Connecting this PC to Dot does **not** grant OMP Desktop orchestration. In AI Assistant settings, click **Allow OMP access** to review the Cancel-default native dialog naming Dot, the active OMP profile, prior chat history and replies sent to Dot, provider usage spending, configured OMP tools, unsandboxed Linux terminal shells, and signed-in embedded sites.
  - **Session (default):** ends on Dot disconnect, profile change, explicit revoke, or app quit.
  - **Remember (unchecked by default):** stores only a SHA-256 digest of `(providerId, verified Dot/account/installation binding, profile scopeKey)` plus SHA-256 fingerprints of host-confirmed empty custom folders at `<userData>/ai-assistant-preferences.json` (mode `0600`). Never stores paths, prompts, transcripts, URLs, or tokens. Dormant while disconnected, suspended, or outside the matching profile; forgotten on Revoke, disable, Clear Dot session, or account/binding change.
  - Revoking OMP access stops assistant-originated work and releases assistant resources without disconnecting the PC from Dot or interrupting separate human chats.
  - Neither Connect PC nor Allow OMP access implies screen or pointer/keyboard Computer Use permission.
- **PC startup is optional:** After connecting this PC, turn on **Reconnect this PC on startup** and confirm natively. One attempt on launch verifies the same profile, Dot/account/installation and existing attachment. It does not start a Dot web chat, attach over another PC, or grant OMP or screen/input access. Turning the switch off does not disconnect a running session.
- **Dashboard:** Shows retained, Dot-managed chats in this profile, not a second saved-chat catalog. In **Workspace index**, expand a project, then a chat, to inspect its status, open it, or reveal reported tools. Filter by **All**, **Needs you**, **Running**, or **Closed** (the turn ended; the chat remains accessible). Search reveals matching chats even in a collapsed workspace, then restores its prior state when cleared. Model/effort and browser hostname appear only when reported; recent activity is bounded to six event labels.
- **Native commands:** `omp_commands` lists and inspects the opened writer’s native catalog. It can set an offered model/effort or toggle native Advisor on a supported idle writer. Session/stats/context/extended-context inspection, dedicated tools, and local-only commands are distinct. It does not execute arbitrary slash strings, shadowed extension commands, or bypass decisions and Live’s model picker.
- **Headless semantic operations:** `omp_*` tools are advertised on the existing executor-local loopback HTTP MCP endpoint independently of the optional Computer Use plugin. Read-only tools (`omp_projects`, `omp_chats`, `omp_history`) use a private per-grant `SessionCatalog` and never open writers or take leases. Background chats reuse normal retained workspace views without foreground activation, focus stealing, or Computer Use.
- **Human-only decisions:** Nonsecret structured `ask` prompts on an assistant-owned turn may be answered via `omp_answer` (validated with `RpcDialogs` rules). Tool approvals, HTML `form` prompts, Plan reviews, confirmations, selections, and secret prompts stay human-only (`waiting_human`) and defer target-chat modal dialogs until explicit owner reveal. Dot-requested context compaction instead uses a separate target-labeled app-window confirmation, described below.
- **Per-chat Workspace boundaries:** `omp_files` (read-only, refuses `.git`/symlinks/traversal), `omp_git` (read-only), `omp_changes` (completed applied OMP edits/writes), `omp_subagents` (separate read cursors; stop requires human review), `omp_side_chat` (`inject: false`; cancel only assistant-started), `omp_autoresearch` (read/state; interactive handoff only on idle saved assistant-created never-presented views; stop only assistant-started), `omp_llama` (read-only status/refresh; no global server mutation), `omp_terminal` (isolated unsandboxed Linux PTY stripped of display/session-bus/SSH-agent env, 64 KiB rolling ANSI-stripped plain-text buffer; not a filesystem sandbox), `omp_browser` (isolated detached muted 1280×800 background guest using allowlisted internal CDP input/capture only; no popups/downloads/file choosers/credentialed URLs; password/query redaction; human **View browser** stops remote input), and `omp_audit` (actual Web3 Audit War Room loaded in a separate hidden restricted guest; never returns bearer URL, port, cookies, or page content).
- **Browser target and consent:** `omp_browser` defaults to the opened chat’s embedded Browser (`source:"manual"`). The native OMP grant explicitly includes embedded tabs across this profile, including signed-in sites and background chats. It is **not** a new permission dialog for each origin. Navigation can create a tab in that chat; snapshot alone does not. Manual snapshots return page text, not screenshots or live form values. Use explicit `source:"guest"` for isolated browsing or screenshots. A chat's first assistant-opened Browser replaces its unused New tab launcher. Ordinary dashboard reveal retains a human-selected Workspace tab; **Open Browser tab** selects the existing Browser explicitly without deleting other tabs. Dot’s red cursor and badge between calls indicate presence, not exclusive control. When no assistant guest is open, a native snapshot from a Dot-delegated OMP turn can read the exact previously shared document while the grant remains current. A stale/busy result is not a reason to retry against a different tab.
- **Unsupported versions:** Installed OMP versions lacking verified RPC v2 / daily-wire capabilities fail closed before sending with `unavailable`.

## Gate 1: earlier scripted verification

2026-12-28 · Linux amd64 · Node 24.18.0 · OMP 19.6.1 · Codex CLI 0.179.0 · Electron 45.6.1. Worktree `parity/desktop-ai-assistant`, based on `7cbd579` (uncommitted). Disposable profiles, local fixture provider, private Xvfb/D-Bus and synthetic Dot executor/account. The Codex transport test additionally used the installed `exec-server` to read the executor-local configuration; neither test exercised live Dot cloud discovery.

| Check | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Python checks | 40 | 0 | 0 |
| `npm test` | 576 | 0 | 164 |
| Broader installed-CLI source suite, before the checkbox layout fix | 133 | 6 | 2 |
| Broader extracted-package suite, before the checkbox layout fix | 51 | 5 | 1 |
| Final focused AI Assistant tests from source | 10 | 0 | 0 |
| Final extracted-package AI Assistant, Dot and Active-filter checks | 12 | 0 | 0 |
| Expanded end-to-end test on the same final extracted package | 1 | 0 | 0 |

`check_parity.py` and `check_parity.py --issue desktop-ai-assistant` passed. The broader runs finished without cancellation. Both reproduced the same five failures also seen on a disposable archive of `7cbd579`: three native lease assertions returned `held: []` rather than the fixture's held ID, grouped navigation showed one row after the empty-profile switch, and the unfiled-terminal test did not see its expected dialog. The sixth source failure was the native-steer test's explicit 19.4.5/19.4.7 version assertion, also reproduced on the baseline. The two source skips require OMP 19.4.7; the packaged skip is a source-only plugin fixture. These runs do not establish full Gate 1 acceptance.

The final end-to-end run verifies passive history with same-title chats and an active PNG branch, an old-chat reply used to choose a follow-up, and an independent new chat. Both journals reopened in the installed CLI with exact identities and one expected reply each; the old image was intact and the control profile's journal was unchanged. The fixture also verifies the separate grant and revoke, preservation of the foreground draft and composer focus, Dot badges in both lists, Files/Git/Changes/Llama reads, server-observed assistant and manual browser submissions on the same guest, a PNG screenshot, and Audit load/reveal/close without returning the bearer URL. It does not cover every Assistant-specific decision and Workspace operation end-to-end, all turn races, or minimized/tray behavior.

The earlier UI check found a clipped Remember label in its then-fixed-width rail. That candidate fixed it. Screenshots in `dist/ai-assistant/qa/assistant-{1366,1024,800,480}.png` show the final synthetic UI. The test verifies the 300 px rail at wide widths, nonoverlapping inline rail at narrow widths, keyboard collapse/expand, and the label fitting its card.

**Earlier Debian candidate (before manual-tab access):** `dist/ai-assistant/omp-desktop-1.0.0-amd64.deb`
**SHA-256:** `10bad3250faf49e3d8fa1d2ef6bc1552561972ce000862d2a2bd556059f6d587`

The package checker confirmed the root-owned Chromium helper, AppArmor user-namespace policy and sandboxed app-menu entry. Automated UI tests launched the executable from the extracted package, not the source Electron entry point. The isolated developer fixture is not an OS install or a sandbox acceptance run.

```bash
python3 -B -m unittest discover -s scripts -p 'test_*.py'
python3 -B scripts/check_parity.py
python3 -B scripts/check_parity.py --issue desktop-ai-assistant
npm test
cli="$(command -v omp)" && test -x "$cli" || exit 1
OMP_DESKTOP_TEST_CLI="$cli" OMP_DESKTOP_UI_TEST=1 \
  node --test --test-concurrency=1 desktop/features/ai-assistant/*.test.cjs
npm run package:linux -- --config.directories.output=dist/ai-assistant
deb=dist/ai-assistant/omp-desktop-1.0.0-amd64.deb
npm run test:package-linux -- "$deb"
sha256sum "$deb"
extracted="$(mktemp -d)"
trap 'rm -rf -- "$extracted"' EXIT
dpkg-deb -x "$deb" "$extracted"
binary="$extracted/opt/OMP Desktop/omp-desktop"
test -x "$binary" || exit 1
mkdir -p dist/ai-assistant/qa
OMP_DESKTOP_QA_IMAGES="$PWD/dist/ai-assistant/qa" \
  OMP_DESKTOP_TEST_BINARY="$binary" OMP_DESKTOP_TEST_CLI="$cli" OMP_DESKTOP_UI_TEST=1 \
  node --test --test-concurrency=1 desktop/features/ai-assistant/*.test.cjs \
    desktop/features/codex-dot/codex-dot-ui.test.cjs desktop/features/sessions/active-filter-ui.test.cjs
```

### Earlier manual Browser tab candidate (per-site consent on that build)

`dist/ai-assistant-manual-browser/omp-desktop-1.0.0-amd64.deb`
SHA-256: `f53950cefa704a4e9acf22ad491009d6389ee8d9e76bb24897070896cb393451`

On the same fixture stack, 14 focused Assistant/browser tests passed from source, the Debian package checker passed, and the expanded end-to-end test passed from the extracted candidate. After one approval, Dot typed in the existing tab, submitted a form (observed by the fixture server), and navigated within the same origin without additional prompts. The test verifies cancellation, omission of input values from snapshots, new approval for a different origin, exact browser target reuse, and refusal after revoke. The broader suites and live Dot acceptance were not repeated on this build.

### Dashboard, presence, commands and startup revision

Focused source checks on Linux amd64 used disposable profiles; no real Dot account or signed-in site was used:

| Exercise | Observed |
| --- | --- |
| Browser lifecycle and handover | 16/16 focused checks passed. On Electron 45.6.1 / private Xvfb + D-Bus with a localhost page, the legacy blank guest was still pending at 1,703 ms; the new no-page result returned in 35 ms. The red cursor and badge remained visible after 2,100 ms. A delegated native snapshot read the same original webContents in 18 ms without returning form values or query data. These are single fixture observations, not a benchmark or proof of the reported live 60-second stall. |
| Assistant dashboard | The installed-OMP Electron test passed (1/1): 1566, 1366, 1024, 800 and 480 px layouts; opening the managed chat after collapsing Workspace revealed the same browser ID and URL. The journal reopened in the real CLI. |
| Native command bridge | 5/5 passed, including installed OMP 19.6.1 RPC and interactive writers, native model and effort selection without additional provider prompts. |
| Startup PC permission | 17/17 focused startup checks passed on fixtures. This is not a real-account attachment test. |

To repeat the bounded browser, native-command and dashboard runs on an isolated machine, see the [presence tests](../../desktop/features/browser/browser-presence.test.cjs), [command tests](../../desktop/features/ai-assistant/native-commands.test.cjs), [Desktop test](../../desktop/features/ai-assistant/ai-assistant-ui.test.cjs) and [startup tests](../../desktop/features/codex-dot/codex-dot.test.cjs). Package and live-account evidence from earlier candidates does not certify this revision.

### Integrated dashboard/command/startup Debian candidate (2026-12-29)

`dist/ai-assistant-dashboard-v2/omp-desktop-1.0.0-amd64.deb`
SHA-256: `a8899dc94b93ffc6d0a284701bbe3806e3d47e1877a7626aff701bb8b5501ead`

Built on Linux amd64 with Node 24.18.0, Electron 45.6.1, installed OMP 19.6.1, on the existing `parity/desktop-ai-assistant` working tree (base `7cbd579`). No installation or live-profile changes. No production dependencies; because npm is absent, invoked the already-installed Electron Builder 26.18.0 directly using a temporary `npm list`-only shim that returned the empty production dependency graph, with `--config.npmRebuild=false`. The package checker passed and 18 implementation files matched the built ASAR byte-for-byte.

- `node --test --test-concurrency=4 'desktop/features/**/*.test.cjs'`: **574 passed, 164 opt-in skips, 0 failed/cancelled** (738 total), exit 0.
- Focused browser, assistant, Codex Dot and reveal suite: 48 passed, 1 opt-in skip, exit 0. Native command/model suite with installed OMP and isolated UI: 20/20, exit 0. Offline ledger checks: 40/40, exit 0.
- Source Electron Assistant end-to-end: 1/1, exit 0; confirmed exact browser target through first prompt/journal materialization, ordinary reveal, native model choice reflected in composer with no extra provider request, and both journals reopened in the installed CLI.
- After `dpkg-deb -x` into a disposable directory, ran `OMP_DESKTOP_TEST_BINARY="$binary" OMP_DESKTOP_TEST_CLI=/absolute/path/to/omp OMP_DESKTOP_UI_TEST=1 node --test --test-concurrency=1 desktop/features/ai-assistant/ai-assistant-ui.test.cjs desktop/features/codex-dot/codex-dot-ui.test.cjs desktop/features/settings/live-preferences-ui.test.cjs`: **4/4**, exit 0.
- `node scripts/check-linux-package.cjs dist/ai-assistant-dashboard-v2/omp-desktop-1.0.0-amd64.deb` and `git diff --check`: exit 0. Human production-account acceptance, real startup after an installed package, and the exact originally reported 60-second live stall remain unverified. Command discovery is not unrestricted command execution: model/effort/Advisor, interactive Plan entry, session/context/statistics reads, and explicitly approved compaction/extended-context changes are supported; other commands are classified as dedicated-tool or local-only with reasons.

### Browser render and retention follow-up candidate (2026-12-29)

`dist/ai-assistant-browser-render-fix-v2/omp-desktop-1.0.0-amd64.deb`
SHA-256: `050d6b8b2d93bdd66e936de0a0fb6fa2b9f168d53f361ce51a9d53d4c8c384e7`

Live owner-reported symptom after the earlier candidate: a signed-in page was readable by the delegated model but visually blank after opening its chat. Reproduced in a disposable Electron/Xvfb compositor fixture before the fix: an existing native Browser WebContentsView remained behind its newly activated full-window chat renderer even though layout reported `shown`. The fixed compositor test verifies visible pixels, the same guest ID, URL, one main-page request, preserved unsent form text and scroll. Main-document readiness now settles the visual progress indicator separately from pending network resources. Delegated read-only snapshots report a redacted page URL and bounded viewport instead of invented zero metadata, without form values or mutation references.

Also reproduced and fixed a writer/scope handoff path: opening another chat while Dot controls a live browser retains that exact current-grant writer; genuine native scope is required for new authority; a bounded host-resolved same-profile bootstrap preserves access to already verified chats only, and explicit revoke, mismatch or expiry fails closed. Overlapping same-request catalog refreshes retain only a private previously verified candidate for reuse of unchanged journal handles, never a live stale catalog. The exact origin of every live stale-writer event has not been established.

- Real isolated compositor regression failed on prior source, then passed on the correction (1/1). Installed-OMP Assistant UI source test passed (1/1, 21.7s), including retention, same guest, revoke and reopening journals. Catalog/bootstrap focused regressions 15 passed and 4 CLI-gated skips.
- Standard `node --test --test-concurrency=4 'desktop/features/**/*.test.cjs'`: 576 pass, 165 opt-in skip, zero failed or cancelled (741 total), exit 0.
- Extracted-package tests with `OMP_DESKTOP_TEST_BINARY`, `OMP_DESKTOP_TEST_CLI` and `OMP_DESKTOP_UI_TEST=1`: `desktop/features/ai-assistant/ai-assistant-ui.test.cjs`, `desktop/features/browser/browser-popup.test.cjs`, `desktop/features/codex-dot/codex-dot-ui.test.cjs`, 4/4 exit 0. Package checker and matching nine implementation files against ASAR passed.
- Test fixtures used private display/profile and loopback synthetic data; no live-account/browser session or installed package was changed. Human verification of this exact candidate remains pending.

### Workspace index / dashboard option B (2026-12-29)

The native right-hand dashboard groups Dot-managed chats by their verified workspace, not by title or folder basename. It neither clones Dot’s website nor needs a second chat browser. Viewing the index alone does not prompt OMP or open the website.

**Source integration check:** from the project root on Linux with Node, private Xvfb/D-Bus, and OMP 19.6.1 at `$OMP_DESKTOP_TEST_CLI`:

```sh
OMP_DESKTOP_UI_TEST=1 node --test --test-concurrency=1 desktop/features/ai-assistant/ai-assistant-ui.test.cjs
```

The test uses a disposable profile, loopback provider and synthetic Dot server. It verifies two chats in one workspace; two independent workspaces both named `app`, distinguished by parent name without revealing a full path; group keyboard activation, temporary search reveal/restoration, empty search, status filters and navigation; retained browser identity; unmodified control-profile journal; and exact CLI reopen. At 1566, 1366 and 1024 CSS pixels the dashboard stays to the right, while at 800 and 480 it is an independent collapsible panel. Search, disclosure and resizing do not prompt the provider or reload the previously opened Dot webview. Optional screenshots: set `OMP_DESKTOP_QA_IMAGES` to an existing private directory; composited capture additionally needs `xdotool` and ImageMagick `import`.

**Observed source run:** final installed-OMP integration passed 1/1, exit 0 (39.8 s), on Node 24.18.0 / Electron 45.6.1 / Linux amd64. The two requested labels were `app (north-app)` and `app (south-app)`; the captured disposable X11 composition showed both groups beside the synthetic embedded Dot page. The Codex Dot companion UI tests passed 2/2. One interim run passed the dashboard checks but failed later in the existing embedded Browser setup with its URL input disabled and the workspace reported unavailable; the final isolated run completed that path.

**Debian candidate:** `dist/ai-assistant-workspaces-dashboard-v2/omp-desktop-1.0.0-amd64.deb` SHA-256 `a283095c08373b75c72efb08ef0ea315de4a3e3003564d34924bfe585afadc6c`. Built with Electron Builder 26.18.0, no production dependencies or rebuild (temporary npm-list-only shim because npm was absent). Debian packaging checker passed; the four changed production files match the packaged ASAR byte-for-byte. Extracted candidate tested with `OMP_DESKTOP_TEST_BINARY=<extracted>/opt/OMP Desktop/omp-desktop`, `OMP_DESKTOP_TEST_CLI=<installed omp>` and `OMP_DESKTOP_UI_TEST=1 node --test --test-concurrency=1 desktop/features/ai-assistant/ai-assistant-ui.test.cjs desktop/features/browser/browser-reveal-ui.test.cjs desktop/features/codex-dot/codex-dot-ui.test.cjs`: 4/4 passed, exit 0, including existing Browser guest compositor and on-demand Dot guest regression. Both offline roadmap checks passed (40 tests; 395 features). No install or live-account sign-off.

**Human check pending:** In two disposable projects with the same folder name, create two managed chats in the first and one in the second. In **AI Assistant → Workspace index**, collapse the first group, search for one of its chats, then clear the search. The original group should be collapsed again. Without leaving the dashboard, expand a chat and confirm its status and available tools. Follow **Open chat** to the intended journal. With the Dot website explicitly open, resizing or filtering must not change its conversation, draft or page. Do not mark this as a live-account or human acceptance result until a named tester tries the candidate.

### First assistant Browser tab selection follow-up (2026-12-29)

A reported screenshot showed the initial New tab launcher selected next to a live background Browser. Previously a first Dot navigation persisted an inactive Browser if the chat had no prior tab state, while renderer binding appended Browser to New tab without changing selection. Foreground auto-reveal depended on the Dot badge, which the delegated OMP snapshot legitimately clears.

- Reconcile the verified chat's first live Browser to a sole, selected Browser tab when its only existing tab is the unused New tab launcher. Preserve existing human-selected tabs; explicit **Open Browser tab** selects Browser without deleting an intentionally added New tab. The normal **Open chat** preserves the current tab selection. No new browser creation, page navigation, reload, browser authority or polling is involved in reconciliation.
- Reproduced the exact incorrect selection in the renderer regression before the fix (exit 1; actual New tab selected with Browser unselected); after the fix, that check passed. `node --test desktop/features/workspace/bugfixes-regression.test.cjs desktop/features/ai-assistant/ai-assistant.test.cjs desktop/features/browser/browser-presence.test.cjs`: **22/22 passed**, exit 0. Changed JavaScript syntax and `git diff --check` passed.
- `OMP_DESKTOP_TEST_CLI=<installed omp> OMP_DESKTOP_UI_TEST=1 node --test --test-concurrency=1 desktop/features/ai-assistant/ai-assistant-ui.test.cjs`: **1/1 passed**, exit 0, 21.9 s. In a disposable profile, Dot navigated a hidden provisional chat to a local page. The first journal materialization preserved the guest; the OMP agent then read it through the actual installed Browser Use helper, without exposing the fixture's private form value. Dot presence cleared. Ordinary chat reveal showed Browser alone, selected; deliberately opening New tab, reentering the dashboard and opening that chat preserved the intentional selection. Clicking the explicit Browser control selected Browser and kept New tab. The original guest ID, URL, unsent form value and scroll position were unchanged. CLI reopen and revocation remained covered. Interim attempts timed out in existing dashboard geometry/selection checks or could not discover a native Browser tool; the passing test waits for the restored rail and exercises the enabled helper if the native tool is not advertised.
- A previously persisted inactive Browser from older versions is indistinguishable from a deliberate choice, so it is not destructively migrated. Existing explicit choices and the 32-tab limit remain in force. No real-account session was used.

**Debian candidate:** `dist/ai-assistant-browser-single-tab/omp-desktop-1.0.0-amd64.deb` SHA-256 `56f0b6996860559e9cf85186719f59531ef92dab78ab847face0d46584f3ca01`. The four changed production files in the built ASAR matched source byte-for-byte. The extracted-candidate Assistant E2E and companion Browser compositor checks passed 2/2, exit 0 (26.2 s) with `OMP_DESKTOP_TEST_BINARY=<extracted>/opt/OMP Desktop/omp-desktop`, `OMP_DESKTOP_TEST_CLI=<installed omp>`, `OMP_DESKTOP_UI_TEST=1 node --test --test-concurrency=1 desktop/features/ai-assistant/ai-assistant-ui.test.cjs desktop/features/browser/browser-reveal-ui.test.cjs`. The first test runs the extracted app; the separate compositor fixture launches its own Electron process. No installation and no live-account acceptance.

**Human check pending:** Ask Dot to navigate a newly opened disposable OMP chat's embedded Browser, then delegate a read-only inspection of that same page to its OMP agent. Open the chat: Browser should be the sole selected tab, regardless of Dot's badge. Deliberately add New tab, return to the Assistant dashboard and reveal the chat: manual selection should remain intact; click **Open Browser tab** to return to the unchanged page.

### Combined workspace polish candidate (2026-12-29)

`dist/ai-assistant-workspaces-polish/omp-desktop-1.0.0-amd64.deb` SHA-256 `17fafb971056992a5fb81fd7dbb9301e78ad8a5199b2bd4e43faa1d6d36edc60`. Includes the Browser-only first reveal, background native compaction with explicit human review, and neutral workspace dashboard colors using the existing theme tokens. Disposable Chromium synthetic fixture compared folder backgrounds, borders, icons and status text under the default dark and simulated light palette (tested contrast >5.9:1); no live account or human acceptance claim.

`node --test --test-concurrency=4 'desktop/features/**/*.test.cjs'`: 579 passed, 166 opt-in skipped, zero failures/cancellations. Electron Builder 26.18.0 package built using the temporary npm-list-only shim (no production dependencies, `npmRebuild=false`), checker passed and eight changed production files matched ASAR bytes. Extracted package with `OMP_DESKTOP_TEST_BINARY=<extracted>/opt/OMP Desktop/omp-desktop`, `OMP_DESKTOP_TEST_CLI=<installed omp>`, `OMP_DESKTOP_UI_TEST=1 node --test --test-concurrency=1 desktop/features/ai-assistant/compact-ui.test.cjs desktop/features/ai-assistant/ai-assistant-ui.test.cjs desktop/features/browser/browser-reveal-ui.test.cjs`: 3/3 passed (42.8 s, exit 0), including exact one native compaction after approval and unchanged foreground, retained Browser guest and actual OMP journal reopen. No installation, push or named live acceptance.

## Gate 2: named human acceptance recipe (not signed off)

Partial live evidence from tester-supplied screenshots: Desktop showed an authenticated OMP tool call while the live Dot thread reported finding a saved chat and completing a turn in a newly created chat. The write test reportedly completed without presenting an approval, so it did not exercise the human-review boundary. The live browser snapshot timed out; Dot correctly distinguished saved history from current page observation. The already-open manual tab is not the assistant guest. On the current revision, repeat on a harmless page in the exact embedded tab; test an explicitly isolated guest separately. The installed package hash was not confirmed; these observations are not acceptance of the final candidate.

Use a **disposable Linux amd64 account or VM** with an authorized test Dot account, installed `omp` and `codex`, and a synthetic OMP fixture (no personal transcripts, credentials, or production accounts).

1. Inspect and explicitly install the reviewed `omp-desktop-1.0.0-amd64.deb` package (verify its SHA-256 against the candidate record) and launch OMP Desktop normally from the OS application menu.
2. Confirm **AI Assistant** is hidden by default. Enable **Settings → Integrations → AI Assistant** and open **AI Assistant** in the sidebar. Confirm the native connection view and **OMP chats** appear without loading Dot’s web chat. Choose **Open chat**: the conversation is on the left and the dashboard is on the right at desktop widths. Collapse/reopen at a narrow width.
3. Connect this PC to Dot (without enabling Computer Use). Click **Allow OMP access**, cancel once (confirm status stays Off), then grant for **This session** and verify **live Dot** discovers the `omp_*` tools.
4. Keep an unrelated OMP chat focused with an unsent draft and type in it while asking Dot in its existing cloud thread to:
   - List projects/chats and resume an old seeded chat, wait for its reply, and choose a follow-up based on that reply.
   - Create a second new chat and send a prompt in parallel.
   - Trigger a tool approval or HTML form and confirm it stays `waiting_human` with no foreground modal until you click **Open chat** to review and deny/approve it.
   - Exercise Files, Git, Changes, Subagents, Side chat, Autoresearch read, Llama status, Terminal (`pwd -P`), Browser (local test page submit/screenshot), and Audit open + **View audit** reveal.
5. Verify Dot-managed chats appear in both **AI Assistant** and **Sessions → Active** with **Dot** attribution; test **Stop**, minimizing / hiding to tray, **Revoke**, Disconnect, session expiry, and **Remember for this Dot and profile** across restart + Forget.
6. On a local fixture, open an existing Browser tab, check that the OMP grant explains embedded-site access and ask Dot to use that tab. Open the managed chat from the dashboard: verify the same page and tab, Dot’s red cursor between actions, and a bounded failure or clean handover when a delegated OMP turn asks for a snapshot. Verify no blank guest or navigation is created by the read, and the stale page binding/cursor does not survive human takeover, tab close or revoke; revoking OMP access also blocks new operations. Check another chat stays untouched.
7. In an idle connected chat, use `omp_commands` to list, inspect and select an actually offered model and effort. Check Desktop and OMP agree without sending a prompt. Try an unoffered option, a local-only command and a change during a pending human decision; confirm no model/decision changes. Check dashboard filters, activity labels and available tools on two managed chats.
8. Leave startup reconnect off and restart; verify no automatic PC connection. With a disposable authorized account/profile, connect manually, cancel then confirm **Reconnect this PC on startup**; restart without opening Dot’s web chat. Check the correct PC reconnects and OMP/Computer Use remain off unless independently granted. Change profile or revoke the attachment; verify no silent reattachment. Turn off startup reconnect and restart again.
9. After quitting OMP Desktop, verify cross-client state in a terminal with `omp --profile <profile> --resume <id>` against the exact same store (path, cwd, active branch, attachments, replies once, untouched control profile).
10. Record tester name, date, OS/arch, source revision, package SHA-256, OMP and Codex versions, permissions tested, expected vs actual results, and sanitized observations. If live Dot cloud does not expose executor-local MCP tools, report that exact service limitation with no screen-control fallback.

### Background context compaction

An open native writer need not be the *selected tab*. Run `omp_commands inspect compact` and then `run compact` with a fresh request key for an idle, verified, saved chat. A visible, non-minimized Desktop window presents one native dialog naming the target chat, project, profile and session ID. Cancel (the default), an expired 45-second review, a disconnected requester, a revoked grant, a changed writer or a competing human decision does not authorize compaction. No dialog activates the target, starts a second writer, or enters text. With no eligible Desktop window, show the app and make a fresh request; **the target chat can stay in the background**. This is not an unattended approval or an app-closed daemon. Other commands retain their original requirements; profile-wide extended-context changes still require a visible target.

Disposable evidence, installed OMP 19.6.1 / Linux amd64: `OMP_DESKTOP_TEST_CLI=$(command -v omp) OMP_DESKTOP_UI_TEST=1 node --test desktop/features/ai-assistant/compact-ui.test.cjs`. One synthetic background writer, a separate foreground draft and a loopback provider: cancel left the target journal byte-identical and made no provider call; accept wrote one native compaction entry and the same request key did not call the provider again. The foreground draft, selected view and unrelated journal remained unchanged. This is automated evidence, not human sign-off.
