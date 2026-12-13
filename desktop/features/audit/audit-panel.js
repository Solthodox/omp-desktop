/* global window, document */
(function initAuditPanelModule() {
  const PROVENANCE_LABELS = {
    'poc-proven': 'PoC Proven',
    'poc-compiled': 'PoC Compiled',
    'survived': 'Survived',
    'source-anchored': 'Anchored',
    'hypothesis': 'Hypothesis',
    'refuted': 'Refuted',
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  window.createAuditPanel = function createAuditPanel({
    panel,
    getProfile,
    onSwitchSecurity,
    onOpenProviders,
    onRunPrompt,
    onOpenFile,
    onOpenWarroom,
    onStopWarroom,
    getWarroomState,
  }) {
    if (!panel) return { show() {}, hide() {}, refresh() {}, setServerState() {} };

    let visible = false;
    let loading = false;
    let state = null;
    let serverState = { running: false };
    let statusText = '';
    let statusKind = '';
    let scopeOpen = false;
    let exportTargetId = null;

    function setStatus(text, kind = '') {
      statusText = text;
      statusKind = kind;
      const bar = panel.querySelector('#audit-status-bar');
      if (bar) {
        bar.textContent = text;
        bar.className = `audit-status-bar${kind ? ` is-${kind}` : ''}`;
        bar.hidden = !text;
      }
    }

    async function refresh() {
      if (loading) return;
      loading = true;
      setStatus('Inspecting workspace audit state…');
      try {
        const res = await window.ompDesktop.auditInspect();
        if (res?.status === 'ready') {
          state = res;
          setStatus('');
        } else {
          state = null;
          setStatus(res?.message || 'Audit workbench unavailable.', 'error');
        }
      } catch {
        state = null;
        setStatus('Could not inspect audit state.', 'error');
      } finally {
        loading = false;
        render();
      }
    }

    function isSecurityProfileActive() {
      const p = getProfile?.();
      return p?.mode === 'named' && p?.name === 'security';
    }

    function buildPlaybookPrompt(kind, finding) {
      const scope = state?.scope || {};
      const inScope = Array.isArray(scope.include) && scope.include.length ? scope.include.join(', ') : 'src/, contracts/';
      if (kind === 'recon') {
        return [
          'Run Stage 1 (Recon & Invariants) for this Web3 audit:',
          '1. Call `audit_situation_report` first.',
          `2. Inspect the in-scope contracts (${inScope}) and map actors, privileges, external calls, token flows, and core value-conservation invariants.`,
          '3. Post any initial architectural leads via `audit_post_lead` with `provenance: "source-anchored"`.',
        ].join('\n');
      }
      if (kind === 'vibe-hunt') {
        return [
          'Run Stage 2 (Multi-Lane Parallel Hunt) using Vibe mode if available:',
          '1. Every lane MUST call `audit_situation_report` first so we do not duplicate existing leads or re-investigate refuted dead-ends.',
          `2. Split in-scope contracts (${inScope}) into parallel audit lanes: (a) Access Control & Privileges, (b) Accounting, Shares & Rounding, (c) Oracles, Price Manipulation & Flash Loans, (d) Reentrancy & Cross-Contract State Machine.`,
          '3. Post every concrete lead via `audit_post_lead` (exact file + line + vulnClass + summary + impact).',
        ].join('\n');
      }
      if (kind === 'refute') {
        return [
          'Run Stage 3 (Adversarial Refutation & Deterministic Cite-Check):',
          '1. Call `audit_situation_report` to list all active non-proven leads.',
          '2. For each lead, actively try to disprove it. Use `audit_cite_check` to verify every claimed guard or modifier against executable Solidity code (never trust comments).',
          '3. Update disproven leads with `audit_post_lead` setting `provenance: "refuted"` and `refutationReason`. Promote surviving leads to `provenance: "survived"`.',
        ].join('\n');
      }
      if (kind === 'poc' && finding) {
        const loc = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}` : finding.id;
        return [
          `Build a minimal, fork-only Foundry PoC for finding ${finding.id} ("${finding.title}" at ${loc}):`,
          '1. Write a clean Foundry test under `test/` demonstrating concrete exploit impact.',
          `2. Run \`audit_run_poc\` with \`findingId: "${finding.id}"\`, \`testPath\`, and \`testName\` (strictly local/fork-only; never broadcast).`,
          '3. If the test fails because the bug is actually guarded, mark the finding `provenance: "refuted"` with `audit_post_lead`.',
        ].join('\n');
      }
      return '';
    }

    async function handleRunSlither() {
      setStatus('Running Slither static analysis…');
      try {
        const res = await window.ompDesktop.auditRunSlither();
        if (res?.status === 'ready') {
          if (state) state.findings = res.findings;
          setStatus(`Slither complete: ${res.inScopeLeads} in-scope (${res.created} new, ${res.updated} corroborated).`, 'ready');
          render();
        } else {
          setStatus(res?.message || 'Slither run failed.', 'error');
        }
      } catch {
        setStatus('Could not run Slither.', 'error');
      }
    }

    async function handleCiteCheck(finding) {
      setStatus(`Cite-checking ${finding.id}…`);
      try {
        const res = await window.ompDesktop.auditCiteCheck({ findingId: finding.id });
        if (res?.status === 'ready') {
          if (state) state.findings = res.findings;
          setStatus(res.result?.reason || 'Cite-check complete.', res.result?.verified ? 'ready' : 'error');
          render();
        } else {
          setStatus(res?.message || 'Cite-check failed.', 'error');
        }
      } catch {
        setStatus('Cite-check failed.', 'error');
      }
    }

    async function handleRunPoc(finding) {
      const testPath = finding.poc?.testPath || '';
      const testName = finding.poc?.testName || '';
      if (!testPath && !testName) {
        onRunPrompt?.(buildPlaybookPrompt('poc', finding));
        return;
      }
      setStatus(`Running fork-only forge test for ${finding.id}…`);
      try {
        const res = await window.ompDesktop.auditRunPoc({
          findingId: finding.id,
          testPath,
          testName,
        });
        if (res?.status === 'ready') {
          if (state) state.findings = res.findings;
          setStatus(
            res.result?.passed
              ? `PoC PASSED — ${finding.id} promoted to poc-proven.`
              : `PoC did not pass (exit ${res.result?.exitCode ?? '?'}).`,
            res.result?.passed ? 'ready' : 'error',
          );
          render();
        } else {
          setStatus(res?.message || 'Forge PoC failed.', 'error');
        }
      } catch {
        setStatus('Forge PoC failed.', 'error');
      }
    }

    async function handleExport(findingId, format) {
      setStatus(`Exporting ${format} draft report…`);
      try {
        const res = await window.ompDesktop.auditExportReport({ findingId, format });
        if (res?.status === 'ready') {
          exportTargetId = null;
          setStatus(`Saved redacted draft: ${res.relPath}`, 'ready');
          try { await window.ompDesktop.copyChatText(res.markdown); } catch {}
          render();
        } else {
          setStatus(res?.message || 'Export failed.', 'error');
        }
      } catch {
        setStatus('Export failed.', 'error');
      }
    }

    async function handleSaveScope(form) {
      const data = new FormData(form);
      const scope = {
        programName: String(data.get('programName') || '').trim(),
        platform: String(data.get('platform') || 'immunefi'),
        include: String(data.get('include') || ''),
        exclude: String(data.get('exclude') || ''),
        forkUrl: String(data.get('forkUrl') || '').trim(),
        forkBlock: String(data.get('forkBlock') || '').trim() || null,
        invariants: String(data.get('invariants') || ''),
      };
      setStatus('Saving .omp-audit/scope.json…');
      try {
        const res = await window.ompDesktop.auditSaveScope({ scope });
        if (res?.status === 'ready') {
          if (state) {
            state.scope = res.scope;
            state.scopeExists = true;
          }
          scopeOpen = false;
          setStatus('Saved .omp-audit/scope.json (git-excluded).', 'ready');
          render();
        } else {
          setStatus(res?.message || 'Could not save scope.', 'error');
        }
      } catch {
        setStatus('Could not save scope.', 'error');
      }
    }

    function render() {
      panel.textContent = '';

      // Header
      const heading = el('div', 'tool-heading audit-heading');
      heading.append(el('h3', '', 'Web3 Audit Workbench'));
      const badge = el('span', `scope-badge ${isSecurityProfileActive() ? 'audit-badge-sec' : ''}`,
        isSecurityProfileActive() ? 'security profile' : 'read-only');
      heading.append(badge);
      const refreshBtn = el('button', 'icon-button', '↻');
      refreshBtn.type = 'button';
      refreshBtn.title = 'Refresh audit state';
      refreshBtn.setAttribute('aria-label', 'Refresh audit state');
      refreshBtn.addEventListener('click', () => void refresh());
      heading.append(refreshBtn);
      panel.append(heading);

      // War Room Browser Launcher bar
      const liveServer = getWarroomState ? (getWarroomState() || serverState) : serverState;
      const warroomBar = el('div', 'audit-warroom-bar');
      const wrInfo = el('div', 'audit-warroom-info');
      wrInfo.append(el('strong', '', 'Audit War Room'));
      wrInfo.append(el('span', 'audit-muted', liveServer?.running ? `Live on 127.0.0.1:${liveServer.port}` : 'Full dashboard in Browser tab + pop-out'));
      warroomBar.append(wrInfo);
      const wrActions = el('div', 'audit-warroom-actions');
      const launchBtn = el('button', 'audit-btn audit-btn-primary', liveServer?.running ? 'Open War Room' : 'Launch War Room');
      launchBtn.type = 'button';
      launchBtn.addEventListener('click', () => onOpenWarroom?.());
      wrActions.append(launchBtn);
      if (liveServer?.running) {
        const stopBtn = el('button', 'audit-btn audit-btn-danger', 'Stop');
        stopBtn.type = 'button';
        stopBtn.addEventListener('click', () => onStopWarroom?.());
        wrActions.append(stopBtn);
      }
      warroomBar.append(wrActions);
      panel.append(warroomBar);

      // Status bar
      const statusBar = el('p', `audit-status-bar${statusKind ? ` is-${statusKind}` : ''}`, statusText);
      statusBar.id = 'audit-status-bar';
      statusBar.setAttribute('role', 'status');
      statusBar.hidden = !statusText;
      panel.append(statusBar);

      // Profile / Auth hint banner
      const sec = state?.security;
      if (!isSecurityProfileActive()) {
        const banner = el('div', 'audit-banner');
        banner.append(el('span', '', sec?.installed
          ? 'Switch to the `security` OMP profile to give the agent native audit_* tools.'
          : 'Set up the isolated `security` OMP profile to install the Web3 audit plugin.'));
        const btn = el('button', 'audit-btn audit-btn-primary', sec?.installed ? 'Switch to security' : 'Set up security profile');
        btn.type = 'button';
        btn.addEventListener('click', () => onSwitchSecurity?.());
        banner.append(btn);
        panel.append(banner);
      } else if (sec && !sec.hasAgentDb) {
        const authBanner = el('div', 'audit-banner audit-banner-warn');
        authBanner.append(el('span', '', 'The `security` profile has its own isolated OMP login. Sign in to a provider to start chatting.'));
        const btn = el('button', 'audit-btn', 'Open Providers');
        btn.type = 'button';
        btn.addEventListener('click', () => onOpenProviders?.());
        authBanner.append(btn);
        panel.append(authBanner);
      }

      if (!state) return;

      // Toolchain strip
      const toolsStrip = el('div', 'audit-tools-strip');
      for (const tool of (state.tools || [])) {
        const pill = el('span', `audit-tool-pill ${tool.available ? 'is-ok' : 'is-missing'}`, tool.name);
        pill.title = tool.available ? `${tool.path}${tool.version ? ` (${tool.version})` : ''}` : `${tool.name} not found on PATH`;
        toolsStrip.append(pill);
      }
      const scopeToggle = el('button', 'audit-btn audit-btn-ghost', scopeOpen ? 'Hide Scope' : 'Scope & Fork');
      scopeToggle.type = 'button';
      scopeToggle.addEventListener('click', () => { scopeOpen = !scopeOpen; render(); });
      toolsStrip.append(scopeToggle);
      panel.append(toolsStrip);

      // Collapsible Scope & Fork form
      if (scopeOpen) {
        const scope = state.scope || {};
        const form = el('form', 'audit-scope-form');
        const fields = [
          { name: 'programName', label: 'Program / Target', value: scope.programName || '', placeholder: 'e.g. Protocol V2 (Immunefi)' },
          { name: 'include', label: 'In-scope paths', value: (scope.include || []).join(', '), placeholder: 'src/, contracts/' },
          { name: 'exclude', label: 'Out-of-scope paths', value: (scope.exclude || []).join(', '), placeholder: 'test/, lib/, mocks/' },
          { name: 'forkUrl', label: 'Fork RPC URL (read-only)', value: scope.forkUrl || '', placeholder: 'https://eth-mainnet.g.alchemy.com/v2/...' },
          { name: 'forkBlock', label: 'Fork Block', value: scope.forkBlock ? String(scope.forkBlock) : '', placeholder: 'Optional block number' },
        ];
        for (const f of fields) {
          const row = el('label', 'audit-field');
          row.append(el('span', '', f.label));
          const input = el('input');
          input.name = f.name;
          input.type = 'text';
          input.value = f.value;
          input.placeholder = f.placeholder;
          row.append(input);
          form.append(row);
        }
        const platRow = el('label', 'audit-field');
        platRow.append(el('span', '', 'Report Format'));
        const select = el('select');
        select.name = 'platform';
        for (const opt of ['immunefi', 'code4rena', 'sherlock', 'cantina', 'generic']) {
          const o = el('option', '', opt);
          o.value = opt;
          if ((scope.platform || 'immunefi') === opt) o.selected = true;
          select.append(o);
        }
        platRow.append(select);
        form.append(platRow);

        const invRow = el('label', 'audit-field');
        invRow.append(el('span', '', 'Core Invariants (one per line)'));
        const ta = el('textarea');
        ta.name = 'invariants';
        ta.rows = 2;
        ta.value = (scope.invariants || []).join('\n');
        ta.placeholder = 'totalAssets >= totalSupply\nonlyOwner can upgrade';
        invRow.append(ta);
        form.append(invRow);

        const actions = el('div', 'audit-scope-actions');
        const saveBtn = el('button', 'audit-btn audit-btn-primary', 'Save Scope');
        saveBtn.type = 'submit';
        actions.append(saveBtn);
        form.append(actions);
        form.addEventListener('submit', e => {
          e.preventDefault();
          void handleSaveScope(form);
        });
        panel.append(form);
      }

      // Playbook action bar
      const playbooks = el('div', 'audit-playbooks');
      const pbDefs = [
        { label: 'Recon', title: 'Stage 1: Map contracts & invariants', onClick: () => onRunPrompt?.(buildPlaybookPrompt('recon')) },
        { label: 'Run Slither', title: 'Run local Slither static analysis', onClick: () => void handleRunSlither() },
        { label: 'Vibe Hunt', title: 'Stage 2: Multi-lane parallel audit hunt', onClick: () => onRunPrompt?.(buildPlaybookPrompt('vibe-hunt')) },
        { label: 'Refute & Cite', title: 'Stage 3: Adversarial refutation & cite-check', onClick: () => onRunPrompt?.(buildPlaybookPrompt('refute')) },
      ];
      for (const pb of pbDefs) {
        const b = el('button', 'audit-btn', pb.label);
        b.type = 'button';
        b.title = pb.title;
        b.addEventListener('click', pb.onClick);
        playbooks.append(b);
      }
      panel.append(playbooks);

      // Findings Board
      const findings = Array.isArray(state.findings) ? state.findings : [];
      const boardHead = el('div', 'audit-board-head');
      boardHead.append(el('h4', '', `Findings (${findings.length})`));
      const provenCount = findings.filter(f => f.provenance === 'poc-proven').length;
      if (provenCount > 0) {
        boardHead.append(el('span', 'audit-prov-pill prov-poc-proven', `${provenCount} PoC Proven`));
      }
      panel.append(boardHead);

      if (!findings.length) {
        const empty = el('p', 'audit-empty', state.workspace?.isWeb3
          ? 'No findings recorded yet. Run Slither, Recon, or Vibe Hunt to populate .omp-audit/findings.json.'
          : 'No Foundry/Hardhat config detected in this folder yet. Open a Web3 repo or configure Scope to begin.');
        panel.append(empty);
        return;
      }

      const list = el('ul', 'audit-findings-list');
      for (const f of findings) {
        const card = el('li', `audit-finding-card prov-${f.provenance}`);

        const top = el('div', 'audit-finding-top');
        const sev = el('span', `audit-sev-pill sev-${f.effectiveSeverity}`, f.effectiveSeverity.toUpperCase());
        if (f.severityCapped) {
          sev.title = f.capReason || `Capped from ${f.claimedSeverity}`;
          sev.textContent += ' ↓';
        }
        const prov = el('span', `audit-prov-pill prov-${f.provenance}`, PROVENANCE_LABELS[f.provenance] || f.provenance);
        const smoke = el('span', 'audit-smoke-pill', `🔥 ${f.smoke || 1}`);
        smoke.title = `Corroboration count: ${f.smoke || 1}`;
        top.append(sev, prov, smoke, el('span', 'audit-id', f.id));
        card.append(top);

        card.append(el('div', 'audit-finding-title', f.title));

        if (f.file) {
          const locBtn = el('button', 'audit-loc-link', `${f.file}${f.line ? `:${f.line}` : ''}`);
          locBtn.type = 'button';
          locBtn.title = 'Open in Files panel';
          locBtn.addEventListener('click', () => onOpenFile?.(f.file));
          card.append(locBtn);
        }

        if (f.enclosing?.functionName) {
          const mods = Array.isArray(f.enclosing.modifiers) && f.enclosing.modifiers.length
            ? ` [${f.enclosing.modifiers.join(', ')}]`
            : '';
          const vis = f.enclosing.visibility ? `${f.enclosing.visibility} ` : '';
          const sym = `${f.enclosing.contractName ? `${f.enclosing.contractName}.` : ''}${vis}${f.enclosing.functionName}()${mods}`;
          card.append(el('div', 'audit-symbol', sym));
        }

        if (f.summary) {
          card.append(el('p', 'audit-finding-summary', f.summary));
        }
        if (f.provenance === 'refuted' && f.refutationReason) {
          card.append(el('p', 'audit-refutation', `Refuted: ${f.refutationReason}`));
        }
        if (f.citeCheck?.reason) {
          card.append(el('p', `audit-cite-note ${f.citeCheck.verified ? 'is-ok' : 'is-bad'}`, f.citeCheck.reason));
        }

        const actions = el('div', 'audit-finding-actions');
        const citeBtn = el('button', 'audit-btn audit-btn-xs', 'Cite-Check');
        citeBtn.type = 'button';
        citeBtn.addEventListener('click', () => void handleCiteCheck(f));

        const pocBtn = el('button', 'audit-btn audit-btn-xs', f.poc?.testPath ? 'Run PoC' : 'Build PoC');
        pocBtn.type = 'button';
        pocBtn.addEventListener('click', () => void handleRunPoc(f));

        const expBtn = el('button', 'audit-btn audit-btn-xs', 'Export');
        expBtn.type = 'button';
        expBtn.addEventListener('click', () => {
          exportTargetId = exportTargetId === f.id ? null : f.id;
          render();
        });

        actions.append(citeBtn, pocBtn, expBtn);
        card.append(actions);

        if (exportTargetId === f.id) {
          const expBar = el('div', 'audit-export-bar');
          for (const fmt of [
            { id: 'immunefi', label: 'Immunefi' },
            { id: 'code4rena', label: 'C4 / Sherlock' },
            { id: 'generic', label: 'Markdown' },
          ]) {
            const b = el('button', 'audit-btn audit-btn-xs audit-btn-primary', fmt.label);
            b.type = 'button';
            b.addEventListener('click', () => void handleExport(f.id, fmt.id));
            expBar.append(b);
          }
          card.append(expBar);
        }

        list.append(card);
      }
      panel.append(list);
    }

    return {
      show() {
        visible = true;
        void refresh();
      },
      hide() {
        visible = false;
      },
      refresh() {
        if (visible) void refresh();
      },
      setServerState(next) {
        serverState = next || { running: false };
        if (visible) render();
      },
    };
  };
})();
