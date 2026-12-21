# Where desktop changes belong

A **feature is a durable user capability**, not a PR, an upstream command, a platform, or a single roadmap checkbox. Its runtime code, feature-specific UI, notices and `*.test.cjs` files live together under [`desktop/features/`](../desktop/features/). A later improvement to the same capability goes in the same folder. For example, grouped navigation, read-only history, first-send handoff and archiving are separate contributions to **sessions**. Each still names its own roadmap ID and evidence. Adding code to a signed-off folder does not sign off the addition.

## Feature map

| Folder | Owns | Typical contribution |
| --- | --- | --- |
| [installation](../desktop/features/installation/) | Discover and verify the user's existing `omp`; never install it on launch | Executable detection and its failure cases |
| [workspace](../desktop/features/workspace/) | Project/profile selection, window layout and shell composition, binding Git and Files to the active chat | Sidebar sizing, keyboard navigation between panes, cross-panel integration |
| [sessions](../desktop/features/sessions/) | Catalog, navigator, read-only transcript, journal identity, resume, archive and delete | `desktop-session-nav`, `shared-preview`, `session-ownership`, `session-delete` |
| [chat](../desktop/features/chat/) | Writer process, RPC framing, turn admission/settlement and message rendering | `host-rpc-connection`, `host-rpc-text-turn`, `host-rpc-v2` |
| [models](../desktop/features/models/) | Model and reasoning-effort menus and validation of OMP's advertised choices | Search, per-model levels, RPC confirmation |
| [llama](../desktop/features/llama/) | Local llama.cpp model discovery, loopback serving controls, footer serving chip and the model-picker serve/switch prompt | Local `llm` script adapter, one-model-at-a-time serving and Workspace Llama panel |
| [settings](../desktop/features/settings/) | Profile-scoped settings UI and validated OMP configuration changes; dictation provider selection/availability and the experimental opt-in Codex Desktop dictation loopback bridge (`omp-codex-dictation/codex-dictation`) | Distinguish a configured model from usable STT; no credential mirror, credential copying or implicit provider fallback |
| [live-assistant](../desktop/features/live-assistant/) | Floating OMP Live call bar, task-scoped voice writer adapter, separate Dictation draft capture, bounded notes/captions and click-through screen ink | `media-voice` / `media-dictation` candidate, Stop/End controls, native confirmations and honest audio/macOS limits |
| [attachments](../desktop/features/attachments/) | Composer image selection and validated PNG input/output | `desktop-live-png-attachments`, `desktop-input-images` |
| [tools](../desktop/features/tools/) | Tool feed, host-side dialog projection and native approval decisions | `desktop-tool-feed`, per-call approve/deny |
| [autoresearch](../desktop/features/autoresearch/) | OMP experiment controls and read-only iteration history, metrics, logs and retained diffs | `autoresearch-experiment` |
| [git](../desktop/features/git/) | Read-only worktree changes and staged/unstaged diffs | `desktop-git-panel` |
| [files](../desktop/features/files/) | Read-only directory listing and bounded file previews | `desktop-project-files`, `desktop-file-panel` |
| [browser](../desktop/features/browser/) | Per-chat isolated embedded browser tab, chat-link routing, opt-in `browser-use` skill installer, and loopback agent cursor bridge | `desktop-browser-panel` |
| [computer-use](../desktop/features/computer-use/) | Opt-in Linux host plugin `computer_use_linux`, bounded external MCP helper adapter, per-turn observation/control consent, Desktop Settings readiness, composer Stop and Desktop-only Live delegation/activity plus `annotate_screen` | `computer-use-linux` / Issue #76 · Live screen ink |
| [linux-integration](../desktop/features/linux-integration/) | Debian package and Linux launcher behavior | App-menu entry, OS sandbox policy, distribution checks |

There is no runtime directory scan or plugin manifest. The Electron host and the window explicitly import the capabilities they use. A folder is an ownership boundary, **not** a new permission boundary. A feature can span several files and depend explicitly on another feature's narrow API.

