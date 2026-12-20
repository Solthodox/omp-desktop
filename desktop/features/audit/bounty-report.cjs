'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { auditPaths, ensureGitExclude } = require('./audit-schema.cjs');
const { redactRpcUrl } = require('./web3-tools.cjs');

function redactSensitive(text) {
  if (typeof text !== 'string') return '';
  return redactRpcUrl(text)
    .replace(/\/(?:home|Users)\/[A-Za-z0-9._-]+\//g, '~/')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{10,}\b/gi, 'Bearer [REDACTED]')
    .replace(/\b(private[_-]?key\s*[:=]\s*)(?:0x)?[0-9a-fA-F]{32,}\b/gi, '$1[REDACTED]');
}

function normalizeFormat(format) {
  const v = String(format || '').trim().toLowerCase();
  if (v === 'immunefi') return 'immunefi';
  if (v === 'code4rena' || v === 'sherlock' || v === 'cantina' || v === 'contest') return 'code4rena';
  return 'generic';
}

function renderBountyReport(finding, scope = {}, format = 'immunefi') {
  if (!finding || typeof finding !== 'object') {
    throw new TypeError('finding is required');
  }
  const fmt = normalizeFormat(format);
  const loc = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}` : 'TBD';
  const fnSig = finding.enclosing?.signature || (finding.enclosing?.functionName ? `${finding.enclosing.contractName || ''}.${finding.enclosing.functionName}()` : null);
  const unverifiedBanner = finding.provenance !== 'poc-proven'
    ? `> **DRAFT — NOT YET POC-PROVEN** (current provenance: \`${finding.provenance}\`, effective severity: \`${finding.effectiveSeverity}\`${finding.severityCapped ? `, capped from \`${finding.claimedSeverity}\`` : ''}). Verify with a fork-only Foundry PoC before submission.\n\n`
    : '';

  const pocBlock = finding.poc?.command
    ? [
        '```bash',
        redactSensitive(finding.poc.command),
        '```',
        finding.poc.output
          ? `\n<details><summary>Forge test output excerpt</summary>\n\n\`\`\`text\n${redactSensitive(finding.poc.output.slice(-2000))}\n\`\`\`\n</details>`
          : '',
      ].filter(Boolean).join('\n')
    : '_Attach a fork-only Foundry PoC test (`forge test --match-test ... -vvv`) before submitting._';

  const summary = redactSensitive(finding.summary || 'Describe the root cause and affected code path.');
  const impact = redactSensitive(finding.impact || 'Describe the concrete economic or protocol impact.');
  const recommendation = redactSensitive(finding.recommendation || 'Describe the minimal safe fix.');

  if (fmt === 'immunefi') {
    return [
      unverifiedBanner + `# ${redactSensitive(finding.title)}`,
      '',
      `- **Program:** ${redactSensitive(scope.programName || 'TBD')}`,
      `- **Severity:** ${String(finding.effectiveSeverity || 'medium').toUpperCase()}`,
      `- **Provenance:** \`${finding.provenance}\` (corroboration smoke: ${finding.smoke || 1})`,
      `- **Target:** \`${redactSensitive(loc)}\``,
      fnSig ? `- **Enclosing Symbol:** \`${redactSensitive(fnSig)}\`` : null,
      '',
      '## Brief / Intro',
      summary,
      '',
      '## Vulnerability Details',
      `Affected location: \`${redactSensitive(loc)}\` (\`${finding.vulnClass || 'unspecified'}\`).`,
      finding.citeCheck?.reason ? `\nCite-check verification: ${redactSensitive(finding.citeCheck.reason)}` : null,
      '',
      '## Impact Details',
      impact,
      '',
      '## Proof of Concept (Fork-Only Foundry Test)',
      pocBlock,
      '',
      '## Recommended Mitigation',
      recommendation,
      '',
    ].filter(x => x !== null).join('\n');
  }

  if (fmt === 'code4rena') {
    const sevTag = finding.effectiveSeverity === 'critical' || finding.effectiveSeverity === 'high'
      ? '[H]'
      : finding.effectiveSeverity === 'medium'
        ? '[M]'
        : '[L]';
    return [
      unverifiedBanner + `# ${sevTag} ${redactSensitive(finding.title)}`,
      '',
      '## Lines of code',
      `- \`${redactSensitive(loc)}\``,
      fnSig ? `- Symbol: \`${redactSensitive(fnSig)}\`` : null,
      '',
      '## Vulnerability details',
      summary,
      '',
      '## Impact',
      impact,
      '',
      '## Proof of Concept',
      pocBlock,
      '',
      '## Recommended Mitigation Steps',
      recommendation,
      '',
    ].filter(x => x !== null).join('\n');
  }

  return [
    unverifiedBanner + `# [${String(finding.effectiveSeverity || 'medium').toUpperCase()}] ${redactSensitive(finding.title)}`,
    '',
    `- **ID:** ${finding.id}`,
    `- **Location:** \`${redactSensitive(loc)}\``,
    `- **Class:** \`${finding.vulnClass || 'unspecified'}\``,
    `- **Provenance:** \`${finding.provenance}\``,
    fnSig ? `- **Symbol:** \`${redactSensitive(fnSig)}\`` : null,
    '',
    '## Summary',
    summary,
    '',
    '## Impact',
    impact,
    '',
    '## Proof of Concept',
    pocBlock,
    '',
    '## Recommendation',
    recommendation,
    '',
  ].filter(x => x !== null).join('\n');
}

async function exportBountyReport(cwd, finding, scope, format = 'immunefi') {
  const fmt = normalizeFormat(format);
  const { reportsDir } = auditPaths(cwd);
  await ensureGitExclude(cwd);
  await fs.mkdir(reportsDir, { recursive: true });
  const safeId = String(finding.id || 'finding').replace(/[^A-Za-z0-9_-]/g, '');
  const filename = `${safeId}-${fmt}.md`;
  const filePath = path.join(reportsDir, filename);
  const markdown = renderBountyReport(finding, scope, fmt);
  await fs.writeFile(filePath, markdown, 'utf8');
  return {
    path: filePath,
    relPath: `.omp-audit/reports/${filename}`,
    format: fmt,
    markdown,
  };
}

module.exports = {
  redactSensitive,
  normalizeFormat,
  renderBountyReport,
  exportBountyReport,
};
