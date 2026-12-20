// omp-desktop-managed: web3-audit v1
/**
 * Clean-room OMP extension registering native Web3 white-hat audit tools
 * strictly inside the `security` OMP profile.
 */
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  readScope,
  readFindings,
  postLead,
  buildSituationReport,
} = require('./audit-schema.cjs');
const { citeCheckFinding } = require('./solidity-verify.cjs');
const { runSlither, runForgePoc } = require('./web3-tools.cjs');
const { exportBountyReport } = require('./bounty-report.cjs');

function resolveCwd(paramCwd) {
  if (typeof paramCwd === 'string' && paramCwd.trim() && path.isAbsolute(paramCwd.trim())) {
    return paramCwd.trim();
  }
  return process.cwd();
}

export default function registerWeb3Audit(pi) {
  pi.registerTool({
    name: 'audit_post_lead',
    label: 'Audit Post Lead',
    description:
      'Record or update a Web3 security finding/lead in .omp-audit/findings.json. ' +
      'Automatically deduplicates by file::vulnClass::line/15 (incrementing corroboration smoke) ' +
      'and enforces provenance-based severity capping (hypothesis<=medium, source-anchored/survived<=high, only poc-proven unlocks critical).',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional existing finding ID (e.g. F-a1b2c3d4) to update directly.' },
        title: { type: 'string', description: 'Concise vulnerability title.' },
        file: { type: 'string', description: 'Workspace-relative path to the Solidity file (e.g. src/Vault.sol).' },
        line: { type: 'integer', description: '1-based line number in the target file.' },
        vulnClass: { type: 'string', description: 'Vulnerability class (e.g. reentrancy, access-control, rounding, oracle-manipulation).' },
        severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
        provenance: {
          type: 'string',
          enum: ['hypothesis', 'source-anchored', 'survived', 'poc-compiled', 'poc-proven', 'refuted'],
        },
        summary: { type: 'string', description: 'Root cause and affected code path.' },
        impact: { type: 'string', description: 'Concrete economic or protocol impact.' },
        recommendation: { type: 'string', description: 'Recommended fix.' },
        lane: { type: 'string', description: 'Audit lane or worker name (e.g. access-control, accounting, refuter).' },
        note: { type: 'string', description: 'Corroboration or investigation note.' },
        refutationReason: { type: 'string', description: 'Required when provenance="refuted": why the finding is invalid.' },
        cwd: { type: 'string', description: 'Optional absolute project directory (defaults to current working directory).' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const cwd = resolveCwd(params?.cwd);
      let enclosing = null;
      if (params?.file && params?.line) {
        try {
          const check = await citeCheckFinding(cwd, { file: params.file, line: params.line });
          enclosing = check.enclosing;
        } catch {
          // Best-effort symbol enrichment
        }
      }
      const res = await postLead(cwd, { ...params, enclosing });
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        details: res,
      };
    },
  });

  pi.registerTool({
    name: 'audit_situation_report',
    label: 'Audit Situation Report',
    description:
      'Read the bounded (<=4000 char) shared audit briefing from .omp-audit/scope.json and .omp-audit/findings.json. ' +
      'Call this before hunting or launching Vibe workers to avoid duplicating leads or re-investigating refuted dead-ends.',
    parameters: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Optional absolute project directory (defaults to current working directory).' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const cwd = resolveCwd(params?.cwd);
      const [{ scope }, { findings }] = await Promise.all([readScope(cwd), readFindings(cwd)]);
      const report = buildSituationReport({ scope, findings });
      return {
        content: [{ type: 'text', text: report }],
        details: { totalFindings: findings.length },
      };
    },
  });

  pi.registerTool({
    name: 'audit_cite_check',
    label: 'Audit Cite-Check',
    description:
      'Deterministically verify a Solidity source citation or guard against real executable code (stripping comments and strings). ' +
      'Extracts the enclosing contract/function signature and modifiers, and detects hallucinated guards that only exist in comments.',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Workspace-relative Solidity file path.' },
        line: { type: 'integer', description: '1-based line number to inspect.' },
        claimedGuard: { type: 'string', description: 'Optional modifier/require/guard substring claimed to protect or exist near this line.' },
        findingId: { type: 'string', description: 'Optional finding ID in .omp-audit/findings.json to attach the cite-check result to.' },
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      required: ['file', 'line'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const cwd = resolveCwd(params?.cwd);
      const result = await citeCheckFinding(cwd, {
        file: params.file,
        line: params.line,
        claimedGuard: params.claimedGuard || '',
      });
      if (params?.findingId) {
        const { findings } = await readFindings(cwd);
        const existing = findings.find(f => f.id === params.findingId);
        if (existing) {
          await postLead(cwd, {
            id: existing.id,
            title: existing.title,
            file: existing.file,
            line: existing.line,
            vulnClass: existing.vulnClass,
            enclosing: result.enclosing,
            citeCheck: result,
            provenance: result.verified && existing.provenance === 'hypothesis' ? 'source-anchored' : existing.provenance,
            incrementSmoke: false,
          });
        }
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: 'audit_run_slither',
    label: 'Audit Run Slither',
    description:
      'Run local Slither static analysis scoped to .omp-audit/scope.json contracts and import deduplicated source-anchored leads into .omp-audit/findings.json.',
    parameters: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const cwd = resolveCwd(params?.cwd);
      const { scope } = await readScope(cwd);
      const result = await runSlither(cwd, scope);
      if (!result.ok) {
        throw new Error(result.error || 'Slither run failed.');
      }
      let created = 0;
      let updated = 0;
      for (const lead of result.leads) {
        const res = await postLead(cwd, lead);
        if (res.action === 'created') created++;
        else updated++;
      }
      const summary = {
        ok: true,
        totalDetectors: result.totalDetectors,
        inScopeLeads: result.leads.length,
        created,
        updated,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
        details: summary,
      };
    },
  });

  pi.registerTool({
    name: 'audit_run_poc',
    label: 'Audit Run PoC (Fork-Only)',
    description:
      'Run a local or fork-only Foundry `forge test` PoC. Strictly refuses --broadcast, private keys, or live RPC writes. ' +
      'When linked to a findingId and the test passes, automatically promotes the finding to poc-proven.',
    parameters: {
      type: 'object',
      properties: {
        findingId: { type: 'string', description: 'Optional finding ID to bind and promote to poc-proven on pass.' },
        testPath: { type: 'string', description: 'Workspace-relative Foundry test path (e.g. test/PoC.t.sol).' },
        testName: { type: 'string', description: 'Foundry test function name (e.g. test_exploitDrain).' },
        forkUrl: { type: 'string', description: 'Optional read-only fork RPC URL (defaults to scope.forkUrl).' },
        forkBlock: { type: 'integer', description: 'Optional fork block number (defaults to scope.forkBlock).' },
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const cwd = resolveCwd(params?.cwd);
      const { scope } = await readScope(cwd);
      const result = await runForgePoc(cwd, {
        testPath: params?.testPath,
        testName: params?.testName,
        forkUrl: params?.forkUrl || scope.forkUrl || '',
        forkBlock: params?.forkBlock ?? scope.forkBlock ?? null,
      });

      if (params?.findingId) {
        const { findings } = await readFindings(cwd);
        const existing = findings.find(f => f.id === params.findingId);
        if (existing) {
          await postLead(cwd, {
            id: existing.id,
            title: existing.title,
            file: existing.file,
            line: existing.line,
            vulnClass: existing.vulnClass,
            provenance: result.passed ? 'poc-proven' : (result.ok ? 'poc-compiled' : existing.provenance),
            poc: {
              testPath: params.testPath || existing.poc?.testPath || '',
              testName: params.testName || existing.poc?.testName || '',
              command: result.command,
              passed: result.passed,
              output: result.output,
              ranAt: result.ranAt,
            },
            incrementSmoke: false,
          });
        }
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: 'audit_export_report',
    label: 'Audit Export Bounty Report',
    description:
      'Export a redacted local Markdown bounty report draft to .omp-audit/reports/ in Immunefi, Code4rena/Sherlock/Cantina, or Generic format.',
    parameters: {
      type: 'object',
      properties: {
        findingId: { type: 'string', description: 'Finding ID in .omp-audit/findings.json.' },
        format: { type: 'string', enum: ['immunefi', 'code4rena', 'sherlock', 'cantina', 'generic'] },
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      required: ['findingId'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const cwd = resolveCwd(params?.cwd);
      const [{ scope }, { findings }] = await Promise.all([readScope(cwd), readFindings(cwd)]);
      const finding = findings.find(f => f.id === params.findingId);
      if (!finding) {
        throw new Error(`Finding "${params.findingId}" not found in .omp-audit/findings.json.`);
      }
      const exported = await exportBountyReport(cwd, finding, scope, params.format || scope.platform || 'immunefi');
      return {
        content: [{ type: 'text', text: `Exported redacted draft report to ${exported.relPath}\n\n${exported.markdown}` }],
        details: { relPath: exported.relPath, format: exported.format },
      };
    },
  });
}
