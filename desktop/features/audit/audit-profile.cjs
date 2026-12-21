'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const SECURITY_PROFILE_NAME = 'security';
const EXTENSION_DIR_NAME = 'omp-web3-audit';
const SKILL_DIR_NAME = 'web3-audit';

const EXT_MANAGED_PREFIX = '// omp-desktop-managed: web3-audit';
const EXT_MANAGED_MARKER = '// omp-desktop-managed: web3-audit v6';
const SKILL_MANAGED_PREFIX = '<!-- omp-desktop-managed: web3-audit';
const SKILL_MANAGED_MARKER = '<!-- omp-desktop-managed: web3-audit v6 -->';

const CORE_MODULE_FILES = [
  'audit-schema.cjs',
  'audit-store.cjs',
  'audit-static.cjs',
  'static-adapters/aderyn.cjs',
  'static-adapters/slither.cjs',
  'static-adapters/normalize.cjs',
  'audit-recon.cjs',
  'audit-hunt.cjs',
  'audit-playbooks.js',
  'audit-validation.cjs',
  'solidity-verify.cjs',
  'web3-tools.cjs',
  'bounty-report.cjs',
];

const AUDIT_SKILL_MD = `---
name: web3-audit
description: Structured Web3 smart-contract white-hat audit workflow using native audit_* tools (versioned Pashov x-ray Recon snapshots, revision-bound static batch receipts, deterministic Solidity guard cite-check, serialized findings dedup, fork-only Foundry PoCs, and bounty report drafts).
---

${SKILL_MANAGED_MARKER}

# Web3 White-Hat Audit Workflow (\`web3-audit\`)

You are running in the **\`security\` OMP profile** with native \`audit_*\` tools registered directly in your tool list:

- \`audit_situation_report\` — Always call this FIRST (and at the start of every Vibe worker lane) to read the bounded shared briefing of human scope approval, Recon state, committed static batches vs pending attempts, coverage gaps, active leads, and refuted dead-ends.
- \`audit_recon_status\` — Inspect live Stage 1 Recon readiness (\`blocked | draft | ready | stale\`), canonical scope status, \`scopeRevision\`/\`sourceRevision\`, and the legacy Slither receipt.
- \`audit_recon_get\` — Retrieve structured Recon sections (\`summary\`, \`components\`, \`actors\`, \`trustBoundaries\`, \`entryPoints\`, \`externalCalls\`, \`upgradeability\`, \`invariants\`, \`coverage\`, \`unknowns\`, \`slitherReceipt\`, \`staticBatches\`, \`staticBatch\`, \`observations\`, \`handoff\`, \`refuted\`, \`all\`).
- \`audit_recon_save\` — Persist and validate the versioned Recon snapshot in the coordinator bound to current \`scopeRevision\`/\`sourceRevision\`. Pass \`publish: true\` to transition Recon to \`ready\`.
- \`audit_post_lead\` — Record or corroborate vulnerability leads on the coordinator’s finding board. Citations are verified before unlocking \`source-anchored\`/\`survived\`; scanner imports are idempotent and never reopen refuted leads; severity is strictly provenance-capped (\`hypothesis\` <= Medium, \`source-anchored\`/\`survived\` <= High, only \`poc-proven\` unlocks Critical). Stage 2 lane workers must include \`huntRunId\` and \`laneId\` and cannot mark leads refuted or PoC-proven.
- \`audit_hunt_status\` — Read the coordinator-owned Stage 2 hunt run status (run/state, lane coverage, residual gaps, stale reasons).
- \`audit_hunt_lane_begin\` — Read-only Stage 2 lane worker claims its lane and receives the deterministic packet, checklist, assigned snapshot items, active/refuted leads, and pinned static observations.
- \`audit_hunt_lane_report\` — Read-only Stage 2 lane worker submits its exact coverage/verdict report once; returns residual \`remainingGapCount\` and next action.
- \`audit_cite_check\` — Deterministically verify source lines, enclosing function modifiers, and claimed guards against comment/string-stripped Solidity code (requires matching stored \`file\`/\`line\` when updating a \`findingId\`).
- \`audit_validation_queue\` — Read-only queue of deterministic finding clusters that need independent validation, with mechanical citation/scope checks.
- \`audit_validation_begin\` — Read-only validation packet for one cluster, with fresh citation checks and source anchors.
- \`audit_validation_verdict\` — Record one cluster verdict (\`supported\` | \`refuted\` | \`inconclusive\`) with reason and evidence; \`supported\` requires passing mechanical checks.
- \`audit_run_static\` — Run a revision-bound static batch. Slither is the default. Aderyn is retired and import-only: use a reportArtifactId authorized in Desktop/War Room. Never install or run Aderyn. Slither defaults to confined OCI; only the operator can opt into host-local mode for trusted projects. There is no fallback. No path/URL is accepted. Keep the requestId on retry. A report without trusted revision binding cannot justify current coverage. Cross-tool matches are context only, not independent proof, severity or smoke.
- \`audit_run_slither\` — Compatible Slither-only facade over the same coordinator. A skipped/failed run is not a clean scan.
- \`audit_run_poc\` — Run fork-only \`forge test\` PoCs (broadcast/private-key flags are strictly refused) and auto-promote passing findings to \`poc-proven\`.
- \`audit_export_report\` — Export redacted Immunefi, Code4rena/Sherlock/Cantina, or Generic Markdown drafts.

Stage 2 read-only lane workers may use only \`read\`, \`grep\`, \`glob\`, \`find\`, \`ast_grep\`, and the audit lane tools listed above; the extension blocks other tools for subagent sessions.

## 5-Stage Protocol

1. **Stage 1 — Recon & Invariants (Pashov x-ray + durable handoff):**
   - Call \`audit_situation_report\` and \`audit_recon_status\`. Proceed only with the human-approved current revision. Missing, invalid, explicitly-empty, or unapproved scope blocks analysis and publication. Ask a maintainer to approve via Desktop or the authenticated War Room. Editing scope.json creates a proposal, not an approval.
   - Pass both revisions from status to \`audit_run_static\`; retain the receipt ID and per-engine status. Read \`staticBatches\` / \`staticBatch\` / \`observations\` via \`audit_recon_get\`. Eligible files are not checked files. A null checked list means unknown. Zero observations do not establish coverage. Record explicit gaps, failures and stale receipts, and never promote or reopen leads because engines agree.
   - Enumerate in-scope contracts (keeping excluded imports as dependency context only) and extract components/asset flows, actors/privileges, trust boundaries, entry points, external calls, upgradeability, categorized invariants (\`enforced-guard\`, \`spec-claim\`, \`single-contract\`, \`cross-contract\`, \`economic\`), test presence vs measured coverage, and unknowns.
   - Capture \`scopeRevision\` and \`sourceRevision\` from \`audit_recon_status\` before analyzing, then save and publish with \`audit_recon_save({ ..., publish: true, expectedScopeRevision, expectedSourceRevision })\`. Keep architectural facts in the Recon snapshot; only post concrete vulnerabilities to \`audit_post_lead\`.
2. **Stage 2 — Coordinator Vibe Hunt (8 read-only lanes + gap closure):** A human starts the hunt from Desktop or War Room; the coordinator plans and persists the run (\`audit_hunt_status\`). The Vibe director spawns one worker per primary lane (access-control, accounting-rounding, oracle-price, reentrancy-state, external-integration, upgrade-init, dos-limits, invariants-coverage) plus up to two \`gap-closure\` passes. Each lane worker calls \`audit_hunt_lane_begin\`, uses only read-only/audit tools, checks its assigned snapshot items and checklist, posts leads with \`audit_post_lead\` including \`huntRunId\`/\`laneId\`, and calls \`audit_hunt_lane_report\` exactly once. Never start or cancel a hunt from a model tool.
3. **Stage 3 — Independent Validation & Canonical Clustering:** Call \`audit_validation_queue\`; for every pending cluster call \`audit_validation_begin\`, inspect the cited source, try to disprove the findings, and record one \`audit_validation_verdict\` (\`supported\`, \`refuted\`, or \`inconclusive\`) with reason and exact evidence citation. \`supported\` requires passing mechanical checks; never create new findings in Stage 3.
4. **Stage 4 — Fork-Only Foundry PoC:** For surviving High/Critical leads, write a minimal Foundry test under \`test/\` and verify via \`audit_run_poc\`. Never use \`--broadcast\` or real keys.
5. **Stage 5 — Draft Bounty Report:** Export a redacted draft via \`audit_export_report\` for human review.
`;

