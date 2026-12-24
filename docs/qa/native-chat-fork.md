# Native chat fork — candidate QA

Roadmap: `session-fork` (remains **Not working** until named human acceptance).
Surface: structured Linux Desktop chat using the installed OMP RPC v2 writer.
Public baseline: `b1f09686c728555fea2eaa00780ebf188fec8f10`.

## Upstream contract

Pinned OMP source `cb67fc9fe65eda84e9c237e872c14e61d941cfcc` (19.4.4 reference):
[RPC fork](https://github.com/can1357/oh-my-pi/blob/cb67fc9fe65eda84e9c237e872c14e61d941cfcc/docs/rpc.md),
[native fork tests](https://github.com/can1357/oh-my-pi/blob/cb67fc9fe65eda84e9c237e872c14e61d941cfcc/packages/coding-agent/test/rpc-fork.test.ts).
Use native `{type:"fork",entryId}` including the selected assistant message;
this is not `branch` (edit/resend before a user prompt), `navigate_tree` (in
the same journal), or a full-context `/fork` without an entry ID. It moves the
current idle OMP process to a new journal, including native artifacts.
A cut in an assistant tool-call batch extends through its recorded results
when the complete batch can be verified on the active path.

The Desktop host validates the selected entry and current leaf against the
verified journal and RPC; it checks source identity/digest, child ancestry and
identity, parentSession and leases. It issues one native command, never
replays a prompt, and cannot construct or rewrite the journal. The source
draft stays in the original chat; the child starts with an empty draft. Native
lineage is resolved in the current profile/catalog; it is not a separate
Desktop ancestry store. Missing/ambiguous parents have an unavailable notice.

## Agent-run evidence

Before implementing the integration, on Linux using the existing installed
OMP 19.6.1 and the repository's `createResumeFixture` with its isolated home,
profile/project and synthetic loopback text provider, a direct native RPC
oracle confirmed:
- two turns (four messages) in the source; fork of first assistant retained
  precisely the first two message IDs;
- fresh child ID and path; header parentSession exactly source path;
- source bytes unchanged (SHA-256 comparison); zero provider calls for fork;
- RPC lease report held only the child, no unknown IDs; exit 0, fixture removed.

On the cloud candidate checkout, combined offline focused tests (Node 24.24.0)
exited 0: 43 passed, 6 skipped (installed OMP-specific tests unavailable).

```sh
node --test desktop/features/chat/rpc-connection.test.cjs \
  desktop/features/chat/native-chat-fork.test.cjs \
  desktop/features/sessions/session-branch.test.cjs \
  desktop/features/sessions/session-catalog.test.cjs \
  desktop/features/sessions/session-history.test.cjs
git diff --check
```

Focused installed-version and actual Desktop checks (run in an isolated
disposable fixture with the installed CLI, never real chats/credentials):

```sh
OMP_DESKTOP_TEST_CLI=/absolute/path/to/omp \
  node --test desktop/features/chat/native-chat-fork.test.cjs

OMP_DESKTOP_TEST_CLI=/absolute/path/to/omp OMP_DESKTOP_UI_TEST=1 \
  node --test --test-name-pattern='native reply fork|edit and resend|middle prompt edit|held source writer' \
  desktop/features/workspace/conversation-actions.test.cjs
```

Native fixture checks include child and parent openable independently and the
new child-only prompt absent from the original. UI fixtures exercise the
menu, source draft preservation, child-only input, parent navigation/reload,
missing parent and held-source refusal. These are not human acceptance.

On the actual Linux machine with installed OMP 19.6.1, both new private-display
Electron cases (`--test-name-pattern='native reply fork'`) passed, exit 0
(2/2, 22.99 s). The preview menu shows the unavailable action and explicit
Reconnect chat instruction; after deliberate connection the native fork
works without a provider call. With a separate CLI writer holding the source,
even dispatching a synthetic click on the disabled preview action creates no
journal and sends no provider request; source selection and draft are intact.
The existing independent lease probe returned a false negative on the same
installed version and pristine baseline. OMP may create a continuation while
resuming a contended journal, so reply branching deliberately never starts a
writer from a read-only preview. No lock-file inspection or bypass is used.

## Scope and remaining human gate

No new Git worktree or project-file rollback is implied; chats share the
existing workspace filesystem. Branching requires an already connected,
verified structured writer; reconnect explicitly via Chat details if viewing
a saved preview. Interactive/PTY,
unsupported or unsettled writers, uncertain ownership, stale or incomplete
ancestor chains and unresolved tool batches refuse safely. Native extensions
may cancel; missing native support is a visible refusal, not an emulated
fallback. There is no claim of native pane/window-placement parity. A parent
marker identifies the verified parent, not an invented persisted cut point.

In an isolated profile with a local test model, open a saved chat with two
completed replies. From the saved preview, open a reply's action menu and
confirm the unavailable action explains the Reconnect chat prerequisite.
Use Chat details → Reconnect chat to open its writer explicitly, with no
other writer open. Hover the first reply and choose **Branch in new chat**. Confirm the child contains that reply and its preceding
prompt but not the later turn. The source draft must stay in the original.
The child must open without a model request. Send a unique new prompt in the
child and click **Continued from chat** to navigate back to the original;
verify its later turn and draft remain, and the child-only prompt is absent.
Reopen the child after a Desktop restart and repeat the parent navigation.
While a CLI writer owns the source, inspect its read-only preview; branch
action must remain unavailable without opening another writer. Also try a
queued/in-progress turn in the connected chat; branching must refuse. Record date, actual installed OMP
version, Desktop build/package SHA, OS/arch, exact observed outcomes and
refusal, without real transcript text or credentials.

**Human acceptance:** pending; not signed by an agent.
