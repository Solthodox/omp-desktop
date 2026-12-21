// omp-desktop-managed: web3-audit v6
/**
 * Clean-room OMP extension registering native Web3 white-hat audit tools
 * strictly inside the `security` OMP profile.
 */
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  readAuditView,
  readScope,
  readFindings,
  postLead,
  buildSituationReport,
  normalizeRelPath,
} = require('./audit-schema.cjs');
const {
  readSlitherReceipt,
  saveReconSnapshot,
  getReconStatus,
  getReconSection,
  computeSourceRevision,
} = require('./audit-recon.cjs');
const {
  getHuntStatus,
  beginHuntLane,
  reportHuntLane,
} = require('./audit-hunt.cjs');
const { citeCheckFinding } = require('./solidity-verify.cjs');
const {
  getValidationQueue,
  getValidationPacket,
  recordValidationVerdict,
} = require('./audit-validation.cjs');
const { runStatic, runSlitherCompat, getStaticView } = require('./audit-static.cjs');
const { runForgePoc } = require('./web3-tools.cjs');
const { exportBountyReport } = require('./bounty-report.cjs');

const READ_ONLY_LANE_TOOLS = ['read', 'grep', 'glob', 'find', 'ast_grep'];
const LANE_AUDIT_TOOLS = [
  'audit_situation_report',
  'audit_recon_status',
  'audit_recon_get',
  'audit_post_lead',
  'audit_cite_check',
  'audit_hunt_status',
  'audit_hunt_lane_begin',
  'audit_hunt_lane_report',
];

function resolveCwd(paramCwd) {
  if (typeof paramCwd === 'string' && paramCwd.trim() && path.isAbsolute(paramCwd.trim())) {
    return paramCwd.trim();
  }
  return process.cwd();
}

