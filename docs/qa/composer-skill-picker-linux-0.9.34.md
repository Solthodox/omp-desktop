# Linux composer skill picker 0.9.34 — maintainer review

## Human report

On 2026-12-08, maintainer `Solthodox` reported from **Desktop 0.9.34**, Linux amd64 with installed OMP 19.4.7: “The skills properly render and select.” The maintainer accepted the candidate and requested the merge. This records the maintainer’s observation, not an agent-performed human test. The project/profile, individual test inputs, and refusal results were not supplied. No personal project, profile path, conversation, or credentials are reproduced here.

Human acceptance is limited to displaying and selecting installed skills in the structured desktop composer. It does not establish human coverage of native execution in every mode, full CLI slash dispatch, automatic compaction, MCP management, or other platforms.

## Scripted evidence

Application revision [`7b7a6c7cb5`](https://github.com/Solthodox/omp-desktop/commit/7b7a6c7cb5c0e800f6eaaefcb898909d351a5c46). Linux amd64 `omp-desktop-0.9.34-amd64.deb` SHA-256: `137bd6305ec9fc0360e0e95ecdf3327763198d7ef93bcdcf87fc0e23b884ab1e` (verified by automation, not separately reported by the human tester).

On Linux amd64, extract the Debian archive with `dpkg-deb -x`, point `OMP_DESKTOP_TEST_BINARY` at its executable and `OMP_DESKTOP_TEST_CLI` at standalone OMP 19.4.7 ([source pin](https://github.com/can1357/oh-my-pi/tree/b9b6b55799bc495990d761c4c5f9cd8043e12f9d)), and set `OMP_DESKTOP_UI_TEST=1`. The [composer integration](../../desktop/features/workspace/composer-commands.test.cjs) uses a private X server, two disposable projects, separate profiles, and a loopback model. Automation did not install the package system-wide.

```sh
npm run test:package-linux
node --test --test-concurrency=2 desktop/features/workspace/composer-commands.test.cjs
```

Both commands exited 0. All three real Electron cases passed with none skipped:

| Case | Observed result |
| --- | --- |
| Skill picker and dispatch | Scoped suggestions matched the installed CLI registry. A word-start slash inside the draft listed skills without discarding surrounding text or starting a writer. A selected skill rendered as a blue icon and label. Escape, removing a selection, stale skills, and literal slash arguments retained their intended draft behavior. Passive browsing preserved profile bytes and the lease; dispatch to ordinary, Plan and Goal writers preserved the expected journal, arguments and supported PNG. |
| Advisor | Enabling or disabling affected only the verified chat’s writer. The configured fixture Advisor emitted a native review in ordinary and Plan chats without modifying profile settings or enabling it in a second writer. |
| Manual Compact and MCP status | Passive preview drew saved usage without connecting. During compaction, the feed showed progress and two sends waited, then dispatched in order after the saved boundary; an empty chat refused compaction. MCP showed the current fixture server connection without invoking a tool or changing config. |

Both offline roadmap commands in [CONTRIBUTE.md](../../CONTRIBUTE.md#check-the-roadmap) exited 0 after recording this milestone.