function resolveConfigRoot(env = process.env) {
  const home = env.HOME || os.homedir();
  return path.resolve(home, env.PI_CONFIG_DIR || '.omp');
}

function securityProfilePaths(env = process.env) {
  const configRoot = resolveConfigRoot(env);
  const profileDir = path.join(configRoot, 'profiles', SECURITY_PROFILE_NAME);
  const agentDir = path.join(profileDir, 'agent');
  const extensionDir = path.join(agentDir, 'extensions', EXTENSION_DIR_NAME);
  const extensionEntry = path.join(extensionDir, 'index.js');
  const extensionPackageJson = path.join(extensionDir, 'package.json');
  const legacyExtensionEntry = path.join(extensionDir, 'index.mjs');
  const skillDir = path.join(agentDir, 'skills', SKILL_DIR_NAME);
  const skillFile = path.join(skillDir, 'SKILL.md');
  const agentDb = path.join(agentDir, 'agent.db');
  return {
    configRoot,
    profileDir,
    agentDir,
    extensionDir,
    extensionEntry,
    extensionPackageJson,
    legacyExtensionEntry,
    skillDir,
    skillFile,
    agentDb,
  };
}

function isFixtureProfileName(name) {
  return /^(?:pngfixture|v2fixture|tmpfixture|testfixture)-/i.test(name);
}