export default function registerWeb3Audit(pi) {
  const laneAllowedTools = new Set([...READ_ONLY_LANE_TOOLS, ...LANE_AUDIT_TOOLS]);
  if (typeof pi.on === 'function') {
    pi.on('session_start', async (_event, ctx) => {
      if (ctx?.agent?.kind !== 'sub') return;
      const all = typeof pi.getAllTools === 'function' ? pi.getAllTools() : [];
      if (!Array.isArray(all) || typeof pi.setActiveTools !== 'function') return;
      const names = all
        .map(tool => (typeof tool === 'string' ? tool : tool?.name))
        .filter(name => typeof name === 'string' && laneAllowedTools.has(name));
      await pi.setActiveTools(names);
    });
    pi.on('tool_call', async (event, ctx) => {
      if (ctx?.agent?.kind !== 'sub') return;
      const name = typeof event?.toolName === 'string'
        ? event.toolName
        : (typeof event?.tool === 'string' ? event.tool : event?.tool?.name);
      if (!laneAllowedTools.has(name)) {
        return { block: true, reason: 'Web3 audit subagents are read-only; use read/audit lane tools only.' };
      }
    });
  }
  pi.registerTool({
    name: 'audit_post_lead',
    label: 'Audit Post Lead',
    description:
      'Record or update a lead in the coordinator’s finding board. ' +
      'Automatically deduplicates by file::vulnClass::line/15 (incrementing corroboration smoke) ' +
      'and enforces provenance-based severity capping (hypothesis<=medium, source-anchored/survived<=high, only poc-proven unlocks critical).',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional existing finding ID (e.g. F-a1b2c3d4) to update directly.' },
        expectedRowVersion: { type: 'integer', minimum: 0, description: 'Reject an update if the finding has changed since it was read.' },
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
        reopenReason: { type: 'string', description: 'Required justification when reopening a previously refuted finding.' },
        reopenEvidence: { type: 'string', description: 'Required source/commit/test reference linked to new evidence when reopening a refuted finding.' },
        huntRunId: { type: 'string', description: 'Stage 2 hunt run ID when posting from a read-only hunt lane.' },
        laneId: { type: 'string', description: 'Stage 2 hunt lane ID when posting from a read-only hunt lane.' },
        cwd: { type: 'string', description: 'Optional absolute project directory (defaults to current working directory).' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = resolveCwd(params?.cwd);
      let enclosing = null;
      let citeCheck = null;
      let effectiveProvenance = params?.provenance;
      let extraNote = params?.note || '';
      let huntContextFields = {};
      const huntRequested = Object.prototype.hasOwnProperty.call(params || {}, 'huntRunId') ||
        Object.prototype.hasOwnProperty.call(params || {}, 'laneId');
      if (huntRequested) {
        const workerId = ctx?.agent?.kind === 'sub' && typeof ctx.agent.id === 'string' ? ctx.agent.id.trim() : '';
        if (!workerId) throw new Error('Only a read-only Stage 2 lane worker can post hunt leads.');
        const huntRunId = typeof params.huntRunId === 'string' ? params.huntRunId.trim() : '';
        const laneId = typeof params.laneId === 'string' ? params.laneId.trim() : '';
        if (!huntRunId || !laneId) throw new Error('huntRunId and laneId are required together.');
        const huntFile = typeof params.file === 'string' ? params.file.trim() : '';
        if (!huntFile || !(Number(params.line) > 0)) throw new Error('Stage 2 hunt leads require an exact file and positive line.');
        if (typeof params.vulnClass !== 'string' || !params.vulnClass.trim()) throw new Error('Stage 2 hunt leads require a vulnClass.');
        if (typeof params.title !== 'string' || !params.title.trim() ||
            typeof params.summary !== 'string' || !params.summary.trim() ||
            typeof params.impact !== 'string' || !params.impact.trim()) {
          throw new Error('Stage 2 hunt leads require title, summary, and impact.');
        }
        const claimedProvenance = typeof params.provenance === 'string' ? params.provenance.trim().toLowerCase() : '';
        if (['refuted', 'poc-compiled', 'poc-proven'].includes(claimedProvenance)) {
          throw new Error('Stage 2 lanes submit hypotheses or cited leads; leave refutation and PoC proof to later stages.');
        }
        const scopeRes = await readScope(cwd);
        const sourceInfo = await computeSourceRevision(cwd, scopeRes);
        huntContextFields = {
          huntRunId,
          laneId,
          huntWorkerId: workerId,
          huntSourceRevision: sourceInfo.sourceRevision,
          huntScopeRevision: scopeRes.scopeRevision,
        };
      }

      const wantsAnchored = !effectiveProvenance
        ? Boolean(params?.file && Number(params?.line) > 0)
        : (effectiveProvenance === 'source-anchored' || effectiveProvenance === 'survived');

      if (params?.file && Number(params?.line) > 0) {
        try {
          const check = await citeCheckFinding(cwd, { file: params.file, line: params.line });
          citeCheck = check;
          enclosing = check.enclosing || null;
          if (!check.verified && wantsAnchored) {
            effectiveProvenance = 'hypothesis';
            const reason = check.reason || 'Source citation failed verification';
            extraNote = extraNote ? `${extraNote} (provenance capped to hypothesis: ${reason})` : `Provenance capped to hypothesis: ${reason}`;
          }
        } catch (err) {
          if (wantsAnchored) {
            effectiveProvenance = 'hypothesis';
            extraNote = extraNote
              ? `${extraNote} (provenance capped to hypothesis: ${err.message})`
              : `Provenance capped to hypothesis: ${err.message}`;
          }
        }
      } else if (wantsAnchored && effectiveProvenance !== 'refuted') {
        effectiveProvenance = 'hypothesis';
      }

      const res = await postLead(cwd, {
        // Only public lead fields cross this boundary, even for unvalidated local clients.
        ...Object.fromEntries(['id','expectedRowVersion','title','file','line','vulnClass','severity','summary','impact',
          'recommendation','lane','refutationReason','reopenReason','reopenEvidence'].filter(k => Object.hasOwn(params, k)).map(k => [k, params[k]])),
        provenance: effectiveProvenance,
        note: extraNote || undefined,
        enclosing,
        citeCheck,
        ...huntContextFields,
        ...(huntContextFields.laneId ? { lane: params.lane || huntContextFields.laneId } : {}),
      });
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
      'Read the bounded (<=4000 char) briefing from a single committed generation: human scope approval, Recon, static receipts, coverage limits and findings. ' +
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
      return readAuditView(cwd, async () => {
        const [scopeRes, findingsRes, reconStatus, staticAnalysis, slitherRes, huntStatus] = await Promise.all([
          readScope(cwd), readFindings(cwd), getReconStatus(cwd), getStaticView(cwd), readSlitherReceipt(cwd),
          getHuntStatus(cwd),
        ]);
        const report = buildSituationReport({
          scope: scopeRes.scope, scopeStatus: scopeRes.status, scopeApproval: scopeRes.approval,
          scopeError: scopeRes.error, findings: findingsRes.findings, reconStatus,
          staticAnalysis: { batches: reconStatus.staticBatches || [], attempt: staticAnalysis.attempt },
          slitherReceipt: findingsRes.slitherReceipt || null, slitherAttempt: slitherRes.receipt || null,
          huntStatus,
        });
        return { content: [{ type: 'text', text: report }], details: {
          totalFindings: findingsRes.findings.length, scopeStatus: scopeRes.status, reconState: reconStatus.state,
          snapshotId: reconStatus.snapshot?.snapshotId || null, huntState: huntStatus.state,
        }};
      });
    },
  });

  pi.registerTool({
    name: 'audit_hunt_status',
    label: 'Audit Hunt Status',
    description:
      'Read the coordinator-owned Stage 2 Vibe Hunt run status: lanes, coverage counts, residual gaps, and stale reasons. Read-only.',
    parameters: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const cwd = resolveCwd(params?.cwd);
      const result = await getHuntStatus(cwd);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], details: result };
    },
  });

  pi.registerTool({
    name: 'audit_hunt_lane_begin',
    label: 'Audit Hunt Lane Begin',
    description:
      'Claim a Stage 2 read-only hunt lane and return its assigned packet, checklist, leads, and static observations.',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Hunt run ID (H-xxxxxxxx).' },
        laneId: { type: 'string', description: 'Primary lane ID or gap-closure.' },
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      required: ['runId', 'laneId'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const workerId = ctx?.agent?.kind === 'sub' && typeof ctx.agent.id === 'string' ? ctx.agent.id.trim() : '';
      if (!workerId) throw new Error('Only a read-only Stage 2 lane worker can begin a hunt lane.');
      const cwd = resolveCwd(params?.cwd);
      const result = await beginHuntLane(cwd, { runId: params?.runId, laneId: params?.laneId, workerId });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], details: result };
    },
  });

  pi.registerTool({
    name: 'audit_hunt_lane_report',
    label: 'Audit Hunt Lane Report',
    description:
      'Submit the final coverage report for a Stage 2 hunt lane exactly once. Reports residual gaps and returns remainingGapCount.',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Hunt run ID (H-xxxxxxxx).' },
        laneId: { type: 'string', description: 'Primary lane ID or gap-closure.' },
        status: { type: 'string', enum: ['completed', 'failed'] },
        componentsReviewed: { type: 'array', items: { type: 'string' } },
        entryPointsReviewed: { type: 'array', items: { type: 'string' } },
        filesReviewed: { type: 'array', items: { type: 'string' } },
        invariantIdsChecked: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              verdict: { type: 'string', enum: ['holds', 'violated', 'unknown'] },
              findingIds: { type: 'array', items: { type: 'string' } },
            },
            required: ['id', 'verdict'],
            additionalProperties: false,
          },
        },
        unknownIdsResolved: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              verdict: { type: 'string', enum: ['resolved', 'unresolved', 'not-applicable'] },
              note: { type: 'string' },
            },
            required: ['id', 'verdict'],
            additionalProperties: false,
          },
        },
        staticObservationIdsTriaged: { type: 'array', items: { type: 'string' } },
        postedFindingIds: { type: 'array', items: { type: 'string' } },
        coverageGaps: {
          type: 'array',
          items: {
            type: 'object',
            properties: { area: { type: 'string' }, detail: { type: 'string' } },
            required: ['area', 'detail'],
            additionalProperties: false,
          },
        },
        notes: { type: 'string' },
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      required: ['runId', 'laneId', 'status'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const workerId = ctx?.agent?.kind === 'sub' && typeof ctx.agent.id === 'string' ? ctx.agent.id.trim() : '';
      if (!workerId) throw new Error('Only a read-only Stage 2 lane worker can report a hunt lane.');
      const cwd = resolveCwd(params?.cwd);
      const scopeRes = await readScope(cwd);
      const sourceInfo = await computeSourceRevision(cwd, scopeRes);
      const report = {
        status: params?.status,
        componentsReviewed: params?.componentsReviewed ?? [],
        entryPointsReviewed: params?.entryPointsReviewed ?? [],
        filesReviewed: params?.filesReviewed ?? [],
        invariantIdsChecked: params?.invariantIdsChecked ?? [],
        unknownIdsResolved: params?.unknownIdsResolved ?? [],
        staticObservationIdsTriaged: params?.staticObservationIdsTriaged ?? [],
        postedFindingIds: params?.postedFindingIds ?? [],
        coverageGaps: params?.coverageGaps ?? [],
        notes: typeof params?.notes === 'string' ? params.notes : '',
      };
      const result = await reportHuntLane(cwd, {
        runId: params?.runId,
        laneId: params?.laneId,
        workerId,
        report,
        currentSourceRevision: sourceInfo.sourceRevision,
        currentScopeRevision: scopeRes.scopeRevision,
      });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], details: result };
    },
  });

  pi.registerTool({
    name: 'audit_recon_status',
    label: 'Audit Recon Status',
    description:
      'Check live Stage 1 Recon readiness (blocked | draft | ready | stale), canonical scope status, source/scope revisions, human approval and static-analysis status.',
    parameters: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const cwd = resolveCwd(params?.cwd);
      const status = await getReconStatus(cwd);
      const compact = {
        state: status.state,
        reasons: status.reasons,
        scopeStatus: status.scopeStatus,
        scopeApproval: status.scopeApproval || null,
        generation: status.generation, manifestDigest: status.manifestDigest,
        staticBatches: (status.staticBatches || []).map(b => ({
          runId: b.runId, status: b.status,
          engines: b.engines.map(e => ({ engine: e.engine, status: e.status, eligible: e.eligibleFiles?.length ?? null,
            checked: e.checkedFiles?.length ?? null, coverage: e.coverage })),
        })),
        scopeError: status.scopeError,
        scopeRevision: status.scopeRevision,
        sourceRevision: status.sourceRevision,
        inScopeFileCount: status.inScopeFileCount,
        dependencyFileCount: status.dependencyFileCount,
        inScopeFiles: status.inScopeFiles,
        snapshotId: status.snapshot?.snapshotId || null,
        publishedAt: status.snapshot?.publishedAt || null,
        slitherReceipt: status.slitherReceipt,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(compact, null, 2) }],
        details: compact,
      };
    },
  });

  pi.registerTool({
    name: 'audit_recon_get',
    label: 'Audit Recon Get',
    description:
      'Read a section of the saved versioned Recon snapshot (summary, components, actors, trustBoundaries, entryPoints, externalCalls, upgradeability, invariants, coverage, unknowns, slitherReceipt, staticBatches, staticBatch, observations, handoff, refuted, or all).',
    parameters: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          enum: [
            'summary',
            'components',
            'actors',
            'trustBoundaries',
            'entryPoints',
            'externalCalls',
            'upgradeability',
            'invariants',
            'coverage',
            'unknowns',
            'inScopeFiles',
            'dependencyContext',
            'slitherReceipt',
            'staticBatches',
            'staticBatch',
            'observations',
            'handoff',
            'refuted',
            'all',
          ],
          description: 'Snapshot section to retrieve (default: summary).',
        },
        runId: { type: 'string', description: 'Batch receipt ID for staticBatch or observations.' },
        lane: { type: 'string', description: 'Optional lane name when section="handoff".' },
        componentIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional component IDs to scope a read-only lane handoff.',
        },
        offset: { type: 'integer', description: 'Pagination offset for list sections.' },
        limit: { type: 'integer', description: 'Pagination limit for list sections (max 200).' },
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const cwd = resolveCwd(params?.cwd);
      const result = await getReconSection(cwd, params || {});
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: 'audit_recon_save',
    label: 'Audit Recon Save',
    description:
      'Persist a validated, versioned Stage 1 Recon snapshot in the coordinator bound to the current canonical scopeRevision and sourceRevision. ' +
      'Set publish=true to validate required sections (components, invariants, entryPoints) and mark Recon ready for Stage 2 handoff.',
    parameters: {
      type: 'object',
      properties: {
        publish: { type: 'boolean', description: 'Validate and publish as ready (default: false -> draft).' },
        expectedScopeRevision: { type: 'string', description: 'Required when publish=true: scopeRevision read from audit_recon_status before analysis.' },
        expectedSourceRevision: { type: 'string', description: 'Required when publish=true: sourceRevision read from audit_recon_status before analysis.' },
        merge: { type: 'boolean', description: 'Merge provided fields with existing saved snapshot (default: false).' },
        summary: { type: 'string', description: 'High-level protocol architecture summary.' },
        components: { type: 'array', items: { type: 'object' }, description: 'Components & asset flows ({ id?, name, file, span?, summary, assetFlows? }).' },
        actors: { type: 'array', items: { type: 'object' }, description: 'Actors & privileges ({ id?, name, role, privileges?, trustLevel?, sourceSpan? }).' },
        trustBoundaries: { type: 'array', items: { type: 'object' }, description: 'Trust boundaries ({ id?, from, to, assumption, sourceSpan? }).' },
        entryPoints: { type: 'array', items: { type: 'object' }, description: 'Public/external entry points ({ id?, contract, fn, visibility?, modifiers?, stateMutability?, file, line, notes? }).' },
        externalCalls: { type: 'array', items: { type: 'object' }, description: 'External calls & integrations ({ id?, contract, fn, target, kind?, file, line, riskNotes? }).' },
        upgradeability: { type: 'array', items: { type: 'object' }, description: 'Proxy/admin/upgrade relationships ({ id?, contract, pattern, admin?, storageLayoutNotes?, file, line }).' },
        invariants: {
          type: 'array',
          items: { type: 'object' },
          description: 'Categorized invariants ({ id?, category: enforced-guard|spec-claim|single-contract|cross-contract|economic, description, enforcedBy?, sourceSpan? }).',
        },
        coverage: { type: 'object', description: 'Test presence vs measured coverage ({ hasTests?, testFiles?, measuredCoverage?, notes? }).' },
        unknowns: { type: 'array', items: { type: 'object' }, description: 'Unresolved questions/unknowns ({ id?, question, area?, blocking? }).' },
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const cwd = resolveCwd(params?.cwd);
      const result = await saveReconSnapshot(cwd, params || {});
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        details: result,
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
        findingId: { type: 'string', description: 'Optional finding ID on the audit board to attach the cite-check result to.' },
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      required: ['file', 'line'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const cwd = resolveCwd(params?.cwd);
      const existing = params?.findingId ? (await readFindings(cwd)).findings.find(f => f.id === params.findingId) : null;
      const result = await citeCheckFinding(cwd, {
        file: params.file,
        line: params.line,
        claimedGuard: params.claimedGuard || '',
      });
      let locationMismatch = false;
      let expectedLocation = null;
      if (params?.findingId) {
        if (existing) {
          const reqFile = normalizeRelPath(params.file, cwd);
          const storedFile = normalizeRelPath(existing.file || '', cwd);
          const reqLine = Math.max(0, Math.floor(Number(params.line) || 0));
          const storedLine = Math.max(0, Math.floor(Number(existing.line) || 0));
          const fileMatches = Boolean(storedFile) && reqFile === storedFile;
          const lineMatches = storedLine > 0 && reqLine === storedLine;
          if (!fileMatches || !lineMatches) {
            locationMismatch = true;
            expectedLocation = `${storedFile}${storedLine ? `:${storedLine}` : ''}`;
          } else {
            await postLead(cwd, {
              id: existing.id,
              expectedRowVersion: existing.rowVersion ?? 0,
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
      }
      const payload = locationMismatch
        ? { ...result, locationMismatch: true, findingNotUpdated: true, expectedLocation }
        : result;
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        details: payload,
      };
    },
  });

  pi.registerTool({
    name: 'audit_validation_queue',
    label: 'Audit Validation Queue',
    description:
      'Read-only queue of deterministic finding clusters that need independent validation, including mechanical citation/scope checks.',
    parameters: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const cwd = resolveCwd(params?.cwd);
      const result = await getValidationQueue(cwd);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], details: result };
    },
  });

  pi.registerTool({
    name: 'audit_validation_begin',
    label: 'Audit Validation Begin',
    description:
      'Read-only validation packet for one deterministic finding cluster, with fresh citation checks and source anchors.',
    parameters: {
      type: 'object',
      properties: {
        clusterId: { type: 'string', description: 'Validation cluster ID (VC-xxxxxxxx).' },
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      required: ['clusterId'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const cwd = resolveCwd(params?.cwd);
      const result = await getValidationPacket(cwd, params?.clusterId);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], details: result };
    },
  });

  pi.registerTool({
    name: 'audit_validation_verdict',
    label: 'Audit Validation Verdict',
    description:
      'Record one independent validation verdict for a cluster. Supported requires passing mechanical checks; refuted/ inconclusive preserve evidence and reason.',
    parameters: {
      type: 'object',
      properties: {
        clusterId: { type: 'string', description: 'Validation cluster ID (VC-xxxxxxxx).' },
        verdict: { type: 'string', enum: ['supported', 'refuted', 'inconclusive'] },
        reason: { type: 'string', description: 'Why the cluster is supported, refuted, or inconclusive.' },
        evidence: { type: 'string', description: 'Exact source, invariant, or citation evidence for the verdict.' },
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      required: ['clusterId', 'verdict', 'reason', 'evidence'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = resolveCwd(params?.cwd);
      const validatorId = ctx?.agent?.kind === 'sub' && typeof ctx.agent.id === 'string'
        ? ctx.agent.id
        : 'main-agent';
      const result = await recordValidationVerdict(cwd, {
        clusterId: params?.clusterId,
        verdict: params?.verdict,
        reason: params?.reason,
        evidence: params?.evidence,
        validatorId,
      });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], details: result };
    },
  });

  pi.registerTool({
    name: 'audit_run_static',
    label: 'Audit Run Static',
    description: 'Run the approved local static pre-pass. Slither is the default; retired Aderyn is import-only via a human-authorized artifact ID. A receipt is an observation, not evidence or a coverage guarantee.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        engines: { type: 'array', minItems: 1, maxItems: 2, uniqueItems: true, items: { type: 'string', enum: ['slither','aderyn'] } },
        expectedScopeRevision: { type: 'string', minLength: 1, description: 'Approved revision read from audit_recon_status.' },
        expectedSourceRevision: { type: 'string', minLength: 1, description: 'Source revision read from audit_recon_status.' },
        requestId: { type: 'string', description: 'Reuse the same ID for retries of an identical request.' },
        reportArtifactId: { type: 'string', description: 'ID of a report already authorized in the local UI. Not a path or URL.' },
        cwd: { type: 'string', description: 'Optional absolute project directory.' },
      },
      required: ['expectedScopeRevision','expectedSourceRevision'],
    },
    async execute(_toolCallId, params, signal) {
      const { engines, expectedScopeRevision, expectedSourceRevision, requestId, reportArtifactId } = params || {};
      if (!expectedScopeRevision || !expectedSourceRevision) throw new Error('Read audit_recon_status first: expectedScopeRevision and expectedSourceRevision are required.');
      const result = await runStatic(resolveCwd(params?.cwd), { engines, expectedScopeRevision, expectedSourceRevision, requestId, reportArtifactId }, { signal });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], details: result };
    },
  });

  pi.registerTool({
    name: 'audit_run_slither',
    label: 'Audit Run Slither',
    description: 'Compatibility facade for the Slither-only static batch against a human-approved scope.',
    parameters: {
      type: 'object', properties: { cwd: { type: 'string', description: 'Optional absolute project directory.' } }, additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      const summary = await runSlitherCompat(resolveCwd(params?.cwd), {}, { signal });
      if (!summary.ok) {
        throw new Error(summary.error || summary.receipt?.error || 'Slither run did not complete.');
      }
      return { content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }], details: summary };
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
      const existing = params?.findingId ? (await readFindings(cwd)).findings.find(f => f.id === params.findingId) : null;
      const result = await runForgePoc(cwd, {
        testPath: params?.testPath,
        testName: params?.testName,
        forkUrl: params?.forkUrl || scope.forkUrl || '',
        forkBlock: params?.forkBlock ?? scope.forkBlock ?? null,
      });

      if (params?.findingId) {
        if (existing) {
          await postLead(cwd, {
            id: existing.id,
            expectedRowVersion: existing.rowVersion ?? 0,
            title: existing.title,
            file: existing.file,
            line: existing.line,
            vulnClass: existing.vulnClass,
            provenance: result.passed ? 'poc-proven' : (result.ok ? 'poc-compiled' : existing.provenance),
            internalEvidence: true,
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
