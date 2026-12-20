# Llama local serving utility — Linux 1.0.0 candidate

## Scope

The **Llama** workspace utility discovers models from the user's local `llm` setup (`llm list` / `llm status`), shows each model's port, laptop-safe serving context and stopped/starting/serving state, and starts or stops one local llama.cpp server at a time. Starting a second model from the model picker stops the previous one first; the panel keeps one model loaded at a time to fit the 14 GiB laptop budget. Servers remain loopback-only; the desktop invokes the local `llm` script without a shell and validates every model key against the discovered catalog.

A serving chip appears in the left rail footer above the profile switcher whenever a local model is serving or loading. Clicking the chip label opens the Llama utility; its **Stop** button stops the active model, matching the existing Stats and Audit War Room pills.

When a `llama/*` model is chosen in the OMP model picker and is not serving, a modal window explains that the model is not serving and offers **Serve model** (or **Switch model** with a note that the other loaded model will be stopped first). Cancel leaves the current model unchanged. The window shows loading progress and clear failure text; choosing Hide while loading lets the server finish in the background without changing the chat. A model that is already serving applies immediately without prompting.

The three local models are registered in the user's OMP `models.yml` under one `llama` provider with per-model loopback base URLs and laptop-safe contexts documented by the local-llm setup:

| Model selector | Endpoint | Advertised / serving context |
| --- | --- | --- |
| `llama/qwen3-4b-kimi` | `http://127.0.0.1:8080/v1` | 32K |
| `llama/qwen2.5-1.5b-heretic` | `http://127.0.0.1:8081/v1` | 32K |
| `llama/deepseek-r1-8b-abliterated` | `http://127.0.0.1:8082/v1` | 16K |

The app applies `LLM_CTX` overrides only when starting these known profiles and only when the launcher environment has not already set `LLM_CTX`.

## Agent-run evidence (Linux, OMP 19.6.1)

All fixture tests use disposable profiles, projects and a fake local `llm` executable; no personal transcripts were read or changed.

- `omp models llama --json` listed all three `llama/*` selectors with the contexts above.
- `node --test desktop/features/llama/llama-manager.test.cjs` — 7 passed, 0 failed. Covers list/status parsing, unavailable setup refusal, invalid keys, one-model-at-a-time enforcement, replace ordering, normalized errors and refresh behavior.
- `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test desktop/features/llama/llama-ui.test.cjs` — 1 passed, 0 failed. Covers the Workspace chooser, Llama panel, stopped/not-serving prompt, Cancel, Serve, switch/replace, footer chip Stop, and panel Serve/Stop controls.
- `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)" xvfb-run -a node --test desktop/features/workspace/workspace-tabs.test.cjs desktop/features/llama/llama-ui.test.cjs desktop/features/models/model-options.test.cjs` — 8 passed, 0 failed.
- `npm test` — 319 tests, 219 passed, 0 failed, 100 skipped (UI tests require the opt-in Electron environment).
- Real local serving smoke test: the manager started `heretic` (`[healthy]`, loopback 8081), a disposable OMP print-mode call with `--model llama/qwen2.5-1.5b-heretic --no-tools --no-session --offline` exited 0 and printed `OK`, then the manager stopped it and the active list was empty. This used the real local-llm model file and verified the OMP provider config end-to-end; no model remains running.
- `npm run package:linux` — exit 0. Latest `dist/omp-desktop-1.0.0-amd64.deb` SHA-256 `0cc99ffb228c4f24fb66b7fc5af112130b8975af3a9ebcd7007a364dd1a04ac0` (includes the later tool-preview visibility change); the packaged app.asar contains `llama-manager.cjs`, `llama-panel.js` and `llama-panel.css`. `npm run test:package-linux` — passed (root-owned Chromium helper, AppArmor userns policy and sandboxed app-menu entry verified). The assistant did not install the package.

## Human verification pending

A same-revision human in-app report has not been supplied. Recipe for the installed package:

1. Confirm the installed app's model picker lists **Qwen3 4B Kimi (local)**, **Qwen2.5 1.5B Heretic (local)** and **DeepSeek R1 8B Abliterated (local)**.
2. Open **Workspace → + → Llama**. Confirm all three appear with the expected endpoint and context; all stopped initially.
3. Choose **Qwen2.5 1.5B Heretic (local)** in **Model & effort**. Confirm the "Local model is not serving" window appears; choose Cancel and verify the previous model remains selected.
4. Choose it again, choose **Serve model**, wait for loading to finish, and confirm the chat switches to `llama/qwen2.5-1.5b-heretic` and the footer chip shows `Llama · heretic :8081` with **Stop**.
5. Choose another `llama/*` model while Heretic is serving. Confirm the window offers **Switch model** and mentions stopping the active model; serve it and verify the chip changes.
6. Use either the footer chip **Stop** or the Llama panel **Stop**; confirm the chip hides and the panel shows Stopped.
7. Send a short reply with a served model and confirm OMP returns text from the local server; record tester, date, OS/arch, package hash and OMP version.
