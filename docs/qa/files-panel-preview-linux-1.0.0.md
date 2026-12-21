# Files panel preview QA (Linux, 2026-12-18)

Roadmap: **desktop-file-panel**. Automated evidence only. This does not change human sign-off or install the candidate.

- At 1600 px with a 680 px Files rail, hiding the tree expanded the Markdown reader from 452 px to 654 px. The selected file, Find query, and reader scroll stayed put. At 900 px the existing full-width workspace kept the file and active match (line 1273). The narrower drill-down test verified keyboard-only Tree/Preview switching, Back focus on the selected file, and Parent focus on the directory just left.
- The packaged Electron captures showed a rendered heading, inline formatting, quote, disabled in-line task boxes, table, and colored Solidity fence. Code has line numbers and horizontal scrolling. HTML/script in the Markdown fixture stayed literal, and remote images/links made no requests. A normal project-relative link opened the contained file through the existing scoped Files entry point. Find searches the numbered Raw view, and Preview/Raw preserves the reading position.
- Code uses an offline lexical highlighter, not a language server. Unsupported/dense source falls back to raw with 1,000 lines per page. Markdown lexer budget: 128 Ki UTF-16 units, ~4,000 lines, plus line, table, depth and DOM limits. HTML remains literal, image markup shows alt text, and external links are inert in Preview. Existing vendored Marked 18.4.0 (MIT) is reused. No new dependency, CDN, or permission.

Commands run from the repo (all exit 0):

    export OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$HOME/.local/bin/omp"
    export OMP_DESKTOP_REVIEW_SCREENSHOTS=/tmp/omp-files-review-9e425ef
    node --test --test-concurrency=1 desktop/features/files/*.test.cjs desktop/features/workspace/{workspace-tabs,chat-panels,composer-layout}.test.cjs
    for f in desktop/features/files/{renderer,presentation,markdown-preview,syntax-preview}.js desktop/features/files/{markdown-preview,syntax-preview,tree-disclosure}.test.cjs desktop/features/workspace/workspace-tabs.test.cjs; do node --check "$f"; done
    git diff --check
    python3 -B -m unittest discover -s scripts -p 'test_*.py'
    python3 -B scripts/check_parity.py
    npm run package:linux -- -c.directories.output=dist/files-panel-preview
    npm run test:package-linux -- dist/files-panel-preview/omp-desktop-1.0.0-amd64.deb
    export OMP_DESKTOP_TEST_BINARY="$PWD/dist/files-panel-preview/linux-unpacked/omp-desktop"
    export OMP_DESKTOP_REVIEW_SCREENSHOTS=/tmp/omp-files-packaged-9e425ef
    node --test --test-concurrency=1 --test-name-pattern='Files renders safe Markdown|narrow Files:' desktop/features/{workspace/workspace-tabs,files/tree-disclosure}.test.cjs

Results: 37 checkout tests, 2 packaged UI tests, 40 roadmap unit tests. Private Electron display, disposable projects/profiles and loopback model on installed OMP 19.6.1. ASAR Files JS/CSS assets matched the checkout byte for byte. The Linux package check verified the Chromium sandbox helper, AppArmor user namespace policy and app-menu entry.

Candidate SHA-256: c528a4424d96d2d7f62e08e5dda352d8d2665a067e3e23ce9348bd4bfc138eb8
