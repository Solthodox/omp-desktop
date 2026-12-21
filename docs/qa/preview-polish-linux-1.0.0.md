# Offline preview polish (Linux, 2026-12-18)

Roadmap: **desktop-file-panel** and read-only Changes/Git review. Evidence below is automated, not human sign-off.

- Files uses the Sessions sidebar glyph and a directional chevron for the directory tree. Enter toggles the tree without dropping the selected file, active find result, scroll, or focus. Verified at 1100 px (drill-down) and 900 px (full-width workspace with chat still accessible).
- The Files Markdown view renders Mermaid as static themed SVG, not raw HTML. A bounded, local Web Worker runs the vendored engine without network APIs; the renderer constructs a restricted set of SVG elements and attributes without loading links, styles, images, or scripts from the diagram. Large drawings scroll inside a keyboard-focusable figure. Invalid, blocked, or oversized diagrams show a readable reason plus the original code. Raw/Preview and ordinary Markdown behavior remain intact. All eight project architecture flowcharts were checked against the actual vendored engine and SVG projection; live Electron additionally covered valid, broken, blocked-link, and wide examples.
- Bounded Solidity highlighting recognizes declarations, types, storage, properties, comments, NatSpec, strings and numbers, including mixed-case file extensions. Git unified and split previews reuse the palette with visibly red removed lines, green added lines, and distinct hunk headers. A native OMP edit reproduced a numbered Changes diff in Electron and confirmed matching colors. A reported write without a diff still shows the existing note; no synthetic diff or extra file read is substituted. Oversized/unrecognized code remains plain and diff colors do not depend on the syntax pass.
- Mermaid 13.0.0 is the unmodified local bundle pinned by SHA-256, under MIT with upstream MIT/BSD-3-Clause/ISC notices. See [vendor provenance](../../desktop/features/files/vendor/mermaid-13.0.0/NOTICE.txt). No npm dependency or lockfile changes. No CDN. Mermaid preview limits: up to 12 diagrams per document, 16,384 characters and 300 lines per diagram, 4-second layout timeout. Clicks, external images, active HTML, custom init/frontmatter, and unsupported SVG primitives are intentionally not rendered.

Commands run from the repository root with OMP 19.6.1 and isolated profiles:

    export OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$HOME/.local/bin/omp"
    export OMP_DESKTOP_REVIEW_SCREENSHOTS=/tmp/omp-preview-polish-a1d768
    node --test --test-concurrency=1 desktop/features/files/*.test.cjs desktop/features/git/*.test.cjs desktop/features/tools/rpc-tools.test.cjs desktop/features/workspace/workspace-tabs.test.cjs
    node --test desktop/features/files/{mermaid-preview,markdown-preview}.test.cjs
    for f in desktop/features/files/{renderer,markdown-preview,mermaid-preview,mermaid-worker,syntax-preview}.js desktop/features/files/{syntax-preview,markdown-preview,mermaid-preview,tree-disclosure}.test.cjs desktop/features/git/{diff-preview.js,renderer.js,diff-preview.test.cjs} desktop/features/tools/{reported-changes.js,rpc-tools.test.cjs} desktop/features/workspace/workspace-tabs.test.cjs scripts/local-text-provider.cjs; do node --check "$f"; done
    node --check desktop/features/files/vendor/mermaid-13.0.0/mermaid.min.js
    git diff --check
    python3 -B -m unittest discover -s scripts -p 'test_*.py'
    python3 -B scripts/check_parity.py
    npm run package:linux -- -c.directories.output=dist/preview-polish
    npm run test:package-linux -- dist/preview-polish/omp-desktop-1.0.0-amd64.deb
    export OMP_DESKTOP_TEST_BINARY="$PWD/dist/preview-polish/linux-unpacked/omp-desktop"
    export OMP_DESKTOP_REVIEW_SCREENSHOTS=/tmp/omp-preview-packaged-a1d768
    node --test --test-concurrency=1 --test-name-pattern='preview polish|Files sidebar icon|real OMP tools' desktop/features/files/tree-disclosure.test.cjs desktop/features/tools/rpc-tools.test.cjs desktop/features/workspace/workspace-tabs.test.cjs

The candidate is cumulative with the Files and Astra fixes. The package workflow checked the Chromium sandbox helper and AppArmor launcher, and compared the engine, notices, worker, preview modules and workspace markup in ASAR byte for byte. It did not install the candidate.

Checkout suite: 50 passed; one pre-existing Autoresearch startup test timed out (exit 1). The exact isolated retry below passed (exit 0). All 11 Markdown and Mermaid tests passed separately (exit 0), as did the final preview-polish Electron regression, the 40 Python fixtures, roadmap check, syntax and diff checks, and the Debian build and inspection. No settings or source files were changed to pass the unrelated startup test.

    OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$HOME/.local/bin/omp" node --test --test-name-pattern='autoresearch journal opens without creating an OMP experiment' desktop/features/workspace/workspace-tabs.test.cjs

Final candidate SHA-256: 8385e5d5355915fb896c4b3bed36d363770c2174c0f2712359b1f742647f8065

Final packaged Electron suite: 3/3 passed (exit 0), covering compact tree/focus, real native OMP Changes, and Mermaid/Solidity/Git via the actual packaged window. Screenshot names include mermaid-and-tree.png, solidity-highlight.png, git-unified-colors.png, git-split-colors.png and reported-solidity-diff.png. These were generated from synthetic projects only.

Files changed:
- desktop/features/files/{renderer.js,renderer.css,markdown-preview.js,markdown-preview.test.cjs,mermaid-preview.js,mermaid-preview.test.cjs,mermaid-worker.js,syntax-preview.js,syntax-preview.test.cjs,tree-disclosure.test.cjs}
- desktop/features/files/vendor/mermaid-13.0.0/{mermaid.min.js,LICENSE,THIRD_PARTY_NOTICES,NOTICE.txt}
- desktop/features/git/{diff-preview.js,diff-preview.test.cjs,renderer.js,renderer.css}
- desktop/features/tools/{reported-changes.js,reported-changes.css,rpc-tools.test.cjs}
- desktop/features/workspace/{renderer/index.html,workspace-tabs.test.cjs}
- scripts/local-text-provider.cjs, README.md, and this QA record.
