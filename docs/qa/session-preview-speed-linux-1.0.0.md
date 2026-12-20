# Saved-chat preview speed — Linux 1.0.0 candidate

2026-12-16 · branch `feat/file-visualization-1.0.0` from `main` at `a2dbbaf` · installed OMP `19.6.1` · Linux amd64.

Package from this test run: `dist/omp-desktop-1.0.0-amd64.deb` · SHA-256 `f2057436e65e2a13d6a089d3608cd02f63bc50d448a3260378f1a66548cb8f18` (built and checked, not installed by the agent; superseded by the facelift rebuild described in [ui-facelift-linux-1.0.0.md](ui-facelift-linux-1.0.0.md)).

## Why old chats were slow

- OMP stores a chat as a plain JSONL journal. The desktop is a read-only client and does not keep a separate session database. Opening **Reading saved conversation…** performs a passive preview: the host verifies the opaque selection handle against the profile (including duplicate-ID checks across the scope), streams and parses the journal to find the active branch, projects the messages/tools, verifies image blobs and then sends the history to the renderer. Compact indexed stores like Codex Desktop can load a timeline without reparsing the journal.
- The active-branch projection read each saved record with its own async `file.read` call. For a long chat that was tens of thousands of syscalls. The preview also re-read the last branch records separately to detect a failed latest assistant turn.
- Very large old chats still cost time proportional to their journal size, number of stored images and plan-origin history; the passive read must validate the file rather than trust an unverified cache.

## Change and benchmark

`desktop/features/sessions/session-preview.cjs` now uses a bounded 1 MiB read-ahead buffer for sequential branch records, falls back to an exact read for records larger than the chunk, and collects the tail entries during the same projection pass instead of reading them again. Bounds, identity checks, malformed-file refusals and read-only behavior are unchanged.

Synthetic disposable journal benchmark (`2000` vs `20000` saved messages, matching project/profile):

| Case | Before | After |
| --- | ---: | ---: |
| 1.15 MB / 2,000 entries preview | 213 ms | 91 ms |
| 11.54 MB / 20,000 entries preview | 1455 ms | 435 ms |
| Same preview from in-memory cache | 28 ms | 25 ms |

## Agent-run evidence (not human acceptance)

| Command | Exit | Observed result |
| --- | ---: | --- |
| `node /tmp/opencode/bench-sessions-big.cjs` and `node /tmp/opencode/bench-sessions.cjs` | 0 | Disposable synthetic journals measured before/after; 20,000 saved messages improved from 1455 ms to 435 ms. No personal transcripts or profile data were read. |
| `node --test desktop/features/sessions/session-preview.test.cjs desktop/features/sessions/session-catalog.test.cjs desktop/features/sessions/session-history.test.cjs` | 0 | 26 passed, 5 gated skips; new regression test previews a 360-message branch spanning multiple read-ahead chunks. |
| `npm test` | 0 | 210 passed, 98 gated skips, 0 failed (includes the new long-branch preview test). |
| `npm run package:linux` / `npm run test:package-linux` | 0 | Rebuilt package; Debian sandbox helper, AppArmor policy and app-menu entry verified. |
| `python3 -B -m unittest discover -s scripts -p 'test_*.py'` | 0 | 40 passed. |
| `python3 -B scripts/check_parity.py` | 0 | 392 distinct features; 19 Working, 373 Not working. |
| `git diff --check` | 0 | No whitespace errors. |

## Human acceptance needed

In a disposable Linux account/VM with installed OMP 19.6.1, install the package after verifying its hash and open a large saved chat. Confirm the preview finishes faster and matches the original transcript after scrolling/loading older history. Record tester, date, package hash, OS, chat size and observed timing; this document does not claim a human acceptance run.