## Runtime boundaries

- **Renderer:** [`workspace/renderer/`](../desktop/features/workspace/renderer/) composes the shared window and coordinates selection, drafts, and writer state. Feature presenters own their views. Treat model output, titles, tool text, and repository content as untrusted. Render text nodes and validated media; never grant the renderer Node or general-purpose filesystem/process access.
- **Preload:** [`desktop/preload.cjs`](../desktop/preload.cjs) exposes named operations, not arbitrary IPC. Adding a new privileged action requires a matching bounded request/response in the host; hiding a button is not authorization.
- **Main process:** [`desktop/main.cjs`](../desktop/main.cjs) owns the window, validates the sending frame, controls scope and lifetime, displays native confirmations and calls feature code. Resolve an opaque selection handle again at use time. Never accept a renderer-provided path as proof of permission to mutate history.
- **Live preferences:** Workspace Settings uses a fixed, trusted-main-frame IPC to read non-secret availability and set one allowed Desktop preference at a time. Shortcut, XWayland ink and next-call service share the existing Desktop preference store. Selecting Gemini never starts a session: microphone capture and display sharing retain their separate native confirmations. For launch credentials and billing, see [Google AI Studio key setup](https://ai.google.dev/gemini-api/docs/api-key) and [Gemini API billing](https://ai.google.dev/gemini-api/docs/billing).
- **Dictation:** The composer records into its draft; Live remains on the sidebar orb. The host admits capture against the selected writer and active session, not a renderer-provided model, path, or credential. No renderer audio bridge or general-purpose IPC. Codex's voice preferences and thread realtime APIs are not a standalone STT service. See the [provider and acceptance notes](qa/composer-dictation.md).
- **Installed OMP:** owns the model list, writer, leases, approvals, journal and profile. Opening a saved chat is read-only. Sending its first prompt verifies ownership and identity before writing; a failed lookup must never become a new thread. Archive/delete affect only confirmed saved histories, not source files. Git and Files may follow a preview without a writer.

## Adding a contribution

1. Find the capability above and the relevant [roadmap ID](../README.md#feature-ledger). Extend the existing folder for a refinement. Create a new kebab-case folder and add a row here only for a distinct capability; do not create a directory per contributor, release or PR.
2. Keep runtime code and its focused `*.test.cjs` together. Put truly shared **test-only** fixtures in [`desktop/test/helpers/`](../desktop/test/helpers/), not in the production package. Keep release automation, reproducible manual launchers and roadmap checks in [`scripts/`](../scripts/). Put cross-feature window tests with their integration owner, usually `workspace`.
3. Wire new renderer resources explicitly in the workspace shell. For a privileged operation, add only the required preload method and trusted host handler. Retain OMP as authority, validate stale selections and refuse unsupported versions. If adapting upstream code, keep its pin, license and modifications beside it and in the package.
4. Run the affected feature tests **and their consumers**. For example, `node --test desktop/features/git/git-panel.test.cjs`; for a real Linux window use `OMP_DESKTOP_UI_TEST=1 OMP_DESKTOP_TEST_CLI="$(command -v omp)"` with an isolated display and disposable profile. `npm test` discovers tests across feature folders. If a packaged resource, entrypoint or trusted helper changes, also run `npm run package:linux && npm run test:package-linux` and exercise the packaged path.
5. Follow the [evidence contract](../CONTRIBUTE.md#gate-1-scripted-comparison); keep dated historical results tied to the build tested. Record the feature folder and roadmap ID in the PR so later contributions are discoverable without inventing another implementation.

The upstream reference for the folder convention is the [Linux wrapper's feature catalog](https://github.com/ilysenko/codex-desktop-linux/tree/2af0cb7995a80304814c9cfade6e48540ae9271a/linux-features). This client does not patch Codex, load the wrapper's hooks, or copy its code or assets.
