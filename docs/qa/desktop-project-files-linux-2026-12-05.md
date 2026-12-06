# desktop-project-files — Linux maintainer report

- **Received:** 2026-12-05 UTC. This assistant transcribed the maintainer's fixture output and reply; it did **not** operate their installed app or see per-step screenshots.
- **Reporter:** repository maintainer `Solthodox`. They created the disposable corpus using `python3 -B scripts/make_file_fixture.py "/tmp/omp files example"` and pasted its expected path, marker, pixel and SHA-256 output. After the in-app checklist they wrote **“all passing, merge and mark as working, and next.”** No individual click results, after-browse hash report, installed package digest or screenshots were supplied; the statement is maintainer-reported acceptance of the checklist, not assistant-observed execution.
- **Scope promoted:** Linux x86_64 0.6.0 selected-project Files tab from [PR #27](https://github.com/Solthodox/omp-desktop/pull/27) at `d55c5b4d3aa00462f831faca55eee0c314a4f7f5`, merged as `3f1ce4070ca86eb01b9bc49cfbceb2640ee65a8a`. The terminal output establishes the created fixture, not which build the human had installed or which files they clicked.
- **Not covered:** per-chat panel binding, session navigator, document parsers beyond text/raster, editing, macOS or Windows. `desktop-file-panel` remains `Not working`.

## Scripted acceptance

[Feature-revision CI](https://github.com/Solthodox/omp-desktop/actions/runs/47564477536) passed the Node suite, parity ledger and Debian build/package inspection. Locally at the feature revision, `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" npm test` passed **21/21**, including two marked project roots, SHA-before/after comparison, literal HTML-as-text, PNG decoded pixels and alpha, symlink/traversal/binary/missing/size failures and an actual Electron Files tab. `npm run package:linux && npm run test:package-linux` built and inspected the 0.6.0 Debian package. An automated unpacked packaged-window inspection showed North's 2×1 image enlarged to 320×160 with a transparency checkerboard; it is **not** human testing. CI does not set the optional real-OMP/display test variables; the committed tests live at [desktop/test/project-files.test.cjs](../../desktop/features/files/project-files.test.cjs) and [desktop/test/window.test.cjs](../../desktop/features/workspace/window.test.cjs).

## Human acceptance

The maintainer was instructed to open the installed 0.6.0 app from its menu, choose North and South project folders, inspect same-named text files and differently colored images in Files, refuse the binary and outside-project symlink, compare the post-browse fixture hashes, then remove a disposable South file and check its missing-file message. They supplied the **before** fixture report with distinct North/South guide and image hashes, then reported **“all passing.”** This is their acceptance of the selected-project checklist. The after-browse hashes, error text, actual image pixels and package SHA were **not** pasted back; do not present those as assistant-observed results.

The `Working` status applies only to the reported Linux 0.6.0 selected-project preview, not the full per-chat file panel or OMP read tool.
