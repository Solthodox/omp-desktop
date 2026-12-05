# host-workspace — Linux maintainer sign-off

- **Report received:** 2026-12-05 UTC. This assistant transcribed the maintainer’s reply at their explicit request; it did **not** witness the actions or create screenshots.
- **Reporter:** repository maintainer `Solthodox`, the user who wrote “okay merge the pr and mark this as ready too. everything passes” in direct response to the manual-test recipe.
- **Scope:** Linux x86_64 workstation with installed `omp-desktop` Debian package 0.2.0 (amd64), source [merge `bd5a3b9`](https://github.com/Solthodox/omp-desktop/commit/bd5a3b988ce86d43be487ce0a4db87fc6de46cd8). The installed CLI was previously probed as OMP 19.4.4; the maintainer did not give the exact displayed CLI version or paths in their human reply.
- **Not covered:** macOS, Windows, session browsing, starting conversations, extra `--add-dir` permissions, provider authentication or future package versions.

## Scripted acceptance

[Passing CI for the feature revision](https://github.com/Solthodox/omp-desktop/actions/runs/47548902046) included Node workspace tests, the roadmap gate, dependency installation and the sandboxed Debian package build/inspection. In local checks on the same feature revision, `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" npm test` passed **12 tests**. A real OMP 19.4.4 child resolved two disposable projects and inherited, default and named profile settings against the CLI reference; the Electron UI switched two fixture paths, and the host returned only allowlisted, non-secret settings. The isolated automated Electron test used `--no-sandbox` and is **not** proof of a sandboxed installed app. `npm run test:package-linux` passed with both old 0.1.0 and new 0.2.0 packages in `dist/`. The prior `host-detect` 0.1.0 sign-off remains separate.

## Human acceptance

The user was asked to install the 0.2.0 package and manually test it with a disposable CLI home and two project directories: an inherited named profile versus explicit default, project-specific versus profile composer settings, agent-directory values compared with `omp config path`, a canceled directory picker, a nonexistent project and an invalid named profile. After the package smoke check was corrected to choose 0.2.0 when both package versions were present, the maintainer reported **“everything passes”**, and specifically requested the PR be merged and the feature marked ready. This is a **maintainer-reported pass of that presented checklist**, not an assistant-observed replay; exact CLI output strings and screenshots were not supplied. The separately listed `host-add-dir` feature is not covered.

The Linux 0.2.0 project/profile-inspection scope can be promoted on the reported human acceptance and linked scripted proof. No behavior on other operating systems is promoted.
