'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const SECURITY_PROFILE_NAME = 'security';
const EXTENSION_DIR_NAME = 'omp-web3-audit';
const SKILL_DIR_NAME = 'web3-audit';

const EXT_MANAGED_PREFIX = '// omp-desktop-managed: web3-audit';
const EXT_MANAGED_MARKER = '// omp-desktop-managed: web3-audit v1';
const SKILL_MANAGED_PREFIX = '<!-- omp-desktop-managed: web3-audit';
const SKILL_MANAGED_MARKER = '<!-- omp-desktop-managed: web3-audit v1 -->';

const CORE_MODULE_FILES = [
  'audit-schema.cjs',
  'solidity-verify.cjs',
  'web3-tools.cjs',
  'bounty-report.cjs',
];

const AUDIT_SKILL_MD = `---
name: web3-audit
description: Structured Web3 smart-contract white-hat audit workflow using native audit_* tools (Slither, deterministic Solidity guard cite-check, shared PackBoard findings dedup, fork-only Foundry PoCs, and bounty report drafts).
---

${SKILL_MANAGED_MARKER}

# Web3 White-Hat Audit Workflow (\`web3-audit\`)

You are running in the **\`security\` OMP profile** with native \`audit_*\` tools registered directly in your tool list:

- \`audit_situation_report\` — Always call this FIRST (and at the start of every Vibe worker lane) to read the bounded shared briefing of scope, existing leads, and refuted dead-ends.
- \`audit_post_lead\` — Record or corroborate leads in \`.omp-audit/findings.json\`. Duplicate leads at the same \`file::vulnClass::line/15\` automatically increment \`smoke\` instead of duplicating rows. Severity is strictly provenance-capped (\`hypothesis\` <= Medium, \`source-anchored\`/\`survived\` <= High, only \`poc-proven\` unlocks Critical).
- \`audit_cite_check\` — Deterministically verify source lines, enclosing function modifiers, and claimed guards against comment/string-stripped Solidity code.
- \`audit_run_slither\` — Run Slither static analysis scoped to \`.omp-audit/scope.json\` and ingest leads.
- \`audit_run_poc\` — Run fork-only \`forge test\` PoCs (broadcast/private-key flags are strictly refused) and auto-promote passing findings to \`poc-proven\`.
- \`audit_export_report\` — Export redacted Immunefi, Code4rena/Sherlock/Cantina, or Generic Markdown drafts.

## 5-Stage Protocol

1. **Recon & Invariants:** Map in-scope contracts, actors, trust assumptions, external calls, and value-conservation invariants.
2. **Multi-Lane Hunt (great with Vibe Mode):** Split into focused lanes (Access Control, Accounting & Rounding, Oracle & Flash-Loan, Reentrancy & State Machine). Every worker starts with \`audit_situation_report\` and posts leads via \`audit_post_lead\`.
3. **Adversarial Refutation & Cite-Check:** Try to disprove every lead. Verify every cited guard with \`audit_cite_check\` so you never accept a comment-only guard or miss an actual modifier. Mark disproven leads \`provenance: "refuted"\` with \`refutationReason\`.
4. **Fork-Only Foundry PoC:** For surviving High/Critical leads, write a minimal Foundry test under \`test/\` and verify it via \`audit_run_poc\`. Never use \`--broadcast\` or real keys.
5. **Draft Bounty Report:** Export a redacted draft via \`audit_export_report\` for human review.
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

async function inspectManagedFile(filePath, prefix) {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile()) return { exists: true, managed: false, conflict: true };
    const content = await fs.readFile(filePath, 'utf8');
    const managed = content.includes(prefix);
    return { exists: true, managed, conflict: !managed };
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, managed: false, conflict: false };
    return { exists: false, managed: false, conflict: false, error: err.message };
  }
}

async function getSecurityProfileStatus({ env = process.env } = {}) {
  const paths = securityProfilePaths(env);
  const [extState, legacyExtState, skillState, hasAgentDb] = await Promise.all([
    inspectManagedFile(paths.extensionEntry, EXT_MANAGED_PREFIX),
    inspectManagedFile(paths.legacyExtensionEntry, EXT_MANAGED_PREFIX),
    inspectManagedFile(paths.skillFile, SKILL_MANAGED_PREFIX),
    fileExists(paths.agentDb),
  ]);

  const conflict = extState.conflict || legacyExtState.conflict || skillState.conflict;
  const installed = extState.managed && skillState.managed && !conflict;
  let status = 'needs-setup';
  let message = legacyExtState.managed && !extState.managed
    ? 'Plugin update required for OMP auto-discovery'
    : 'Not set up yet';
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
  // When packaged in ASAR, electron-builder unpacks files into app.asar.unpacked
  return __dirname.includes('app.asar')
    ? __dirname.replace('app.asar', 'app.asar.unpacked')
    : __dirname;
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
    await fs.writeFile(path.join(paths.extensionDir, file), content, 'utf8');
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
