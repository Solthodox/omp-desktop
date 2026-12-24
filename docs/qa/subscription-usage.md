# Subscription usage (Linux Desktop)

**Scope:** The small **Usage** ring beside the sidebar profile shows the lowest of the currently reported quota percentages, not a pooled balance, total usage, token spend, context size, or number of messages you can send. Click it to show individual windows in the anchored popover, even with no chat open. **Refresh** asks OMP for another snapshot; it does not reset a limit, spend a credit, select an account, or force the upstream provider to refresh. This implements part of `usage-meter`, not history, enforcement, or full billing parity.

## Where the numbers come from

Desktop asks the selected installed OMP CLI for the active profile’s `usage --json --redact` output, outside the project directory. Profile-installed usage extensions can participate; project-only extensions are not intentionally loaded. The host projects provider, account ordinal, reported windows and timestamps into the renderer; it does not expose the credential, provider metadata or the raw report. A one-shot check after the CLI confirms the ready session-catalog scope and pending workspace setup settles populates the ring. An explicitly superseded startup check can retry once after revalidation; it never polls the provider or retries an ordinary provider failure. The short in-memory cache speeds up opening and reopening. Profile and account changes invalidate cached data; the ring goes neutral on sign-in/out until a deliberate check. A failed refresh may show the previous result in the popover **marked stale**, but not a numeric ring. Past a reported reset, the old percentage is unknown until a newer observation; the ring expires the affected window locally even while the popover is closed.

- **Codex:** Show the actual reported window, not a guess based on “primary” or “secondary.” For example, 36% used for five hours means **64% left**; a separate seven-day reading is not extrapolated from it. Additional model-specific limits remain separate. Two accounts with the same provider are not averaged.
- **Antigravity:** An OMP-installed usage provider can report a model or account quota. The pinned OMP 19.4.4 chat provider is named `antigravity-cli`; its built-in usage registry has no Antigravity quota adapter. A working chat login does not by itself supply quota telemetry. If this profile reports no allowance, there is no valid 5-hour or weekly figure to display. A retry-after notification and an estimated reset are not substitutes for a measured window.
- **Interpretation:** A reported zero is distinct from an absent amount. A window without an explicit reset does not get a fabricated countdown. These are quota observations, not a guarantee that the next request will be accepted or billed in a particular way.

## Native CLI evidence

Checked installed Linux OMP **19.6.1**, with a new temporary HOME, XDG directories, agent directory, empty project, offline setup, inert credentials only and no live provider traffic:

| Input to installed `omp usage --json --redact` | Observation (all commands exited 0) |
| --- | --- |
| Empty profile, with and without extension loading | No reports and no unreported accounts; not “100% left.” |
| Synthetic stored Antigravity credential (checked both `antigravity-cli` and `antigravity`); no usage source registered | Bulk output has no Antigravity row. Adding `--provider` with the stored provider ID exposes an `accountsWithoutUsage` row, while the never-configured control provider returns none. Absence in the bulk report cannot diagnose sign-in. |
| Registered synthetic Antigravity extension returning only a seven-day limit with `remainingFraction: 0.22` | Returned exactly that window and fraction for the canonical `antigravity-cli` ID as well as the `antigravity` alias; no five-hour reading was present. Profile-configured extensions were honored in the normal bulk command. `--no-extensions` removed the configured source. |

