# Active chats filter (Linux desktop)

Roadmap: `desktop-session-nav`, pinned OMP 19.4.4
(`cb67fc9fe65eda84e9c237e872c14e61d941cfcc`); scripted native fixture:
installed OMP 19.6.1, Linux amd64. This is a Desktop navigation preference,
not a new CLI command or claim of terminal-process discovery.

The icon next to Search toggles connected-only history. Connected idle
writers count as active; saved previews do not. The view lists the matching
projects and active pinned chats, expands active groups by default, and
restores ordinary group expansion when disabled. Search remains an explicit
all-saved-chats search; parked drafts remain separate. An unmaterialized writer
is counted and marked as not yet listed, never represented by a fabricated
saved journal. Ordinary running/unread indicators retain their meaning.

The existing retained-view activity broadcast projects live targets against
the receiving catalog's exact native scope (CLI, profile and canonical store)
and identity. Native handles in all pages are available from the catalog's
existing snapshot; no scan, polling, extra OMP process, journal mutation or
new IPC authority is added. Other terminal clients are outside this filter.
The Active-only preference is synchronized between retained views.

## Scripted gate

```sh
node --test desktop/features/sessions/active-sessions.test.cjs
OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" \
  node --test desktop/features/sessions/active-filter-ui.test.cjs
```

Run the second command again with `OMP_DESKTOP_TEST_BINARY` set to the
executable from the inspected Debian package. The real installed CLI fixture
uses private Xvfb, disposable HOME/profile, two recorded projects and a local
loopback provider. It verifies connected-but-unsaved, running, connected idle,
retained views, a closed pinned chat, unrelated saved chats, restoration after
disconnect, unchanged saved journal bytes, draft preservation, identical native
owner, and no extra provider calls from filtering. The pure tests cover exact
scope/identity matching, unavailable rows and beyond-first-page projection.

## Human gate (not yet performed)

Install the inspected candidate in a disposable account. Open two saved chats
and leave a third connected, with a draft on another screen. Turn Active only
on/off beside Search. Confirm the connected chat remains listed when it stops
generating, closed chats and inactive projects disappear, and toggling off
restores the original groups; disconnect the writer and confirm the active list
empties. Switch profile and check for stale rows; verify Search still searches
saved history. Record date, tester, profile fixture, package SHA and actual
outcome. Do not promote the roadmap row solely on scripted evidence.

## Recorded scripted results (2026-12-24)

- Active projection and retained-view host tests: 6 passed, exit 0.
- Native Active-only UI: passed in checkout and packaged executable, exit 0
  each (OMP 19.6.1). Observed the active project alone, the idle writer still
  listed after completion, inactive pin hidden, restored history and draft.
- Broader native navigation/Mission Control run: 5 passed, 2 failed, exit 1.
  Both failures reproduced at the exact assertions in the unchanged prior
  Mission Control package (session-navigation.test.cjs:268 and :322; observed
  transient writer count 1 vs 0, observed held lease list empty vs expected
  ID). No attempt made to weaken those tests/ownership safeguards.
- Python offline fixtures 40/40; parity ledger 394 features; syntax and
  whitespace checks passed.
- Debian build and package inspection exit 0; 100 MiB, SHA-256
  `861c15763d198b106f0c5239f776f3e0d1e6f41a9d4ce867fe850aff80609acc`.
  Debian sandbox helper, AppArmor policy and desktop entry verified.

- Final ordinary suite: 567 passed, 162 opt-in skips, zero failures (exit 0).
