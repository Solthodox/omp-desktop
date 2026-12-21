/* Shared, DOM-only static analysis panel. Report data is text, never markup. */
(function () {
  function node(tag, text) {
    const item = document.createElement(tag);
    if (text !== undefined) item.textContent = String(text);
    return item;
  }
  const controlsByHost = new WeakMap();
  function render(host, state, actions) {
    let parts = controlsByHost.get(host);
    if (!parts || parts.cwd !== state.cwd) {
      const summary = node('div'), controls = node('div');
      parts = {cwd:state.cwd, summary, ...createControls(controls)};
      controlsByHost.set(host,parts);
      host.replaceChildren(summary,controls);
    }
    parts.update(state,actions);
    const summary = parts.summary;
    summary.replaceChildren();
    summary.append(node('h4', 'Static analysis'));
    summary.append(node('p', 'Scope: ' + (state.scopeStatus || 'missing') +
      (state.scopeApproval?.approvedBy ? ' · Approved by ' + state.scopeApproval.approvedBy : '')));
    const view = state.staticAnalysis || {};
    const current = batch => state.scopeStatus === 'confirmed' && !state.reconStatus?.sourceIncomplete && batch && batch.scopeRevision === state.scopeRevision &&
      batch.sourceRevision === state.reconStatus?.sourceRevision;
    const batches = Array.isArray(view.batches) ? view.batches : [];
    // Attempts without committed observations must not replace a committed result.
    const committed = batches.filter(b => current(b) && b.committedGeneration != null && ['success','partial'].includes(b.status))
      .sort((a,b) => b.runSeq - a.runSeq);
    for (const engine of ['slither','aderyn']) {
      const batch = [view.latest, ...committed].find(b => b?.engines?.some(row => row.engine === engine && ['success','partial'].includes(row.status)));
      const row = batch?.engines?.find(r => r.engine === engine);
      const group = node('div');
      group.append(node('strong', engine === 'slither' ? 'Slither · local runner' : 'Aderyn · JSON import only (0.6.8)'));
      if (row) {
        const eligible = Array.isArray(row.eligibleFiles) ? row.eligibleFiles.length : 'unknown';
        const checked = Array.isArray(row.checkedFiles) ? row.checkedFiles.length : 'unknown';
        group.append(node('p', [row.status, current(batch) ? 'current revision' : 'historical revision',
          'version ' + (row.toolVersion || 'unknown'), 'pin ' + (row.pin || 'none'), eligible + ' eligible', checked + ' checked',
          'coverage ' + (row.coverage || 'unknown')].join(' · ')));
        const details = node('details');
        details.append(node('summary', 'Receipt ' + (row.receiptId || batch.runId)), node('pre', JSON.stringify(row, null, 2)));
        group.append(details);
      } else {
        group.append(node('p', 'No committed receipt · coverage unknown'));
      }
      const last = batches.find(b => b.engines?.some(r => r.engine === engine));
      const lastRow = last?.engines.find(r => r.engine === engine);
      if (lastRow && last.runId !== batch?.runId) {
        group.append(node('p', 'Last attempt (' + (current(last) ? 'current inputs' : 'historical inputs') + '): ' +
          lastRow.status + (lastRow.error ? ' · ' + lastRow.error : '')));
      }
      summary.append(group);
    }
    if (view.attempt) {
      const details = node('details');
      details.append(node('summary', 'Latest attempt (' + (current(view.attempt) ? 'current' : 'historical') + '): ' + view.attempt.status + ' · ' + view.attempt.runId),
        node('pre', JSON.stringify(view.attempt, null, 2)));
      summary.append(details);
    }
  }

  function createControls(host) {
    const slither = node('button','Run Slither'), upload = node('button','Import selected Aderyn JSON');
    for (const button of [slither,upload]) {
      button.type='button'; button.className='audit-btn btn btn-secondary';
    }
    const input = node('input');
    input.type='file'; input.accept='.json,application/json';
    input.setAttribute('aria-label','Select an Aderyn 0.6.8 JSON report');
    const attest = node('input'); attest.type='checkbox';
    const label = node('label');
    label.append(attest,document.createTextNode(' I verified the selected report was generated with Aderyn 0.6.8 against the exact inputs below.'));
    const inputs = node('details'), binding = node('pre'), recheck = node('p');
    recheck.setAttribute('role','status');
    inputs.append(node('summary','Review scope, source revision and file-manifest digest'),binding);
    host.append(slither,node('h5','Import an Aderyn report'),input,inputs,label,upload,recheck);
    host.append(node('p','Leave the box unchecked for a historical import. Even a human-attested report does not prove coverage or promote findings.'));
    let context, busy=false;
    function sync() {
      const enabled = Boolean(context?.enabled && !busy);
      const selected = Boolean(input.files?.length);
      slither.disabled = input.disabled = !enabled;
      upload.disabled = !enabled || !selected;
      attest.disabled = upload.disabled || !context.manifestDigest;
    }
    function update(state,actions) {
      const rev = {expectedScopeRevision:state.scopeRevision, expectedSourceRevision:state.reconStatus?.sourceRevision};
      const enabled = state.scopeStatus === 'confirmed' && !!rev.expectedSourceRevision && !state.reconStatus?.sourceIncomplete;
      const manifestDigest = state.reconStatus?.manifestDigest;
      const key = JSON.stringify([enabled,rev,manifestDigest]);
      if (context && key !== context.key && input.files?.length) {
        attest.checked=false;
        recheck.textContent='Scope or source inputs changed. Review the new inputs before attesting; the selected file is retained.';
      }
      context={rev,enabled,manifestDigest,actions,key};
      binding.textContent = ['Workspace: '+state.cwd,'Scope: '+(rev.expectedScopeRevision || 'unapproved'),
        'Source: '+(rev.expectedSourceRevision || 'unknown'),'Manifest: '+(manifestDigest || 'unknown')].join('\n');
      sync();
    }
    async function submit(engine,file) {
      if (busy || !context?.enabled) return;
      const {rev,manifestDigest,actions:{run,register,refresh,notify}} = context;
      const attestation = file && attest.checked ? {...rev,manifestDigest,confirmedByHuman:true} : null;
      busy=true; sync();
      let message, failed=false;
      try {
        const args = {...rev,engines:[engine],requestId:window.crypto.randomUUID()};
        if (file) {
          if (file.size > 2 * 1024 * 1024) throw new Error('Choose a report no larger than 2 MiB.');
          const artifact = await register({reportText:await file.text(),...(attestation ? {attestation} : {})});
          if (!artifact.artifactId) throw new Error('No artifact receipt returned.');
          args.reportArtifactId=artifact.artifactId;
        }
        const batch = await run(args);
        const reason = batch.engines?.find(r => r.engine === engine)?.error || batch.error;
        message = engine + ': ' + batch.status + (reason ? ' · ' + reason : '');
        failed = !['success','partial'].includes(batch.status);
        if (file && input.files?.[0] === file && !failed) {
          input.value=''; attest.checked=false; recheck.textContent='';
        }
      } catch (err) { failed=true; message=err.message; }
      finally {
        try { await refresh(); }
        finally { busy=false; sync(); notify(message,failed); }
      }
    }
    slither.addEventListener('click',() => void submit('slither'));
    upload.addEventListener('click',() => {const file=input.files?.[0]; if (file) void submit('aderyn',file);});
    input.addEventListener('change',() => {attest.checked=false; recheck.textContent=''; sync();});
    return {update};
  }
  window.ompAuditStaticPanel = Object.freeze({render});
})();
