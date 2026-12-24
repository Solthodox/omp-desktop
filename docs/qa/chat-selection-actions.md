# Chat selection actions (Linux)

Refinement of `chat-btw` and the structured chat composer, based on desktop merge
`b1f0968` and the existing native OMP RPC/runtime integration. No new provider,
credential path, IPC operation, session format or chat writer is introduced.

- Highlight text in one user or assistant message. A small toolbar appears
  next to the selection. **Add to chat** appends an editable plaintext quote to
  the current draft. **Ask in side chat** stages the same quote in the existing
  native OMP `/btw` panel. Neither action sends a prompt; edit and explicitly
  Send/Ask to do that. This is a quotation, not a native message-ID backlink.
- Existing drafts and attachments are preserved. A quoted side draft retains
  its current topic, including a new topic while history loads. If the topic
  disappears, the user must choose a topic before sending.
- Native BTW is gated by the existing installed-CLI capability check
  (OMP 19.4.7+). Main composer commands must be finished before adding a quote.
  Selection spanning multiple messages, controls, or non-message content is
  not eligible. Literal `@` and `/skill:` references are refused with guidance
  (OMP can interpret them instead of literal prose); no characters are silently changed into references
  or files. Whitespace/line breaks are preserved within the rendered excerpt,
  and the existing draft size limit is enforced without truncation.
- Keyboard: select text with the normal browser selection keys, then
  Alt+Shift+R focuses the toolbar. Tab/arrow keys move between its buttons,
  Enter/Space activate, Escape dismisses. The toolbar is clamped to the
  visible conversation.

## Automated evidence

Cloud checkout: `node --test desktop/features/chat/selection-actions.test.cjs
desktop/features/chat/side-chat-panel.test.cjs desktop/features/chat/btw-state.test.cjs`.
Includes quotation, eligibility and DOM-event fixtures, draft/attachment preservation, late
history/topic mismatch, explicit separate side question, and scope reset.
14 passed, 0 failed, exit 0. Syntax and diff checks passed. The offline
roadmap suite passed on Linux (40 cases, no skips), as did check_parity.py.

Actual app integration: on a disposable Linux profile with installed OMP,
Electron dev dependencies and private display helper available, run:
```sh
OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI=/absolute/path/to/omp \
  node --test desktop/features/chat/selection-actions-ui.test.cjs
```
This test uses only a local synthetic model and checks that staging either
action causes no model request, explicit side Ask causes one, main history
and draft remain unchanged, and explicit main Send causes one more. No
installed OMP or runnable Electron display was available in the cloud
checkout; on Linux amd64 with installed OMP **19.6.1**, this isolated test
passed (exit 0, 1/1). It also exercised the keyboard shortcut, arrow-key
navigation and Escape, and a synthetic-conversation screenshot confirmed the
toolbar is anchored to the selected message within the available chat column
at 1440×900 with both side panels open. No personal profile or credentials
were used.

## Human acceptance (pending)

In a disposable conversation on Linux, select some prose with a mouse,
then with the keyboard. Confirm the toolbar remains readable near both
edges; normal Copy still works. Add a quote with pre-existing text and an
attachment; confirm both remain and nothing is sent until explicit Send.
Repeat with a new and an existing native Side chat topic; confirm no extra
main transcript row appears. Try an excerpt containing `@`, an oversized
selection, a selection spanning multiple rows, and switching chat with
the toolbar open. Confirm no unintended attachment, truncation, or
cross-chat draft. Record revision, installed OMP version, and dated
maintainer observation; this feature's human acceptance is not claimed.
