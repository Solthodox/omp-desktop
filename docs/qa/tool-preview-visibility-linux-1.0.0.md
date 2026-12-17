# Tool preview visibility — Linux 1.0.0 candidate

The **Sensitive preview withheld** filter has been removed from the desktop projection and display layers. Tool arguments, tool results, streamed edit previews, saved-chat rows, session search, Advisor notes, todo items, worker logs, subagent outcomes and live tool cards now retain their text after terminal escape/control-character stripping and the existing size limits. Credential-like paths and values such as `.env`, private-key paths, `Authorization: Bearer …`, API-key assignments and token assignments are no longer replaced or suppressed. Only unrelated error/audit sanitizers remain.

## Agent-run evidence

- `npm test` — 319 tests, 219 passed, 0 failed, 100 skipped (UI tests require the opt-in Electron environment).
- `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test desktop/features/chat/stream-phases.test.cjs` — 1 passed, 0 failed. A live RPC bash tool result containing `Authorization: Bearer PRIVATE_TOOL_RESULT` is now shown in the tool activity timeline instead of being withheld.
- Focused projection tests cover tool-feed previews, live/saved edit changes, interactive turn projection, Advisor notes, async jobs, session preview/search and reported changes.
- Repository search confirms no active references to `WITHHELD`, `withheld`, `Sensitive preview withheld`, `sensitiveField`, `hasCredentialText` or the credential-preview regexes remain in `desktop/` or `scripts/`.
- `npm run package:linux` — exit 0. `dist/omp-desktop-1.0.0-amd64.deb` SHA-256 `0cc99ffb228c4f24fb66b7fc5af112130b8975af3a9ebcd7007a364dd1a04ac0`; packaged `tool-feed.cjs` contains no withholding filter. `npm run test:package-linux` — passed. The assistant did not install the package.

## Human verification

Install the rebuilt package, open a chat that previously showed **Sensitive preview withheld.**, and expand the tool activity/card details. Confirm the original arguments/result text is visible; previously saved chats should show the same after reopening. Record tester, date, OS/arch, package hash and OMP version.
