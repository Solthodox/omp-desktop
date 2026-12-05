# Contributing to OMP Desktop

Start with the [feature ledger](README.md#feature-ledger) and [architecture boundary](README.md#one-installation-one-history). The repository currently contains a roadmap and its checker, **not a desktop application**. There is no app to install or build and no manual desktop result to claim. A clean clone needs only Git and Python 3 for a documentation contribution. You do not need OMP or the optional reference checkouts to run these checks.

## Take an issue

1. Choose one stable README ID. `host-detect` is the first independent issue. Look for an existing open issue/PR for the ID; claim it with a comment before coding. If none exists, file the [parity feature template](.github/ISSUE_TEMPLATE/parity-feature.md). An ID is not an issue number. Propose a new row first if an independently shippable behavior is missing.
2. Record the pinned OMP version/commit and source, fixture, CLI oracle, equivalent **in-app** action and applicable OS, engine, permissions or account. Describe observable success and decline/error, and note dependencies on earlier IDs. Specify structured desktop UI, embedded interactive OMP or platform integration. A feature that only works in an external terminal isn't delivered by this desktop.
3. From your clone, create a branch such as `git switch -c parity/host-detect`. Keep one parity issue per PR, including the smallest end-to-end implementation, tests and README entry. Don't vendor the references or mix in unrelated cleanup. If blocked, report the observed limitation and leave the row `Not working`.

To draft an issue without copying from the table, run `python3 -B scripts/check_parity.py --issue host-detect`. Replace `host-detect` with any exact README ID. It validates the ledger and prints Markdown with the current baseline, scope, source and both acceptance recipes. Review the text, add the disposable fixture and ownership details, then paste it into the issue. The command does not contact GitHub or open an issue.

## Gate 1: scripted comparison

- Use a throwaway OS user, VM or temporary `HOME`, profile, applicable `XDG_*`/`APPDATA`, isolated keychain/backend, temporary cwd and controlled local test provider. Never point fixtures at a developer's normal OMP home, credential agent or real transcripts. Installer, updater and uninstall tests need disposable machines. Use local services and synthetic markers; explicitly document anything requiring real hardware or an authorized test account.
- For the `shared-config` CLI reference, run `python3 -B scripts/check_shared_config.py --omp /absolute/path/to/omp` with a trusted standalone executable (omit `--omp` to resolve `omp` on PATH). The oracle uses disposable projects and profiles, verifies config roots and project/environment/ordered flag overlays, then checks a global write and unchanged controls. Run `python3 -B scripts/test_shared_config.py` for offline isolation/error tests without OMP. Neither command tests desktop behavior, resource discovery, or human acceptance.
- Establish the outcome with the **same OMP version** as the desktop fixture. Exercise a real OMP child and actual desktop integration, or a real packaged artifact/OS control for a host issue. Upstream unit tests, a mock controller, `--help`, or a screenshot alone cannot prove desktop parity. Cover success plus relevant refusal, cancellation, disconnect, unavailable dependency and restart. Run a case per named catalog member for a catalog-scoped issue. Conditional absence isn't proof that the enabled path works.
- Compare actual output, files and state. Parallel control runs may use equivalent disposable fixtures and normalize incidental timestamps or generated IDs. **For shared state, use the same store**, not two copies: seed from CLI, inspect from desktop, make an authorized change, quit, resume from CLI; also find a desktop-created session from CLI. Check exact ID, path, branches and attachments. Keep another profile as a negative control. During passive preview record bytes, names and leases before/after, including an active writer and legacy records. Do not normalize away an identity change, waive a lease, copy a transcript, switch providers or permit extra writes to get green tests.
- Link the test source and a run at the reviewed revision. State exact command, exit code, build, fixture, expected vs actual results. An inconclusive/unsupported case is not a success. State which OS gates remain open.

## Gate 2: a person uses the desktop

A **named human** launches the actual build from the target OS, opens the fixture project/profile and follows the row's human recipe through its real controls. Include a decline/error or unavailable path where relevant. Try cross-client behaviors in a terminal too, but the terminal is not a substitute for using the app. Review the result: e.g. the exact CLI thread contains the new reply once, or the staged hunk remains staged after a selective commit. A browser prototype, UI test bot, generated image, model or replay of an old CLI run cannot sign off.

Record tester attribution, date, OS/architecture, desktop build SHA/package, OMP version, fixture/profile (sanitized), surface, actions, expected and observed results. Attach a redacted transcript, screenshots, recording **or sufficiently detailed written observations** to the PR. Repeat on all claimed applicable OSes. Conditional hardware/provider/Tern behaviors require their own eligible run; describe non-applicability separately. If no human can run a required case, keep `Not working`.

For `desktop-git-panel`, use Python 3.10+ and Git 2.36+. From the clone, run `python3 -B scripts/make_git_fixture.py "/tmp/git panel example"` (choose a **new** path outside any repository; substitute a temporary path on Windows). The report runs `git status --porcelain=v1`, `git diff --cached` and `git diff` per worktree, without refreshing the index or running user hooks or external diff drivers. In `Primary project`, expect `split hunks.txt` in both views: `+index: selected` only in the staged diff, `+working: pending` only in the unstaged diff. Also expect staged `old-name.txt` → `new-name.txt`, unstaged deletion `removed.txt` and untracked `untracked.txt`. Switch to `Linked project` for only staged `linked-only.txt`, then `Plain project` for no repository. Compare previews against the report; rerun `python3 -B scripts/make_git_fixture.py --baseline "/tmp/git panel example"` after browsing and compare again. Inspect only your generated fixture in place. `python3 -B scripts/test_git_fixture.py` tests Git fixture behavior, not a desktop or a human result.

## Review, promotion and regression

Use the [PR template](.github/pull_request_template.md). Keep the scripted and human evidence for the **same revision**. When reviewers can reproduce or inspect both, change only that row to `Working` and give it two labeled Evidence links: `[Script](test-or-run-url)` and `[Human](dated-report-url)` (PR anchors are fine). Keep the links useful to a new contributor. A docs-only PR runs the checks below and states **no app behavior was exercised**. No desktop verification is needed or implied for the documentation itself. On regression, restore `Not working`, link the failing issue/proof and re-run both gates before re-promotion.

Don't post real credentials, callback URLs, full environment dumps, private paths, private repos/sessions or raw security reports. Use synthetic examples and redact before sharing. If reusing code, record upstream repository, full commit, file, applicable license, modifications and notices. Preserve the component's original copyright. Our [MIT license](LICENSE) does not relicense upstream software or branding; the community Codex Linux wrapper does not license the OpenAI application it packages. Pattern study alone is not code reuse.

## Check the roadmap

From the repository root:

```sh
python3 -B -m unittest discover -s scripts -p 'test_*.py'
python3 -B scripts/check_parity.py
```

These are offline checks of this repository, not tests of any desktop behavior. Inside the parity markers, use the seven-column header, plain lowercase kebab-case IDs, inline source links, one specific scripted and human outcome per row, `Not working` or `Working`, and evidence (`—` when none). Use “or” rather than a literal pipe in a cell. Keep each audited page between the docs markers with at least one real ID. Keep member names in individual code spans in their owning catalogs. Do not mechanically add a no-op executable test for every planned row; ship the actual test with the feature.

When a page is added/removed or the OMP baseline changes, compare the coverage index with the live sitemap (network only for this optional audit):

```sh
curl -fsSL https://omp.sh/sitemap.xml | python3 -B scripts/check_parity.py --sitemap -
```

A downloaded XML file may replace `-`. Update the audit date, read each changed doc, and compare the **active pinned source registries** too: cli/slash entries and handlers, tools and gates, setup scenes, discovery, model/provider metadata, rule/theme/adapter catalogs and dispatch. Replace pin links intentionally; document released behavior versus live docs. Add or rescope IDs and revalidate affected proofs rather than carrying `Working` across incompatible revisions. A matching page count alone proves neither coverage nor parity. Automated contributors should also read [AGENTS.md](AGENTS.md).

With a local Oh My Pi checkout at the README pin, run `python3 -B scripts/check_upstream.py /path/to/oh-my-pi` from the roadmap root (an optional second argument selects another README). This offline Git/Python 3.10+ audit reads committed blobs, not working-tree edits or running CLI state. It compares canonical CLI and slash entries, public tool factories, embedded agents, rules, palettes and LSP/DAP recipe names with their owning catalogs; it does not check aliases, dispatch, runtime availability or desktop behavior. Run `python3 -B scripts/test_check_upstream.py` for isolated checker fixtures without an upstream checkout.
