# Stage 1 Recon: operation and compatibility

- Desktop and War Room share one app-owned SQLite workspace record. First-time creation validates a private scratch database before installing it; a process crash before installation cannot turn scratch into the authority. On first write, existing scope, finding, Recon and Slither data are validated and imported; a workspace path alias uses the same canonical record. Keep the legacy files for recovery/reference, but do not edit them to update the board. After migration only `.omp-audit/scope.json` remains an editable input, as a proposal. No proposal (including a legacy one) conveys approval.
- Open **Scope & Fork** in Desktop or the token-protected local War Room, review the include/exclude lists, and explicitly approve. The receipt pins the approved scope revision and allowed actions. Revision changes require a fresh approval. SQLite and its migration marker live under `${XDG_DATA_HOME:-$HOME/.local/share}/omp-desktop/audit-store`, or a private directory set with `OMP_AUDIT_STORE_DIR`. Use the same override in Desktop and OMP if set. Upgrade the managed security profile to v2 for the tenth native tool.
- `audit_run_static` accepts scope and source revisions from `audit_recon_status`. The legacy `audit_run_slither` uses the same runner. By default, Slither requires a locally present, trusted OCI image addressed by immutable SHA-256, set in `OMP_AUDIT_SLITHER_IMAGE`, and rootless Podman. The app never installs/pulls anything or falls back to an unrestricted host executable. The sandbox mounts only the bounded, sealed in-scope sources and their resolved Solidity dependencies; build configuration stays in revision evidence, outside the compile directory. Dependency files provide compilation context, not assessment coverage. Direct solc uses literal workspace-relative remappings and locally installed packages, never executes project scripts or dynamically evaluates build configuration. Unresolved, ambiguous, linked or over-budget imports fail closed. Scanner coverage is unknown unless the engine can attest what it checked.
- Aderyn is retired and never executed. Import version 0.6.8 JSON through Desktop/War Room; files are historical unless a human explicitly attests the report against the displayed scope, source and manifest. Current, well-formed anchored observations enter triage only; two agreeing engines neither prove a finding nor increase its severity or reopen a refutation.
- Existing snapshots or Aderyn attestations predating the dependency-aware digest must be republished or re-attested. Handoffs retain completed failure/skip receipts to explain coverage gaps; those attempts supply no usable observations.
- An interrupted attempt is separate from committed results. Reuse a request ID to check that attempt without launching again, or start a new request to supersede unfinished work. Recon can publish with documented coverage gaps; its handoff pins matching completed receipt IDs, and source/scope drift invalidates readiness.

- Slither runs with `--fail-none`; detector hits are observations, not process failures. Receipts list files with parsed reports in `checkedFiles` and report `coverage: complete` only when every eligible file produced a valid report. Out-of-scope detector hits remain rejected counts, not partial coverage.

### For older local readers

From this source checkout and with the same store environment as the app, run this
explicit export after migration if another local tool still consumes the old JSON files:

```sh
node -e 'require("./desktop/features/audit/audit-store.cjs").exportLegacyState(process.cwd()).then(console.log, err => { console.error(err.message); process.exitCode=1; })'
```

This refreshes only committed compatibility snapshots. It does not write a scope
proposal, grant approval, or change the SQLite generation.


### Opt-in host Slither (Linux)

Use only for projects and binaries you trust. Launch OMP Desktop, its War Room, or the
standalone OMP CLI with these variables in the parent environment:

```sh
export OMP_AUDIT_SLITHER_HOST=1
export OMP_AUDIT_SLITHER_BIN="$HOME/.local/bin/slither" # optional; this is the default
export OMP_AUDIT_SOLC_BIN="/absolute/path/to/installed/solc" # project-compatible native compiler
```

Exactly `1` selects host execution; disabling/unsetting it restores the confined OCI
default. If a required binary is unavailable, the runner records a skip. It does not
fall back in either direction, install packages, pull images, invoke project build
scripts, or select/download a compiler for a project's pragma. If no compiler path is
set, it checks `/usr/bin/solc` and `/usr/local/bin/solc` only. Choose a compatible,
trusted native compiler; tool managers that auto-install compilers are not recommended.

Both modes require human-confirmed scope, pin revisions, compile the sealed inputs with
a generated inert config and forced direct-solc, and apply the same path/span validation
and commit rules. Host mode uses a limited subprocess environment, output budget, and
process-group timeout, **not** an OS sandbox. Trusted host tools retain the account's
filesystem/network access. Disable it for untrusted projects. Receipts identify
`host-local` or `local-oci-image`, record the Slither version and observed exit status,
and keep coverage unknown when the report cannot attest checked files. A nonzero exit
with usable detector output is partial and is not a clean scan.

Close all running OMP Desktop, War Room and OMP CLI processes before relaunching to
pick up environment changes. The executable and the managed Security extension must
contain this version of the runner; setting variables does not upgrade old packages.


### Foundry/Soldeer projects

The scanner stages only eligible Solidity sources and their resolved dependency
sources. Foundry/Hardhat config and remapping files still affect snapshot freshness,
but aren't copied into the compiler's working directory. Crytic Compile can otherwise
load framework config even when forced to use direct solc, overriding the explicit
compiler and trying to invoke Forge. Use the local native compiler that matches the
project pragma. Project build flags are not inferred; only the supported, validated
relative remappings and package include path are forwarded.

Host mode requires Linux `/usr/bin/prlimit` (util-linux). It collects JSON in a private,
size-capped (8 MiB) temporary file so early Slither errors are not hidden by `--json -`. Failed
or partial receipts may include bounded error headlines (not raw logs, compiler command
lines or source excerpts). A skipped or failed scan does not attest coverage.
