'use strict';

(function initAuditPlaybooks(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.ompAuditPlaybooks = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createAuditPlaybooks() {
  const STAGE_DEFINITIONS = {
    recon: {
      id: 'recon',
      stage: 1,
      label: 'Recon',
      title: 'Stage 1: Approved scope, static pre-pass, Pashov x-ray map & versioned Recon snapshot',
    },
    'vibe-hunt': {
      id: 'vibe-hunt',
      stage: 2,
      label: 'Vibe Hunt',
      title: 'Stage 2: Multi-lane parallel audit hunt from read-only Recon handoff',
    },
    refute: {
      id: 'refute',
      stage: 3,
      label: 'Refute & Cite',
      title: 'Stage 3: Adversarial refutation & deterministic cite-check',
    },
    poc: {
      id: 'poc',
      stage: 4,
      label: 'Build PoC',
      title: 'Stage 4: Minimal fork-only Foundry PoC verification',
    },
  };

  function formatScopeLine(scope, scopeStatus) {
    const status = scopeStatus || (Array.isArray(scope?.include) && scope.include.length ? 'confirmed' : 'missing');
    if (status === 'proposal' || status === 'unapproved') {
      return 'BLOCKED: scope is a proposal. A maintainer must approve this revision in Desktop or the authenticated War Room.';
    }
    if (status === 'invalid') {
      return 'BLOCKED: `.omp-audit/scope.json` is invalid/malformed. Fix scope before auditing; NEVER broaden to default paths.';
    }
    if (status === 'explicitly-empty') {
      return 'BLOCKED: `.omp-audit/scope.json` has an explicitly empty `include` list. Confirm scope before auditing; NEVER broaden to default paths.';
    }
    if (status === 'missing') {
      return 'UNCONFIRMED: `.omp-audit/scope.json` does not exist yet. Confirm and save explicit scope before publishing Recon.';
    }
    const inc = Array.isArray(scope?.include) ? scope.include.filter(Boolean) : [];
    const exc = Array.isArray(scope?.exclude) ? scope.exclude.filter(Boolean) : [];
    const incText = inc.join(', ');
    return exc.length ? `${incText} (excluded dependency context: ${exc.join(', ')})` : incText;
  }

  function buildHuntDirectorPrompt(hunt, { cwd } = {}) {
    if (!hunt || typeof hunt !== 'object' || !hunt.runId || !Array.isArray(hunt.lanes)) {
      throw new Error('Hunt run required: start Stage 2 Vibe Hunt from Desktop or War Room.');
    }
    const primary = hunt.lanes.filter(lane => lane && lane.kind === 'primary');
    const closure = hunt.lanes.find(lane => lane && lane.kind === 'closure');
    const closureAttempts = Array.isArray(closure?.reports) ? closure.reports.length : 0;
    const primaryTerminal = primary.length > 0 && primary.every(lane => lane.status === 'completed' || lane.status === 'failed');
    const runId = hunt.runId;
    const project = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '';
    const laneBrief = laneId => [
      `Stage 2 Web3 audit lane ${laneId} for hunt ${runId} in ${project}.`,
      `First call audit_hunt_lane_begin with {"runId":"${runId}","laneId":"${laneId}"} and follow the returned packet and checklist exactly.`,
      'Read the assigned files; use only read-only/audit tools; never edit files or run shell commands.',
      `Post each concrete lead with audit_post_lead including huntRunId="${runId}" and laneId="${laneId}", exact file/line/vulnClass/title/summary/impact.`,
      `Finish with audit_hunt_lane_report exactly once. Final reply must start with "Lane report ${laneId}: <completed|failed>; posted=<n>; remainingGapCount=<n>" and summarize coverage gaps.`,
    ].join('\n');
    const gapBrief = laneBrief('gap-closure');
    if (primaryTerminal) {
      const completed = primary.filter(lane => lane.status === 'completed').length;
      const failed = primary.length - completed;
      const lines = [
        `Hunt run: ${runId}; snapshot: ${hunt.snapshotId}; scopeRevision: ${hunt.scopeRevision}; sourceRevision: ${hunt.sourceRevision}; project: ${project}`,
        `Primary lanes are terminal (${completed}/${primary.length} completed${failed ? `, ${failed} failed` : ''}); do not spawn or re-run them.`,
        `Call audit_hunt_status for run ${runId} before acting; never edit files or run commands.`,
      ];
      if (closure?.status === 'in_progress') {
        lines.push('Gap closure is already in progress. Do not spawn a duplicate worker; wait for the active gap worker, then call audit_hunt_status.');
      } else if (closureAttempts >= 2) {
        lines.push('Gap closure already has two attempts. Do not spawn another worker; call audit_hunt_status and report its final state.');
      } else {
        const nextName = closureAttempts === 0 ? 'audit-gap-closure' : 'audit-gap-closure-2';
        lines.push(`If audit_hunt_status reports state "awaiting_gap_closure", spawn exactly one worker: vibe_spawn({ cli: "good", name: "${nextName}", prompt: <gap worker brief below> }).`);
        lines.push(gapBrief);
        lines.push('Call vibe_wait on that worker, then call audit_hunt_status again. Stop once the state is complete or needs_attention. Never spawn a third closure worker.');
      }
      lines.push('Finish with the final hunt state and worker-reported counts. Do not exit Vibe mode.');
      return lines.join('\n');
    }
    const lines = [
      `Hunt run: ${runId}; snapshot: ${hunt.snapshotId}; scopeRevision: ${hunt.scopeRevision}; sourceRevision: ${hunt.sourceRevision}; project: ${project}`,
      'You are the Vibe director for Stage 2. Do not edit files or run commands. Spawn one vibe_spawn worker per primary lane; never spawn duplicate workers for the same lane.',
      '',
      'Primary lane briefs (spawn one worker per lane with cli "good"):',
    ];
    for (const lane of primary) {
      lines.push(
        `- Lane ${lane.id} (${lane.title}): vibe_spawn({ cli: "good", name: "audit-${lane.id}", prompt: <worker brief below> })`,
        laneBrief(lane.id),
        '',
      );
    }
    lines.push(
      'Spawn and wait procedure:',
      `1. Call vibe_spawn once per primary lane with cli "good", name "audit-<laneId>", and that lane's worker brief. Record every returned session id.`,
      '2. Call vibe_wait on all eight primary session ids. Do not spawn gap closure until all eight lanes have terminal reports.',
      '3. If a worker result reports failed/incomplete or lacks the required final line, use vibe_send on that same session with the exact report/coverage correction instruction. If that worker is dead, spawn one replacement for that lane. Never spawn duplicate workers for the same lane.',
      '4. After all eight primary lanes settle, spawn one gap-closure worker: vibe_spawn({ cli: "good", name: "audit-gap-closure", prompt: <gap worker brief below> }).',
      gapBrief,
      '5. Call vibe_wait on the gap-closure session, then call audit_hunt_status. If the hunt state is "awaiting_gap_closure" and the gap-closure lane has one reported attempt (attempt 1), spawn one final worker with name "audit-gap-closure-2" and the same gap worker brief; wait for it, then call audit_hunt_status again. Stop when the state is complete or needs_attention, or after attempt 2. Never spawn a third closure worker.',
      '6. Finish with a concise summary of the hunt run id, lanes completed/failed, and worker-reported finding counts. Do not exit Vibe mode.',
    );
    return lines.join('\n');
  }

  function buildPlaybookPrompt(kind, context = {}) {
    // Backward-compatible signature: buildPlaybookPrompt(kind, scope, finding)
    let scope = context?.scope;
    let scopeStatus = context?.scopeStatus;
    let reconStatus = context?.reconStatus;
    let finding = context?.finding;
    if (arguments.length >= 2 && context && !('scope' in context) && !('finding' in context) && !('reconStatus' in context) && !('hunt' in context)) {
      scope = context;
      finding = arguments[2] || null;
    }
    if (kind === 'vibe-hunt') {
      if (!context?.hunt) throw new Error('Hunt run required: start Stage 2 Vibe Hunt from Desktop or War Room.');
      return buildHuntDirectorPrompt(context.hunt, { cwd: context.cwd });
    }

    const scopeSummary = formatScopeLine(scope, scopeStatus);
    const reconState = reconStatus?.state || 'draft';
    const snapshotId = reconStatus?.snapshot?.snapshotId || null;

    if (kind === 'recon') {
      return [
        'Run Stage 1 (Recon & Invariants) for this Web3 audit:',
        `Scope: ${scopeSummary}`,
        '1. Read `audit_situation_report` and `audit_recon_status`. Continue only for a human-approved current scope. Missing, invalid, explicitly-empty, and proposal scopes block scanning and publication. Ask a maintainer to approve in the UI; do not broaden scope or edit JSON to self-approve.',
        '2. Capture scopeRevision and sourceRevision. Use `audit_run_static` with both expected revisions and a stable requestId (or the legacy Slither-only `audit_run_slither`). Slither uses confined OCI unless the operator explicitly launches in host-local mode. Aderyn is retired: import only by human-authorized reportArtifactId; never install or execute it. Record receipt IDs, eligible vs attested checked files, and explicit coverage gaps. Cross-tool corroboration is not proof.',
        '3. Enumerate all in-scope contracts first, keeping excluded imports visible as dependency context only. Extract structured subsystem facts (Pashov x-ray style):',
        '   - Components & asset/token flows (with file/line spans)',
        '   - Actors, roles, privileges & trust levels',
        '   - Trust boundaries & assumptions',
        '   - Public/external entry points (contract, function, visibility, modifiers, mutability)',
        '   - External calls, oracle/bridge/token integrations & proxy/admin/upgrade relationships',
        '   - Categorized invariants (`enforced-guard`, `spec-claim`, `single-contract`, `cross-contract`, `economic`)',
        '   - Test presence vs measured coverage, plus explicit unknowns/open questions',
        '4. Read `scopeRevision` and `sourceRevision` from `audit_recon_status` before analyzing, then persist and publish via `audit_recon_save` with `publish: true`, `expectedScopeRevision`, and `expectedSourceRevision` so Recon transitions to `ready` and Stage 2 lanes can pick up via `audit_recon_get({ section: "handoff" })` without reading this chat.',
        '5. Keep architectural facts in the Recon snapshot — only post concrete vulnerability leads via `audit_post_lead`.',
      ].join('\n');
    }

    if (kind === 'vibe-hunt') {
      throw new Error('Hunt run required: start Stage 2 Vibe Hunt from Desktop or War Room.');
    }

    if (kind === 'refute') {
      return [
        'Run Stage 3 (Independent Validation & Canonical Clustering):',
        '1. Call `audit_situation_report` and `audit_validation_queue`. Do not post new findings in Stage 3.',
        '2. For each pending cluster, call `audit_validation_begin` and inspect every cited source line with read-only tools. Actively try to disprove the findings; use `audit_cite_check` when a guard or modifier is claimed.',
        '3. Record exactly one verdict per cluster with `audit_validation_verdict` using verdict `supported`, `refuted`, or `inconclusive`, a concise reason, and exact evidence citation. `supported` is rejected when mechanical checks fail.',
        '4. Call `audit_validation_queue` again and finish when `pendingClusters === 0`. Summarize supported/refuted/inconclusive counts and cluster IDs. Never create new findings or mark PoC provenance in this stage.',
      ].join('\n');
    }

    if (kind === 'poc' && finding) {
      const loc = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}` : finding.id;
      return [
        `Build a minimal, fork-only Foundry PoC for finding ${finding.id} ("${finding.title}" at ${loc}):`,
        '1. Write a clean Foundry test under `test/` demonstrating concrete impact.',
        `2. Run \`audit_run_poc\` with \`findingId: "${finding.id}"\`, \`testPath\`, and \`testName\` (strictly local/fork-only; never broadcast).`,
        '3. If the test fails because the issue is actually guarded, mark the finding `provenance: "refuted"` with `audit_post_lead`.',
      ].join('\n');
    }

    return '';
  }

  return {
    STAGE_DEFINITIONS,
    formatScopeLine,
    buildPlaybookPrompt,
    buildHuntDirectorPrompt,
  };
});