function isValidProfileName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);
}

async function fileExists(filePath) {
  try {
    const stat = await fs.lstat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function inspectManagedFile(filePath, prefix, currentMarker) {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile()) return { exists: true, managed: false, conflict: true };
    const content = await fs.readFile(filePath, 'utf8');
    const managed = content.includes(prefix);
    return { exists: true, managed, current: Boolean(currentMarker && content.includes(currentMarker)), conflict: !managed };
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, managed: false, conflict: false };
    return { exists: false, managed: false, conflict: false, error: err.message };
  }
}

async function getSecurityProfileStatus({ env = process.env } = {}) {
  const paths = securityProfilePaths(env);
  const [extState, legacyExtState, skillState, hasAgentDb] = await Promise.all([
    inspectManagedFile(paths.extensionEntry, EXT_MANAGED_PREFIX, EXT_MANAGED_MARKER),
    inspectManagedFile(paths.legacyExtensionEntry, EXT_MANAGED_PREFIX),
    inspectManagedFile(paths.skillFile, SKILL_MANAGED_PREFIX, SKILL_MANAGED_MARKER),
    fileExists(paths.agentDb),
  ]);

  const conflict = extState.conflict || legacyExtState.conflict || skillState.conflict;
  const installed = Boolean(extState.current && skillState.current && !conflict);
  let status = 'needs-setup';
  let message = legacyExtState.managed && !extState.managed
    ? 'Plugin update required for OMP auto-discovery'
    : ((extState.managed || skillState.managed) && !installed ? 'Update the managed security profile for Stage 1 static analysis.' : 'Not set up yet');
  if (conflict) {
    status = 'conflict';
    message = 'Custom unmanaged web3-audit files already exist in the security profile.';
  } else if (installed) {
    status = 'ready';
    message = hasAgentDb
      ? 'Web3 audit plugin installed'
      : 'Plugin installed (sign in via Settings -> Providers)';
  }

  return {
    name: SECURITY_PROFILE_NAME,
    status,
    installed,
    conflict,
    hasAgentDb,
    extensionDir: paths.extensionDir,
    skillDir: paths.skillDir,
    message,
  };
}

async function listOmpProfiles({ env = process.env } = {}) {
  const configRoot = resolveConfigRoot(env);
  const profilesDir = path.join(configRoot, 'profiles');
  const discovered = [];

  try {
    const entries = await fs.readdir(profilesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const name = entry.name;
      if (!isValidProfileName(name) || isFixtureProfileName(name)) continue;
      if (name === SECURITY_PROFILE_NAME) continue;
      const hasAgentDb = await fileExists(path.join(profilesDir, name, 'agent', 'agent.db'));
      discovered.push({ name, hasAgentDb });
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // Ignore unreadable directory and still return default + security status
    }
  }

  discovered.sort((a, b) => a.name.localeCompare(b.name));
  const security = await getSecurityProfileStatus({ env });
  return {
    profiles: discovered,
    security,
  };
}

function sourceAuditDir() {
  // Electron's ASAR-aware fs reads both packed and unpacked managed assets.
  // Never assume each module was physically unpacked by the Linux packager.
  return __dirname;
}

