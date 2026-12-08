# Linux agent workspace 0.9.28 — maintainer review

## Human report

On 2026-12-08, maintainer `Solthodox` approved merging the **0.9.28** Linux amd64 candidate: “finally all working. we can merge this contribution and mark its features as working.” This records the maintainer’s own review, not an agent-performed human test. The review series used the installed OMP 19.4.7 and the maintainer’s existing CLI configuration with a real model. No personal project, journal, prompts, or credentials are reproduced here.

During review the maintainer exercised Plan review and execution, opened saved conversation history, inspected Advisor feedback against the CLI, and checked delegated tasks and names in the conversation and workspace. Their final message accepts the candidate after the fixes to those flows. The maintainer did not separately report a package checksum, exact per-case inputs, or repeat every refusal on the final build. Earlier screenshots and bug reports are not signed off as passing runs.

This sign-off is scoped to the everyday Linux desktop surfaces in `desktop-linux-agent-workspace`: Plan review and saved approval history, rendered Advisor feedback, and per-chat subagent summaries and retained outcomes. It does not certify every Plan/Goal command, Advisor routing or limits, child control and transcripts in all modes, setup or settings-resource parity, or other platforms.

## Scripted evidence

Application revision [`ffa3a55c74`](https://github.com/Solthodox/omp-desktop/commit/ffa3a55c7410ada168f5f292dcb3e4eb05b6b92a). Local `omp-desktop-0.9.28-amd64.deb` SHA-256: `8fdcad2a1f73a3e7301e34fe2cae92cbe0fb156947356fb498a17fde17cc2e23` (automation, not a second human measurement).

On Linux amd64, extract that Debian archive and set `OMP_DESKTOP_TEST_BINARY` to its executable, `OMP_DESKTOP_TEST_CLI` to standalone OMP 19.4.7, and `OMP_DESKTOP_UI_TEST=1`. The tests use a private X server, disposable fixture projects and profiles, and a loopback model. The package was not installed system-wide for automation.

```sh
node --test --test-concurrency=2 desktop/features/workspace/{plan-ui,subagents-ui,interactive-ask}.test.cjs desktop/features/tools/generated-image.test.cjs
```

Exit 0: four passed, none skipped.

| Tested surface | Observed result |
| --- | --- |
| [Plan history and approval](../../desktop/features/workspace/plan-ui.test.cjs) | Normal prompt, Plan, revision and fresh execution completed. Reopening restored the earlier conversation and exact recorded approval without sending that conversation into the fresh model context. With the fixture planning source unavailable, the app showed **Plan approved**, not a user quote. |
| [Subagent panels](../../desktop/features/workspace/subagents-ui.test.cjs) | Actual OMP children used their assigned names; the wait card showed outcomes and timing. Both completed children reappeared after relaunch without another model request. An unrelated chat did not show them. |
| [Advisor card and activity](../../desktop/features/tools/generated-image.test.cjs) | An Advisor concern rendered with a severity badge and bordered card; HTML-like note text remained inert. A trailing note did not hide the final answer, and later activity preserved chronological order. The card assertion uses a fixture note. |
| [Plan Ask](../../desktop/features/workspace/interactive-ask.test.cjs) | The installed OMP question opened in the desktop, preserved hidden form fields and submitted only explicit answers. Cancel and Stop did not leave the chat busy. This is scripted coverage, not a separate human sign-off. |

On the same application revision, `node --test desktop/features/sessions/{session-preview,session-history}.test.cjs desktop/features/workspace/plan-review.test.cjs` with `OMP_DESKTOP_TEST_CLI` set to OMP 19.4.7 exited 0 (19 passed). This included Execute, Compact and Keep, and rejection of a missing or other-project planning source without attributing recovered approval text to the user. `npm run test:package-linux` exited 0 on the above archive. Both offline roadmap commands in `CONTRIBUTE.md` also exited 0.
