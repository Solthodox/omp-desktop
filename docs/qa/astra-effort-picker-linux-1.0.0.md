# Astra reasoning effort picker (Linux, 2026-12-18)

Roadmap: **models-selection**. Automated evidence only. No human sign-off or replacement of the installed app.

On OMP 19.6.1, the selected openai-codex/gpt-6.3-astra catalog record reported low, medium, high, xhigh, max and persistent. Native OMP RPC included off. Desktop's fixed validator rejected the entire RPC array because persistent was unknown to it. The embedded bridge used the same fixed vocabulary as a filter and dropped only persistent. This is a Desktop parsing bug, not an unavailable model or a provider inference failure.

Both paths now accept bounded effort identifiers from the current OMP session. If the session API cannot report them, explicit metadata for that same model is the only fallback. A missing ladder never grants levels based on a model name or reasoning flag. Before applying a choice the transport checks that it is still offered for the verified live session/model. If there is no adjustable offer, the summary keeps the verified current effort or shows Model default; model browsing remains available.

The tests run the real installed CLI in private profiles and disposable projects. A fixture injects only the advertised model identity/capability fields, with a dummy key and loopback endpoint. The independent native RPC, Desktop RPC, and embedded interactive bridge all accepted and confirmed persistent. The RPC menu also displayed off; the interactive selector did not offer it. The new Electron test selected Persistent without submitting its draft, then switched back to the non-reasoning model with no positive levels. A non-offered ultra and out-of-scope or malformed values were rejected. No authentication, real chat, production settings, or OpenAI inference request was used.

Exact commands (from the repo):

    export OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$HOME/.local/bin/omp"
    node --test --test-concurrency=1 desktop/features/models/{astra-effort-ui,astra-efforts,model-options,model-recovery}.test.cjs desktop/features/workspace/interactive-handoff.test.cjs
    for f in desktop/features/models/{chat-options.cjs,model-options.js,astra-efforts.test.cjs,astra-effort-ui.test.cjs} desktop/features/chat/{rpc-connection.cjs,interactive/bridge.mjs} desktop/test/helpers/astra-effort-fixture.cjs; do node --check "$f"; done
    git diff --check
    npm run package:linux -- -c.directories.output=dist/files-and-astra-effort
    npm run test:package-linux -- dist/files-and-astra-effort/omp-desktop-1.0.0-amd64.deb
    OMP_DESKTOP_TEST_BINARY="$PWD/dist/files-panel-preview/linux-unpacked/omp-desktop" node --test desktop/features/models/astra-effort-ui.test.cjs
    export OMP_DESKTOP_TEST_BINARY="$PWD/dist/files-and-astra-effort/linux-unpacked/omp-desktop"
    node --test --test-concurrency=1 --test-name-pattern='Electron offers the installed CLI Astra|Files renders safe Markdown|narrow Files:' desktop/features/models/astra-effort-ui.test.cjs desktop/features/files/tree-disclosure.test.cjs desktop/features/workspace/workspace-tabs.test.cjs

The pre-fix Files-only binary reproduced the exact Effort unavailable state and failed the new regression as expected (exit 1). The rebuilt candidate includes both Files and Astra effort changes. No dependency changes.

Combined candidate SHA-256: 08cbc7171186a391c8bbeead6e1c23b39a17751d5f8c0783823f7805c322a1e6

Final exits: checkout suite 0 (11/11, including embedded interactive handoff and saved-model recovery); packaged suite 0 (3/3, including the two Files regressions); syntax, diff, roadmap, package build and package checks 0. The installed ASAR stayed unchanged.