async function setupSecurityProfile({ env = process.env } = {}) {
  const current = await getSecurityProfileStatus({ env });
  if (current.conflict) {
    return {
      ok: false,
      status: 'conflict',
      message: current.message,
      security: current,
    };
  }

  const paths = securityProfilePaths(env);
  const srcDir = sourceAuditDir();

  await fs.mkdir(paths.extensionDir, { recursive: true });
  await fs.mkdir(paths.skillDir, { recursive: true });

  // Copy core CJS modules + extension entrypoint into the security profile's own extensions dir
  for (const file of CORE_MODULE_FILES) {
    const content = await fs.readFile(path.join(srcDir, file), 'utf8');
    const target = path.join(paths.extensionDir, file);
    const parentDir = path.dirname(target);
    await fs.mkdir(parentDir, { recursive: true });
    if ((await fs.realpath(parentDir)) !== path.join(await fs.realpath(paths.extensionDir), path.dirname(file) === '.' ? '' : path.dirname(file))) {
      throw new Error('Refused symlinked managed extension subdirectory.');
    }
    try {
      if (!(await fs.lstat(target)).isFile()) throw new Error('Refused non-regular managed extension asset.');
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    await fs.writeFile(target, content, 'utf8');
  }
  const extSource = await fs.readFile(path.join(srcDir, 'audit-extension.mjs'), 'utf8');
  const markedExt = extSource.includes(EXT_MANAGED_PREFIX)
    ? extSource
    : `${EXT_MANAGED_MARKER}\n${extSource}`;
  await fs.writeFile(paths.extensionEntry, markedExt, 'utf8');
  // OMP auto-discovery globs *.{ts,js}, */index.{ts,js}, and */package.json (not *.mjs).
  // Writing package.json with type="module" + omp.extensions ensures both Node ESM and OMP discovery succeed.
  await fs.writeFile(
    paths.extensionPackageJson,
    `${JSON.stringify({
      name: EXTENSION_DIR_NAME,
      private: true,
      type: 'module',
      omp: { extensions: ['./index.js'] },
    }, null, 2)}\n`,
    'utf8',
  );
  // Clean up legacy managed index.mjs from earlier versions
  const legacyState = await inspectManagedFile(paths.legacyExtensionEntry, EXT_MANAGED_PREFIX);
  if (legacyState.managed) {
    await fs.rm(paths.legacyExtensionEntry, { force: true });
  }

  // Write managed web3-audit SKILL.md
  await fs.writeFile(paths.skillFile, AUDIT_SKILL_MD, 'utf8');

  const updated = await getSecurityProfileStatus({ env });
  return {
    ok: true,
    status: updated.status,
    message: updated.message,
    security: updated,
  };
}

async function removeSecurityPlugin({ env = process.env } = {}) {
  const current = await getSecurityProfileStatus({ env });
  if (current.conflict) {
    return {
      ok: false,
      status: 'conflict',
      message: 'Refused to remove unmanaged files in the security profile.',
      security: current,
    };
  }
  const paths = securityProfilePaths(env);
  await fs.rm(paths.extensionDir, { recursive: true, force: true });
  await fs.rm(paths.skillDir, { recursive: true, force: true });
  const updated = await getSecurityProfileStatus({ env });
  return {
    ok: true,
    status: updated.status,
    message: 'Removed managed Web3 audit plugin from the security profile.',
    security: updated,
  };
}

async function detectSolidityWorkspace(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return { isWeb3: false, markers: [] };
  const markers = [];
  const checks = ['foundry.toml', 'hardhat.config.js', 'hardhat.config.ts', 'remappings.txt', '.omp-audit'];
  for (const name of checks) {
    try {
      await fs.lstat(path.join(cwd, name));
      markers.push(name);
    } catch {
      // absent
    }
  }
  return { isWeb3: markers.length > 0, markers };
}

module.exports = {
  SECURITY_PROFILE_NAME,
  EXTENSION_DIR_NAME,
  SKILL_DIR_NAME,
  EXT_MANAGED_MARKER,
  SKILL_MANAGED_MARKER,
  resolveConfigRoot,
  securityProfilePaths,
  getSecurityProfileStatus,
  listOmpProfiles,
  setupSecurityProfile,
  removeSecurityPlugin,
  detectSolidityWorkspace,
};
