# Linux daily chat 0.9.10 — maintainer report

Received 2026-12-06 from `Solthodox`, who authorized public credit for this Linux amd64 daily-chat milestone. The tested desktop build was 0.9.10 at [`ac2b4971a0`](https://github.com/Solthodox/omp-desktop/commit/ac2b4971a00b412f6214417df82f159a25d8a442). Its Debian candidate artifact SHA-256 was `73b663f3b19143544c01453ebc2d1d1066abb413d908d3cc844cf1c5f475f65a` according to the [scripted report](https://github.com/Solthodox/omp-desktop/pull/64#issuecomment-7461846309), not a personal checksum measurement reported by the tester.

## Human report

The maintainer reported, verbatim, “everything works as expected” and “just now, mop version 0.9.10 and all the features of this contribution has been tested and working”. Here 0.9.10 identifies the tested **desktop** build; the installed CLI version was not confirmed by the tester. This is a transcribed human report, not an assistant-performed human test. No particular fixture, individual refusal, provider-backed generation/edit, or package checksum measurement was reported by the tester.

## Scripted evidence

The [#64 scripted report](https://github.com/Solthodox/omp-desktop/pull/64#issuecomment-7461846309) reports actual Linux OMP 19.4.5 fixture checks: 30 focused Electron/RPC cases, two offline roadmap checks (40 Python tests and parity), package build/check, and seven extracted-package workflow/image cases, all exit 0. That report distinguishes OMP-returned image bytes from Markdown references; it does not demonstrate an eligible image-generation provider. The six merged implementation PRs are [#55](https://github.com/Solthodox/omp-desktop/pull/55), [#57](https://github.com/Solthodox/omp-desktop/pull/57), [#59](https://github.com/Solthodox/omp-desktop/pull/59), [#61](https://github.com/Solthodox/omp-desktop/pull/61), [#63](https://github.com/Solthodox/omp-desktop/pull/63), and [#64](https://github.com/Solthodox/omp-desktop/pull/64). The merged application tree matches the tested source `ac2b4971a0` for README, desktop, package manifests and scripts.

Only the bounded normal-use milestone for drafts, project file mentions, queued/immediate Steer, retry, copy and Session Info is signed off. Detailed error paths, the broad per-feature parity contracts, later builds and other platforms remain separate. The 0.9.2 [workspace milestone](workspace-linux-0.9.2.md) is precedent for scope, not evidence for this revision.
