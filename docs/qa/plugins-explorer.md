# Plugins explorer (candidate)

OMP Desktop's sidebar **Plugins** destination does not replace OMP's plugin registry. Installed rows come from the installed CLI runtime's `PluginManager.list()` and `MarketplaceManager.listInstalledPlugins()`. Discover reads only the configured marketplace catalogs through the native manager. The pristine empty profile has no catalog subscriptions: the desktop never adds a recommended source automatically.

- **Installed:** actual package/link or marketplace installation, enablement (as reported), native version, scope, and shadowing.
- **Discover:** search across configured cached catalog entries with their origin. Add a catalog explicitly with a native confirmation. A registration fetch is distinct from installing a plugin. Refresh reads the current local metadata; updating a remote catalog remains a separate OMP CLI action.
- **Store layout:** responsive grid or list, small/medium/large density, locally remembered display choices, stable local colored initials, and click-through details with bounded native publisher/category/version/license/tags/source metadata. No external image requests or untrusted markup. The detail view keeps the original explicit install confirmation and scope checks.
- **Install:** choose selected profile or project (marketplace installation only); native validation and explicit confirmation, then a typed MarketplaceManager install. No fallback to npm if a catalog vanishes. The host rereads the identified entry/fingerprint before applying, checks profile/generation, and does not force-reinstall or auto-reload existing sessions. A catalog may specify a floating source; native OMP owns source resolution and writes.
- Browse uses a scratch OMP bootstrap, no chat writer or installed extensions. The worker starts with a disposable HOME and rebinds only the selected native OMP directory resolver after startup; it does not use personal Git/npm credentials. Catalog sources depending on home-relative paths or private auth may not work through this explorer. Existing legacy-only XDG registry adoption is not performed by this view; use the native CLI to migrate. Metadata is plain text and bounded; raw registry records and credentials are not projected to the renderer.
- External concurrent CLI/catalog updates cannot be locked by the desktop; OMP determines the actual installation against its current catalog. An uncertain exit is reconciled through fresh inventory, never automatically retried. Restart or open a new session to load newly installed capabilities; this feature does not silently reconfigure active chats.
- Arbitrary npm/git plugin installation, enable/disable, upgrade, removal and feature configuration remain native CLI operations; they are not claimed by this candidate.

## Evidence commands

```sh
node --test desktop/features/plugins/*.test.cjs
OMP_DESKTOP_TEST_CLI=/absolute/path/to/omp OMP_DESKTOP_UI_TEST=1 node --test desktop/features/plugins/plugins-native.test.cjs
OMP_DESKTOP_TEST_CLI=/absolute/path/to/omp OMP_DESKTOP_UI_TEST=1 node --test desktop/features/plugins/plugins-ui.test.cjs
node --check desktop/features/plugins/plugins-bridge.mjs
git diff --check
```

The installed-runtime test creates a disposable HOME, project and local marketplace. It starts no provider prompt and uses no credentials, network source, or personal profile. It verifies cancellation, registration, exact marketplace discovery and project-only installation. An actual human should run a candidate package with a separate disposable OMP profile and verify sidebar navigation, search, empty state, registration, Cancel and project install against the same local fixture; compare CLI `omp plugin list --json` and confirm the previous draft remains intact. Record package hash, exact OMP version, revision, date, and tester. No human sign-off is implied by these tests.

## Scripted candidate evidence

Installed OMP 19.6.1, Linux amd64, disposable HOME/project: local catalog registration and project-only installation passed; Electron private-display UI verified native cached catalog content, search, plain text metadata, catalog-dialog cancellation, return to chat and unchanged draft. No live remote catalog was downloaded or real credentials used.

## Store layout follow-up (2026-12-24)

Linux amd64, installed OMP 19.6.1, synthetic local catalog (four entries). The focused native + Electron + projection/host run passed 8/8: `OMP_DESKTOP_TEST_CLI="$HOME/.local/bin/omp" OMP_DESKTOP_UI_TEST=1 node --test --test-concurrency=1 desktop/features/plugins/*.test.cjs`. The private-display Electron test was repeated on the final packaged binary using `OMP_DESKTOP_TEST_BINARY="$PWD/dist/native-plugin-store/linux-unpacked/omp-desktop"` (1/1). Verified grid/list, small/medium/large density, preference persistence, multi-column layout, distinct locally generated colors, detail metadata, safe literal markup, author email/remote icon omission, search, cancellation and unchanged chat draft. Visual inspection of synthetic grid and details screenshots confirmed the install action remains visible. No live catalog or account used in tests. `python3 -B -m unittest discover -s scripts -p 'test_*.py'` (40/40), `python3 -B scripts/check_parity.py`, syntax, `git diff --check`, packaging, and Debian verification passed. Candidate package SHA-256: 8864b6b3b7c5df717ac6fd0cd92944f1f642264f31104652427faf3fc214b2d6. No human sign-off or global installation performed.
