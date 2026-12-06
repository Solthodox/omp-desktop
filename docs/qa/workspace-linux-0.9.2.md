# Linux workspace 0.9.2 — maintainer report

Received 2026-12-06 UTC from repository maintainer `Solthodox`. This report is about **0.9.2**, not the earlier 0.9.0 candidate or the subsequent visual-polish preview.

## Human report

After asking to merge the workspace, the maintainer identified the build they used as 0.9.2 and reported: “everything, the chat, model selection, the sessions menu, git and files explorer...” This is their report of working everyday use, transcribed by the assistant; it is not an assistant-performed human test. The tester did not report their package checksum, CLI version, fixture, exact model or individual error-path outcomes. No private project or transcript is included.

## Scripted evidence

The tested Linux amd64 application revision is [`9650efc02c`](https://github.com/Solthodox/omp-desktop/commit/9650efc02c118b36423e72ec9138258144c2f71a); the local 0.9.2 Debian artifact tested by automation had SHA-256 `827ed16fe129b759f17255f3ecd6e3f33378dd2831eacdf8b7086adb3d3aa82e`. With installed OMP 19.4.5 and disposable local-model projects/profiles, `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" node --test desktop/test/{model-options,window,chat-panels,session-navigation,rpc-tools,session-resume,rpc-connection,rpc-turn,rpc-image,session-catalog,workspace-smoke,local-provider,package}.test.cjs` exited 0 (37 passed, none skipped). The Python roadmap tests (40 passed), parity check, Linux package build and package check exited 0. The packaged Electron window opened a new tools-off chat without a prompt, used the selected model at High effort and displayed the North file marker. These are **automated** observations, not additional claims about what the maintainer did.

| Delivered scope | Implementation and evidence |
| --- | --- |
| Read-only session metadata and profile-scoped discovery | [#36](https://github.com/Solthodox/omp-desktop/pull/36) |
| Original-chat resume, model/identity checks and writer ownership | [#38](https://github.com/Solthodox/omp-desktop/pull/38) |
| Sessions grouped by project; draft and settlement checks on switching | [#40](https://github.com/Solthodox/omp-desktop/pull/40) |
| Configured tools, native one-call decisions and chronological tool cards | [#42](https://github.com/Solthodox/omp-desktop/pull/42) |
| Chat-bound Git worktree and staged/unstaged diffs | [#44](https://github.com/Solthodox/omp-desktop/pull/44) |
| Chat-bound Files, media previews and isolated human smoke launcher | [#46](https://github.com/Solthodox/omp-desktop/pull/46) |
| Automatic no-tools startup, folder chooser, dark workspace and model/effort picker | [0.9.2 revision on #47](https://github.com/Solthodox/omp-desktop/pull/47) |

Only the reported basic Linux workspace milestone is signed off here. The report does not establish human verification of denied writes, lease contention, stale-response races, other platforms, new styling in later builds, persistent profile defaults, a complete interactive CLI, or unsupported document types.