This evidence verifies installed CLI data shape and availability behavior, not a real Google or Codex balance. For the pinned source, see [CLI aggregation](https://github.com/can1357/oh-my-pi/blob/cb67fc9fe65eda84e9c237e872c14e61d941cfcc/packages/coding-agent/src/cli/usage-cli.ts), [built-in usage registry](https://github.com/can1357/oh-my-pi/blob/cb67fc9fe65eda84e9c237e872c14e61d941cfcc/packages/ai/src/usage/registry.ts), and [Codex limits](https://github.com/can1357/oh-my-pi/blob/cb67fc9fe65eda84e9c237e872c14e61d941cfcc/packages/ai/src/usage/openai-codex.ts).

## Run the focused checks

From the repository root with its usual test dependencies:

```sh
OMP_DESKTOP_TEST_CLI="$(command -v omp)" node --test desktop/features/providers/subscription-usage.test.cjs
OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" node --test desktop/features/providers/subscription-usage-ui.test.cjs
```

The host check exercises the installed CLI with isolated profile fixtures when the CLI variable is set. The Electron check needs the installed CLI, Electron, Xvfb and D-Bus. It opens an isolated workspace with deterministic quota responses, not the operator’s subscription. Run the UI test with its opt-in enabled; a skipped run is not a pass. The installed-CLI observations above are separate from the Desktop fixture.

**Initial row/modal scripted results (Linux, 2026-12-24, OMP 19.6.1):** 7/7 host tests and 1/1 private-display Electron test passed (combined exit 0; no skips). Synthetic accounts and meters only. The offline roadmap checks passed: 40 tests; 393 distinct feature rows. No packaged human or personal-subscription verification is claimed.

## Human comparison (pending)

1. Use the candidate build and a disposable QA profile. With no chat open, wait for the small ring beside the profile to show a value or a clearly unknown state, then click it. Compare with the same installed OMP version and profile’s `omp usage --json --redact` locally, at roughly the same time. Never attach raw provider JSON, credentials or unredacted account identities.
2. In a fixture that reports 36% used for the five-hour Codex window and 22% remaining for Antigravity’s weekly window, expect **64% remaining** and **22% remaining**, respectively. With only those two valid readings the ring should show 22%; its tooltip must describe the lowest reported quota. Check per-model limits, a true zero, a missing amount and absent reset; none should borrow a value from another window or account.
3. Close the popover with Escape or an outside click and reopen with keyboard or pointer, then refresh. Observe anchored placement, keyboard focus, and explicit loading or stale/error state if the read fails. Confirm the composer and profile menu remain usable and the ring stays beside the profile. Switch to a second disposable profile; the first profile’s percentages must not leak. Verify that an expired measurement does not become 100%, and signing out removes the old percentage. Opening Usage must not create a chat, send a prompt or change a subscription.
4. Record platform, Desktop build, OMP version and redacted observations. A packaged human run is pending. Keep the broader `usage-meter` row **Not working** until its scripted and human gates are complete.

## Initial row/modal candidate verification (2026-12-24)

Before the ring/popover design revision: local branch `feat/subscription-usage`, based on main `05d787c`: combined Providers and Usage host/UI suite **10 passed, 0 skipped**, offline Python suite **40 passed**, parity ledger check and syntax/whitespace checks passed. Debian candidate built to `dist/subscription-usage/omp-desktop-1.0.0-amd64.deb`; inspection and a second private-display Usage UI run against the packaged `linux-unpacked/omp-desktop` both passed (1 test, 0 skipped). SHA-256 `240a0484c0e8f81b0004e0d54933a2b757dd200776ba6025686e7495cdd8d9d7`. This is automated fixture evidence only: installation and human live-account comparison remain pending.

## Ring/popover candidate verification (2026-12-24)

The revised compact profile-adjacent ring was verified with installed OMP 19.6.1 using disposable profiles and private-display Electron. All 12 focused Providers/Usage checks passed (no skips); full default suite: 504 passed, 145 opt-in skips, no failures. All 40 offline Python tests, parity ledger, syntax and whitespace checks passed. Debian package inspection and packaged ring UI test passed (1 test, no skips). The candidate is `dist/subscription-usage-ring/omp-desktop-1.0.0-amd64.deb`, SHA-256 `0042fcbd2a2c471539a007a815bf722125f1edbb9a101e920bc2f8d2c219080f`. Real subscription comparison remains a human gate; no user credentials or balances were read.
