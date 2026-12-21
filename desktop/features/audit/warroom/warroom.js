/* Clean-room Web3 Audit War Room frontend for OMP Desktop */
(function initWarRoom() {
  const PROVENANCE_STEPS = ['hypothesis', 'source-anchored', 'survived', 'poc-compiled', 'poc-proven'];
  const PROVENANCE_LABELS = {
    'poc-proven': 'PoC Proven',
    'poc-compiled': 'PoC Compiled',
    'survived': 'Survived',
    'source-anchored': 'Anchored',
    'hypothesis': 'Hypothesis',
    'refuted': 'Refuted',
  };

  // Capture session token from initial URL and remove it from address bar
  const initialUrl = new URL(window.location.href);
  const TOKEN = initialUrl.searchParams.get('token') || '';
  if (TOKEN) {
    initialUrl.searchParams.delete('token');
    try {
      window.history.replaceState({}, '', initialUrl.pathname + initialUrl.search + initialUrl.hash);
    } catch {
      // Ignore if history API restricted
    }
  }

  let state = null;
  let activeView = 'overview';
  let selectedFindingId = null;
  let selectedReportName = null;
  let sourceCache = new Map();
  let lastExportedPreview = null;
  let eventSource = null;
  let toastTimer = null;
  let scopeDraftBase = null;
  let scopeDirty = false;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function showToast(message, kind = 'info') {
    const toast = document.getElementById('toast');
    if (!toast) return;
    toast.textContent = message;
    toast.className = `toast${kind === 'error' ? ' is-error' : ''}`;
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 4500);
  }

  async function api(pathname, options = {}) {
    const headers = {
      'X-Audit-Token': TOKEN,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    };
    const res = await fetch(pathname, {
      ...options,
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function switchView(viewName) {
    activeView = viewName;
    document.querySelectorAll('.tab').forEach(btn => {
      const active = btn.dataset.view === viewName;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.view').forEach(sec => {
      const active = sec.dataset.view === viewName;
      sec.classList.toggle('is-active', active);
      sec.hidden = !active;
    });
    render();
  }

  function setSseStatus(online, label) {
    const pill = document.getElementById('sse-pill');
    const lbl = document.getElementById('sse-label');
    if (pill) pill.classList.toggle('is-offline', !online);
    if (lbl) lbl.textContent = label;
  }

  function connectSse() {
    if (eventSource) {
      try { eventSource.close(); } catch {}
    }
    const qs = TOKEN ? `?token=${encodeURIComponent(TOKEN)}` : '';
    eventSource = new EventSource(`/api/events${qs}`);
    eventSource.onopen = () => setSseStatus(true, 'Live');
    eventSource.onerror = () => setSseStatus(false, 'Reconnecting…');
    eventSource.addEventListener('state-error', () => {
      setSseStatus(false, 'Audit state unavailable');
      renderReadiness(null);
      showToast('Could not refresh committed audit state. Refresh before acting.', 'error');
    });
    eventSource.addEventListener('state', ev => {
      try {
        state = JSON.parse(ev.data);
        setSseStatus(true, 'Live');
        sourceCache.clear();
        render();
      } catch {
        // Ignore malformed frame
      }
    });
    eventSource.addEventListener('activity', ev => {
      if (!state) return;
      try {
        const entry = JSON.parse(ev.data);
        state.activity = [entry, ...(state.activity || []).filter(a => a.id !== entry.id)].slice(0, 40);
        renderActivity();
      } catch {
        // Ignore
      }
    });
  }

  async function refreshState(refreshTools = false) {
    try {
      state = await api(`/api/state${refreshTools ? '?refreshTools=1' : ''}`);
      sourceCache.clear();
      render();
    } catch (err) {
      showToast(err.message || 'Failed to load audit state.', 'error');
    }
  }

  function renderTopbar() {
    if (!state) return;
    document.getElementById('project-subtitle').textContent = `${state.projectName} · ${state.cwd}`;
    document.getElementById('profile-badge').textContent = `${state.profile || 'security'} profile`;
    document.getElementById('tab-findings-count').textContent = String((state.findings || []).length);
    document.getElementById('tab-reports-count').textContent = String((state.reports || []).length);

    const toolsWrap = document.getElementById('topbar-tools');
    toolsWrap.textContent = '';
    const tools = state.tools || {};
    for (const name of ['forge', 'slither', 'echidna', 'medusa']) {
      const info = tools[name];
      const chip = el('span', `tool-chip${info?.available ? ' is-ok' : ''}`, name);
      chip.title = info?.available ? `${name}: ${info.version || info.path}` : `${name}: not found`;
      toolsWrap.appendChild(chip);
    }
  }

  function renderKpis() {
    const wrap = document.getElementById('kpi-grid');
    if (!wrap || !state) return;
    const findings = state.findings || [];
    const proven = findings.filter(f => f.provenance === 'poc-proven').length;
    const critHigh = findings.filter(
      f => f.provenance !== 'refuted' && (f.effectiveSeverity === 'critical' || f.effectiveSeverity === 'high'),
    ).length;
    const active = findings.filter(f => f.provenance !== 'refuted').length;
    const smokeTotal = findings.reduce((acc, f) => acc + (f.smoke || 1), 0);
    const refuted = findings.filter(f => f.provenance === 'refuted').length;

    const cards = [
      { label: 'PoC Proven', value: proven, cls: 'is-green' },
      { label: 'Critical / High', value: critHigh, cls: 'is-red' },
      { label: 'Active Leads', value: active, cls: 'is-accent' },
      { label: 'Corroboration Smoke', value: smokeTotal, cls: 'is-amber' },
      { label: 'Refuted', value: refuted, cls: '' },
    ];
    wrap.textContent = '';
    for (const c of cards) {
      const card = el('div', `kpi-card ${c.cls}`);
      card.appendChild(el('div', 'kpi-label', c.label));
      card.appendChild(el('div', 'kpi-value', c.value));
      wrap.appendChild(card);
    }
  }

  function renderActivity() {
    const wrap = document.getElementById('activity-feed');
    const countEl = document.getElementById('activity-count');
    if (!wrap || !state) return;
    const items = state.activity || [];
    if (countEl) countEl.textContent = `${items.length} events`;
    wrap.textContent = '';
    if (!items.length) {
      wrap.appendChild(el('div', 'empty-state', 'No activity yet.'));
      return;
    }
    for (const item of items) {
      const row = el('div', 'activity-item');
      const time = item.at ? new Date(item.at).toLocaleTimeString([], { hour12: false }) : '--:--:--';
      row.appendChild(el('span', 'activity-time', time));
      row.appendChild(el('span', 'activity-kind', item.kind || 'event'));
      row.appendChild(el('span', '', item.message || ''));
      wrap.appendChild(row);
    }
  }

  function makeFindingCard(f, selected) {
    const btn = el(
      'button',
      `finding-card${selected ? ' is-selected' : ''}${f.provenance === 'refuted' ? ' is-refuted' : ''}`,
    );
    btn.type = 'button';
    const head = el('div', 'finding-head');
    const sev = f.effectiveSeverity || f.severity || 'info';
    head.appendChild(el('span', `sev sev-${sev}`, sev));
    head.appendChild(el('span', `prov prov-${f.provenance}`, PROVENANCE_LABELS[f.provenance] || f.provenance));
    if ((f.smoke || 1) > 1) {
      head.appendChild(el('span', 'smoke-badge', `🔥 ${f.smoke}`));
    }
    head.appendChild(el('span', 'muted', f.id));
    btn.appendChild(head);

    btn.appendChild(el('div', 'finding-title', f.title));
    const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : 'No file anchor';
    const sym = f.enclosing?.functionName
      ? ` · ${f.enclosing.contractName ? `${f.enclosing.contractName}.` : ''}${f.enclosing.functionName}()`
      : '';
    btn.appendChild(el('div', 'finding-meta', `${loc}${sym}`));
    return btn;
  }

  function renderOverviewFindings() {
    const wrap = document.getElementById('overview-findings');
    if (!wrap || !state) return;
    const active = (state.findings || []).filter(f => f.provenance !== 'refuted').slice(0, 6);
    wrap.textContent = '';
    if (!active.length) {
      wrap.appendChild(el('div', 'empty-state', 'No active findings yet. Run Slither, Recon, or Multi-Lane Vibe Hunt above.'));
      return;
    }
    for (const f of active) {
      const card = makeFindingCard(f, false);
      card.addEventListener('click', () => {
        selectedFindingId = f.id;
        switchView('findings');
      });
      wrap.appendChild(card);
    }
  }

  function getFilteredFindings() {
    const all = state?.findings || [];
    const q = (document.getElementById('filter-search')?.value || '').trim().toLowerCase();
    const sev = document.getElementById('filter-severity')?.value || '';
    const prov = document.getElementById('filter-provenance')?.value || '';
    return all.filter(f => {
      if (sev && (f.effectiveSeverity || f.severity) !== sev) return false;
      if (prov && f.provenance !== prov) return false;
      if (q) {
        const hay = `${f.id} ${f.title} ${f.file || ''} ${f.vulnClass || ''} ${f.enclosing?.contractName || ''} ${f.enclosing?.functionName || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderFindingsList() {
    const wrap = document.getElementById('findings-list');
    if (!wrap || !state) return;
    const list = getFilteredFindings();
    wrap.textContent = '';
    if (!list.length) {
      wrap.appendChild(el('div', 'empty-state', 'No findings match the current filter.'));
      return;
    }
    if (!selectedFindingId || !list.some(f => f.id === selectedFindingId)) {
      selectedFindingId = list[0].id;
    }
    for (const f of list) {
      const card = makeFindingCard(f, f.id === selectedFindingId);
      card.addEventListener('click', () => {
        selectedFindingId = f.id;
        lastExportedPreview = null;
        renderFindingsList();
        void renderFindingDetail();
      });
      wrap.appendChild(card);
    }
  }

  async function loadSourceFor(file, line) {
    const key = `${file}:${line || 1}`;
    if (sourceCache.has(key)) return sourceCache.get(key);
    try {
      const data = await api(`/api/source?file=${encodeURIComponent(file)}&line=${encodeURIComponent(line || 1)}`);
      sourceCache.set(key, data);
      return data;
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async function renderFindingDetail() {
    const pane = document.getElementById('finding-detail');
    if (!pane || !state) return;
    const f = (state.findings || []).find(item => item.id === selectedFindingId);
    pane.textContent = '';
    if (!f) {
      pane.appendChild(el('div', 'empty-state', 'Select a finding to inspect details.'));
      return;
    }

    // Header
    const head = el('div', 'finding-head');
    const sev = f.effectiveSeverity || f.severity || 'info';
    head.appendChild(el('span', `sev sev-${sev}`, sev));
    if (f.assertedSeverity && f.assertedSeverity !== sev) {
      head.appendChild(el('span', 'muted', `(asserted ${f.assertedSeverity}, capped by ${f.provenance})`));
    }
    head.appendChild(el('span', `prov prov-${f.provenance}`, PROVENANCE_LABELS[f.provenance] || f.provenance));
    head.appendChild(el('span', 'smoke-badge', `🔥 smoke ${f.smoke || 1}`));
    head.appendChild(el('span', 'muted', `${f.id} · ${f.vulnClass || 'general'}`));
    pane.appendChild(head);

    pane.appendChild(el('h2', '', f.title));

    // Provenance ladder
    const ladder = el('div', 'ladder');
    const idx = PROVENANCE_STEPS.indexOf(f.provenance);
    for (let i = 0; i < PROVENANCE_STEPS.length; i++) {
      const step = PROVENANCE_STEPS[i];
      const chip = el('span', `ladder-step${idx >= i ? ' is-reached' : ''}`, PROVENANCE_LABELS[step]);
      ladder.appendChild(chip);
    }
    pane.appendChild(ladder);

    // Summary / impact / recommendation / refutation
    if (f.summary) pane.appendChild(el('div', '', f.summary));
    if (f.impact) {
      const imp = el('div', '');
      imp.appendChild(el('strong', '', 'Impact: '));
      imp.appendChild(document.createTextNode(f.impact));
      pane.appendChild(imp);
    }
    if (f.recommendation) {
      const rec = el('div', '');
      rec.appendChild(el('strong', '', 'Recommendation: '));
      rec.appendChild(document.createTextNode(f.recommendation));
      pane.appendChild(rec);
    }
    if (f.refutationReason) {
      const ref = el('div', 'muted', `Refutation reason: ${f.refutationReason}`);
      pane.appendChild(ref);
    }

    // Enclosing symbol + Solidity source viewer
    if (f.file) {
      const srcSec = el('div', 'detail-section');
      const symParts = [];
      if (f.enclosing?.contractName) symParts.push(f.enclosing.contractName);
      if (f.enclosing?.functionName) symParts.push(`${f.enclosing.functionName}()`);
      const mods = (f.enclosing?.modifiers || []).length ? ` [${f.enclosing.modifiers.join(', ')}]` : '';
      srcSec.appendChild(el('h3', '', `Source Context · ${f.file}:${f.line || 1}${symParts.length ? ` · ${symParts.join('.')}${mods}` : ''}`));
      const codeBox = el('div', 'code-box');
      codeBox.appendChild(el('div', 'empty-state', 'Loading source…'));
      srcSec.appendChild(codeBox);
      pane.appendChild(srcSec);

      loadSourceFor(f.file, f.line || 1).then(src => {
        if (selectedFindingId !== f.id) return;
        codeBox.textContent = '';
        if (!src?.ok) {
          codeBox.appendChild(el('div', 'empty-state', src?.error || 'Source unavailable.'));
          return;
        }
        for (const row of src.lines) {
          const lineEl = el('div', `code-line${row.line === src.targetLine ? ' is-target' : ''}`);
          lineEl.appendChild(el('span', 'code-ln', row.line));
          lineEl.appendChild(el('span', '', row.text));
          codeBox.appendChild(lineEl);
        }
      });
    }

    // Deterministic Cite-Check tester
    const citeSec = el('div', 'detail-section');
    citeSec.appendChild(el('h3', '', 'Deterministic Guard Cite-Check (Comment/String-Stripped)'));
    if (f.citeCheck) {
      citeSec.appendChild(
        el(
          'div',
          'muted',
          `Last check: ${f.citeCheck.verified ? 'VERIFIED' : 'NOT VERIFIED'} — ${f.citeCheck.reason || ''}`,
        ),
      );
    }
    const citeForm = el('div', 'inline-form');
    const guardInput = el('input', 'input');
    guardInput.type = 'text';
    guardInput.placeholder = 'Claimed guard/modifier (e.g. onlyOwner or require(msg.sender == ...))';
    guardInput.value = f.citeCheck?.claimedGuard || '';
    const citeBtn = el('button', 'btn btn-secondary', 'Run Cite-Check');
    citeBtn.type = 'button';
    citeBtn.addEventListener('click', async () => {
      if (!f.file) {
        showToast('Finding has no file path to cite-check.', 'error');
        return;
      }
      citeBtn.disabled = true;
      try {
        const res = await api('/api/cite-check', {
          method: 'POST',
          body: { findingId: f.id, expectedRowVersion: f.rowVersion, file: f.file, line: f.line || 1, claimedGuard: guardInput.value.trim() },
        });
        state.findings = res.findings;
        showToast(res.result.reason || 'Cite-check complete.');
        render();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        citeBtn.disabled = false;
      }
    });
    citeForm.appendChild(guardInput);
    citeForm.appendChild(citeBtn);
    citeSec.appendChild(citeForm);
    pane.appendChild(citeSec);

    // Fork-only PoC Runner + Ask OMP to build PoC
    const pocSec = el('div', 'detail-section');
    pocSec.appendChild(el('h3', '', 'Fork-Only Foundry PoC Proof Gate'));
    if (f.poc) {
      pocSec.appendChild(
        el(
          'div',
          'muted',
          `Last PoC: ${f.poc.passed ? 'PASSED (poc-proven)' : `failed (exit ${f.poc.exitCode})`} · ${f.poc.command || ''}`,
        ),
      );
    }
    const pocForm = el('div', 'inline-form');
    const testPathIn = el('input', 'input');
    testPathIn.placeholder = 'test/Exploit.t.sol';
    testPathIn.value = f.poc?.testPath || '';
    const testNameIn = el('input', 'input');
    testNameIn.placeholder = 'test_exploit';
    testNameIn.value = f.poc?.testName || '';
    const runPocBtn = el('button', 'btn btn-primary', 'Run Fork PoC');
    runPocBtn.type = 'button';
    runPocBtn.addEventListener('click', async () => {
      runPocBtn.disabled = true;
      try {
        const res = await api('/api/run-poc', {
          method: 'POST',
          body: { findingId: f.id, testPath: testPathIn.value.trim(), testName: testNameIn.value.trim() },
        });
        state.findings = res.findings;
        showToast(res.result.passed ? 'PoC PASSED — promoted to poc-proven!' : (res.result.error || 'PoC did not pass.'), res.result.passed ? 'info' : 'error');
        render();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        runPocBtn.disabled = false;
      }
    });
    const askPocBtn = el('button', 'btn btn-ghost', 'Ask OMP to Build PoC');
    askPocBtn.type = 'button';
    askPocBtn.addEventListener('click', () => void dispatchPrompt('poc', f.id));
    pocForm.appendChild(testPathIn);
    pocForm.appendChild(testNameIn);
    pocForm.appendChild(runPocBtn);
    pocForm.appendChild(askPocBtn);
    pocSec.appendChild(pocForm);
    pane.appendChild(pocSec);

    // Human Triage + Bounty Export
    const actSec = el('div', 'detail-section');
    actSec.appendChild(el('h3', '', 'Triage & Bounty Report Draft Export'));
    const actRow = el('div', 'inline-form');
    for (const [fmt, label] of [
      ['immunefi', 'Export Immunefi'],
      ['code4rena', 'Export C4 / Sherlock'],
      ['generic', 'Export Generic'],
    ]) {
      const b = el('button', 'btn btn-secondary btn-sm', label);
      b.type = 'button';
      b.addEventListener('click', async () => {
        try {
          const res = await api('/api/export', { method: 'POST', body: { findingId: f.id, format: fmt } });
          state.reports = res.reports || state.reports;
          lastExportedPreview = { relPath: res.relPath, markdown: res.markdown };
          showToast(`Exported ${res.relPath}`);
          renderTopbar();
          void renderFindingDetail();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
      actRow.appendChild(b);
    }
    const refuteBtn = el('button', 'btn btn-danger btn-sm', f.provenance === 'refuted' ? 'Re-open (Survived)' : 'Mark Refuted');
    refuteBtn.type = 'button';
    refuteBtn.addEventListener('click', async () => {
      try {
        const nextProv = f.provenance === 'refuted' ? 'survived' : 'refuted';
        const triage = {id:f.id,expectedRowVersion:f.rowVersion,provenance:nextProv};
        if (nextProv === 'survived') {
          const reason = window.prompt('Why should this finding be reopened?');
          if (reason === null) return;
          const evidence = window.prompt('Reference to the new evidence (file:line or audit artifact ID):');
          if (evidence === null) return;
          if (!reason.trim() || !evidence.trim()) {showToast('Both a reason and new evidence are required.','error'); return;}
          triage.reopenReason = reason.trim();
          triage.reopenEvidence = evidence.trim();
        } else {
          const reason = window.prompt('Refutation reason:',f.refutationReason || '');
          if (reason === null) return;
          triage.refutationReason = reason.trim() || 'Marked refuted in War Room';
        }
        const res = await api('/api/finding/status', {method:'POST',body:triage});
        state.findings = res.findings;
        showToast(res.finding.id + ' → ' + res.finding.provenance);
        render();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    actRow.appendChild(refuteBtn);
    actSec.appendChild(actRow);

    if (lastExportedPreview) {
      const previewHead = el('div', 'card-head');
      previewHead.appendChild(el('span', 'muted', lastExportedPreview.relPath));
      const copyBtn = el('button', 'btn btn-ghost btn-sm', 'Copy Markdown');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(lastExportedPreview.markdown);
          showToast('Copied report draft to clipboard.');
        } catch {
          showToast('Clipboard copy failed.', 'error');
        }
      });
      previewHead.appendChild(copyBtn);
      actSec.appendChild(previewHead);
      actSec.appendChild(el('pre', 'markdown-pre', lastExportedPreview.markdown));
    }

    pane.appendChild(actSec);
  }

  function renderScopeView() {
    if (!state) return;
    // SSE updates may arrive while a person edits. Never replace their draft,
    // nor silently retarget its approval to a later proposal revision.
    if (!scopeDirty) {
      scopeDraftBase = {scope:state.scope || {}, revision:state.scopeRevision};
      const scope = state.scope || {};
      document.getElementById('scope-include').value = (scope.include || []).join(', ');
      document.getElementById('scope-exclude').value = (scope.exclude || []).join(', ');
      document.getElementById('scope-fork-url').value = scope.forkUrl || '';
      document.getElementById('scope-fork-block').value = scope.forkBlock ?? '';
      document.getElementById('scope-chain-id').value = scope.chainId ?? '';
    }
    window.ompAuditStaticPanel.render(document.getElementById('static-analysis'), state, {
      run: async body => (await api('/api/static/run', {method:'POST',body})).result,
      register: async body => (await api('/api/static/artifacts', {method:'POST',body})).result,
      refresh: refreshState, notify: (msg,failed) => showToast(msg, failed ? 'error' : 'info'),
    });
    const toolsWrap = document.getElementById('tools-detail');
    toolsWrap.textContent = '';
    const tools = state.tools || {};
    for (const name of ['forge', 'slither', 'echidna', 'medusa']) {
      const info = tools[name] || {};
      const row = el('div', 'tool-row');
      const left = el('div', '');
      left.appendChild(el('strong', '', name));
      left.appendChild(el('div', 'muted', info.available ? (info.version || info.path) : 'Not installed / not in PATH'));
      row.appendChild(left);
      row.appendChild(el('span', `tool-chip${info.available ? ' is-ok' : ''}`, info.available ? 'ready' : 'missing'));
      toolsWrap.appendChild(row);
    }
  }

  async function renderReportsView() {
    const listWrap = document.getElementById('reports-list');
    const previewWrap = document.getElementById('report-preview');
    if (!listWrap || !previewWrap || !state) return;
    const reports = state.reports || [];
    listWrap.textContent = '';
    if (!reports.length) {
      listWrap.appendChild(el('div', 'empty-state', 'No saved reports yet.'));
      previewWrap.textContent = '';
      previewWrap.appendChild(el('div', 'empty-state', 'Export any finding from the Findings tab to generate a redacted draft.'));
      return;
    }
    if (!selectedReportName || !reports.some(r => r.name === selectedReportName)) {
      selectedReportName = reports[0].name;
    }
    for (const r of reports) {
      const card = el('button', `finding-card${r.name === selectedReportName ? ' is-selected' : ''}`);
      card.type = 'button';
      card.appendChild(el('div', 'finding-title', r.name));
      card.appendChild(el('div', 'finding-meta', `${r.size} bytes · ${r.updatedAt ? new Date(r.updatedAt).toLocaleString() : ''}`));
      card.addEventListener('click', () => {
        selectedReportName = r.name;
        void renderReportsView();
      });
      listWrap.appendChild(card);
    }

    try {
      const data = await api(`/api/report?name=${encodeURIComponent(selectedReportName)}`);
      previewWrap.textContent = '';
      const head = el('div', 'card-head');
      head.appendChild(el('h2', '', data.name));
      const copyBtn = el('button', 'btn btn-secondary btn-sm', 'Copy Markdown');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', async () => {
        await navigator.clipboard.writeText(data.markdown);
        showToast(`Copied ${data.name} to clipboard.`);
      });
      head.appendChild(copyBtn);
      previewWrap.appendChild(head);
      previewWrap.appendChild(el('pre', 'markdown-pre', data.markdown));
    } catch (err) {
      previewWrap.textContent = '';
      previewWrap.appendChild(el('div', 'empty-state', err.message));
    }
  }

  function renderReadiness(recon) {
    const label=document.getElementById('recon-readiness');
    if (label) {
      label.textContent=recon ? 'Recon: '+recon.state : 'Recon: unavailable';
      label.title=recon?.reasons?.join('\n') || '';
    }
    const awaiting = state?.huntStatus?.state === 'awaiting_gap_closure';
    document.querySelectorAll('[data-prompt="vibe-hunt"]').forEach(b => {
      b.disabled = recon?.state !== 'ready';
      b.textContent = awaiting ? 'Continue gap closure' : 'Run in OMP';
    });
  }

  function renderHunt() {
    const card = document.getElementById('hunt-card');
    const body = document.getElementById('hunt-status-body');
    const badge = document.getElementById('hunt-state-badge');
    const cancel = document.getElementById('btn-cancel-hunt');
    if (!card || !body) return;
    const hunt = state?.huntStatus;
    if (!hunt || !hunt.state || hunt.state === 'none') {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    if (badge) badge.textContent = hunt.state;
    if (cancel) cancel.hidden = ['complete', 'cancelled'].includes(hunt.state);
    body.textContent = '';
    const head = el('div', 'hunt-summary');
    head.appendChild(el('strong', '', `Run ${hunt.runId || '—'}`));
    head.appendChild(el('span', 'muted', ` snapshot ${hunt.snapshotId || '—'}`));
    if (hunt.reasons?.length) head.appendChild(el('span', 'muted', ` ${hunt.reasons.join(' ')}`));
    body.appendChild(head);
    const lanesWrap = el('div', 'hunt-lanes');
    for (const lane of hunt.lanes || []) {
      const row = el('div', 'hunt-lane-row');
      const reviewed = lane.reviewedCounts || {};
      const assigned = lane.assignedCounts || {};
      row.appendChild(el('span', 'hunt-lane-title', `${lane.id} · ${lane.status}`));
      row.appendChild(el('span', 'muted',
        `${reviewed.files || 0}/${assigned.files || 0} files · ` +
        `${reviewed.components || 0}/${assigned.components || 0} components · ` +
        `${reviewed.entryPoints || 0}/${assigned.entryPoints || 0} entry points` +
        (lane.coverageGapsCount ? ` · ${lane.coverageGapsCount} gap(s)` : '')));
      lanesWrap.appendChild(row);
    }
    body.appendChild(lanesWrap);
    const gaps = hunt.gaps || {};
    const gapTotal = ['componentIds', 'entryPointIds', 'invariantIds', 'unknownIds', 'files', 'staticObservationIds', 'priorCoverageGaps']
      .reduce((total, key) => total + (Array.isArray(gaps[key]) ? gaps[key].length : 0), 0);
    body.appendChild(el('div', 'muted', `Remaining gaps: ${gapTotal}`));
  }

  function render() {
    if (!state) return;
    renderTopbar();
    renderReadiness(state.reconStatus);
    renderHunt();
    document.querySelectorAll('[id^="btn-run-slither-"]').forEach(b => { b.disabled = state.scopeStatus !== 'confirmed'; });
    if (activeView === 'overview') {
      renderKpis();
      renderActivity();
      renderOverviewFindings();
    } else if (activeView === 'findings') {
      renderFindingsList();
      void renderFindingDetail();
    } else if (activeView === 'scope') {
      renderScopeView();
    } else if (activeView === 'reports') {
      void renderReportsView();
    }
  }

  async function runSlitherAction(btn) {
    if (btn) btn.disabled = true;
    showToast('Running scoped Slither static analysis…');
    try {
      const res = await api('/api/slither', { method: 'POST', body: {} });
      await refreshState();
      showToast(`Slither finished: ${res.inScopeLeads} in-scope (${res.created} new, ${res.updated} corroborated).`);
      render();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function dispatchPrompt(kind, findingId = null) {
    try {
      await api('/api/prompt', { method: 'POST', body: { kind, findingId } });
      showToast(`Dispatched "${kind}" playbook to active OMP chat.`);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // Event bindings
  document.querySelectorAll('.tab').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  document.querySelectorAll('[data-prompt]').forEach(btn => {
    btn.addEventListener('click', () => void dispatchPrompt(btn.dataset.prompt));
  });
  document.getElementById('btn-view-all-findings')?.addEventListener('click', () => switchView('findings'));
  document.getElementById('btn-refresh')?.addEventListener('click', () => void refreshState(false));
  document.getElementById('btn-refresh-tools')?.addEventListener('click', () => void refreshState(true));
  document.getElementById('btn-run-slither-overview')?.addEventListener('click', e => void runSlitherAction(e.currentTarget));
  document.getElementById('btn-run-slither-findings')?.addEventListener('click', e => void runSlitherAction(e.currentTarget));
  document.getElementById('btn-run-slither-scope')?.addEventListener('click', e => void runSlitherAction(e.currentTarget));
  document.getElementById('btn-cancel-hunt')?.addEventListener('click', async () => {
    try {
      await api('/api/hunt/cancel', { method: 'POST', body: {} });
      await refreshState();
      showToast('Hunt cancelled.');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-popout')?.addEventListener('click', async () => {
    try {
      await api('/api/open-external', { method: 'POST', body: {} });
      showToast('Opened War Room in system browser.');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-stop')?.addEventListener('click', async () => {
    try {
      await api('/api/stop', { method: 'POST', body: {} });
      setSseStatus(false, 'Stopped');
      showToast('War Room server stopped.');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  for (const id of ['filter-search', 'filter-severity', 'filter-provenance']) {
    document.getElementById(id)?.addEventListener('input', () => {
      renderFindingsList();
      void renderFindingDetail();
    });
  }

  document.getElementById('scope-form')?.addEventListener('input', () => { scopeDirty = true; });
  document.getElementById('btn-reload-scope')?.addEventListener('click', async () => {
    if (scopeDirty && !window.confirm('Discard your unsaved scope draft and load the latest proposal?')) return;
    scopeDirty = false;
    await refreshState();
  });
  document.getElementById('scope-form')?.addEventListener('submit', async e => {
    e.preventDefault();
    const include = document.getElementById('scope-include').value.split(',').map(s => s.trim()).filter(Boolean);
    const exclude = document.getElementById('scope-exclude').value.split(',').map(s => s.trim()).filter(Boolean);
    const forkUrl = document.getElementById('scope-fork-url').value.trim();
    const forkBlockRaw = document.getElementById('scope-fork-block').value.trim();
    const chainIdRaw = document.getElementById('scope-chain-id').value.trim();
    try {
      const res = await api('/api/scope', {
        method: 'POST',
        body: {expectedScopeRevision: scopeDraftBase?.revision, scope: {
          ...(scopeDraftBase?.scope || {}), include,
          exclude,
          forkUrl,
          forkBlock: forkBlockRaw ? Number.parseInt(forkBlockRaw, 10) : null,
          chainId: chainIdRaw ? Number.parseInt(chainIdRaw, 10) : null,
        }},
      });
      scopeDirty = false;
      await refreshState();
      showToast('Scope saved: ' + res.scopeStatus + '.');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Boot
  void refreshState(false);
  connectSse();
})();
