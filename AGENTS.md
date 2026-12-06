# Contributing as an agent

Read [the roadmap and named catalogs](README.md) and [the contribution and evidence contract](CONTRIBUTE.md) first. The Linux workspace uses the installed CLI for chats, shared sessions, model selection and tools; its Git and Files panels are read-only. It is not an OMP installer or a claim of broad parity. A passing fixture is not evidence that a desktop feature works.

Use the [feature map and trust boundaries](docs/architecture.md) before placing code. Extend the owning `desktop/features/<feature>/` folder and its colocated tests; several contributions and roadmap IDs can belong to one feature. `main.cjs` and `preload.cjs` are explicit integration boundaries, not places to accumulate feature implementations.

## Take one issue

1. Pick an existing README ID and check for a claimed issue or open PR. Record the ID, source pin, dependencies, surface (structured view, embedded interactive OMP, or platform host) and applicable OS/permissions. If there is no issue yet, use the [parity template](.github/ISSUE_TEMPLATE/parity-feature.md); don't start a parallel implementation. Do not publish issues or contact upstream on someone else's behalf without authorization.
2. Read that row's pinned source and behavior tests. Use the actual installed version for runtime feature detection; distinguish built-in defaults from this machine's discovered resources. A setting key or a menu item is not the feature it describes. If upstream docs and shipping code disagree, cite both and describe the condition.
3. Work in a disposable profile/project or VM. Don't open real personal transcripts, log in, install/update the user's CLI, change a real keychain or run a destructive fixture against a real home. The supplied `references/` checkouts are read-only, optional, ignored research aids. Never stage their contents or link them as submodules.
4. Make the smallest end-to-end change that delivers the claimed behavior. Preserve unrelated changes. Include its actual integration test, failure/decline path, test instructions and README evidence. If a dependency is absent, say exactly what is blocked; don't ship a mock/demo or call a partial result `Working`.

## Non-negotiable boundaries

- The desktop is a **client of the user's installed `omp`**. No private CLI, copied/symlinked profile, replacement credential store, desktop session database, silent installer or destructive repair. Pass the real workspace cwd, selected profile, environment and overlays. Use OMP APIs for loading, writing, discovery, reload and migrations; preserve unknown settings and user-installed extensions. Opening with the app for the first time is not a migration.
- Preview is read-only. Do not initialize a writable manager to draw a list. Preserve session ID, existing file, branches, attachments and recorded cwd. Respect leases, CLI-created continuation identities and explicit surface handoff. A failed lookup isn't permission to create a new thread. Never substitute a provider for an unavailable saved model without the user's choice.
- Keep credentials, process handles, filesystem access, terminal escape sequences and permission decisions out of untrusted renderer content. General-purpose IPC, simulated Tern flags or a renderer-only emulation of the CLI do not satisfy parity. Never weaken tool approvals to make a fixture pass.
- OpenCode desktop and the Codex Linux wrapper illustrate desktop techniques, not OMP behavior. Before borrowing any code, record repo, commit, file, actual license and modifications; retain required notices. The wrapper's license does not license OpenAI's packaged application, assets or marks.

## Reporting

Run the relevant focused integration tests and the two offline [roadmap checks](CONTRIBUTE.md#check-the-roadmap). Record exact commands, exit codes, fixture and observed results. **An agent may prepare a human test recipe, never sign it as performed by a human.** Leave `Not working` until a real tester supplies dated in-app proof for the same revision and maintainers review both gates. A docs-only change reports its docs checks and explicitly says no desktop behavior was run. Redact paths, prompts, credentials and private repository data in all evidence.
