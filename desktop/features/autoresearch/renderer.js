window.createAutoresearchView = function ({ read, control, openFile, onSummary }) {
  const panel = document.getElementById('autoresearch-panel');
  const status = panel.querySelector('[role=status]');
  const experiments = panel.querySelector('select');
  const experimentsField = panel.querySelector('.research-experiment-field');
  const experimentsPrevious = panel.querySelector('[data-experiments-previous]');
  const experimentsMore = panel.querySelector('[data-experiments-more]');
  const summary = panel.querySelector('.research-summary');
  const overview = panel.querySelector('.research-overview');
  const trendWrap = panel.querySelector('.research-trend-wrap');
  const trend = panel.querySelector('.research-trend');
  const reader = panel.querySelector('.research-reader');
  const list = panel.querySelector('ol');
  const detail = panel.querySelector('article');
  const back = panel.querySelector('[data-back]');
  const pagination = panel.querySelector('.research-pagination');
  const previous = panel.querySelector('[data-previous]');
  const more = panel.querySelector('[data-more]');
  const startButton = panel.querySelector('[data-start]');
  const startLabel = panel.querySelector('[data-start-label]');
  const stopButton = panel.querySelector('[data-stop]');
  const refreshButton = panel.querySelector('[data-refresh]');
  const state = { enabled: false, busy: false, starting: false, stopping: false };
  let queuedQuery, reading = false, benchmarkRunning = false;
  let loading = false, diffLayout = 'Unified', pageOffset = 0, experimentOffset = 0;
  let scope, revision = 0, experimentId, runId, focusListRun, timer, visible = false;

  const node = (tag, value = '', className = '') => {
    const el = document.createElement(tag);
    if (value) el.textContent = value;
    if (className) el.className = className;
    return el;
  };
  const outcome = run => run.status || (run.abandoned_at ? 'Interrupted' : run.completed_at ? 'Awaiting evaluation' :
    benchmarkRunning ? 'Running' : 'Run state unconfirmed — reconnect to inspect');
  const metric = run => run.metric ?? run.parsed_primary;
  const metricText = value => value === undefined || value === null || value === '' ? '—' : String(value);
  const setStatus = (message, tone = '') => {
    status.textContent = message;
    status.dataset.tone = tone;
    if (tone) panel.dataset.status = tone;
    else delete panel.dataset.status;
  };
  const setPanelVisibility = ({ hasExperiment = false, hasRuns = false, hasDetail = false } = {}) => {
    experimentsField.hidden = !hasExperiment;
    experiments.disabled = !hasExperiment;
    overview.hidden = !hasExperiment;
    reader.hidden = !hasRuns;
    pagination.hidden = !hasRuns;
    if (!hasDetail) detail.replaceChildren();
    if (!hasDetail) reading = false;
    if (!hasRuns) {
      list.replaceChildren();
      detail.replaceChildren();
    }
    if (!reading) delete panel.dataset.reading;
  };
  const updateButtons = () => {
    const active = state.enabled || state.starting || state.stopping;
    panel.dataset.state = state.starting || state.stopping ? 'pending' : state.enabled ? 'active' : 'inactive';
    panel.setAttribute('aria-busy', String(Boolean(state.busy)));
    startButton.hidden = state.enabled && !state.starting;
    startButton.disabled = state.busy;
    startLabel.textContent = state.starting ? 'Starting…' : state.enabled ? 'Start new run' : 'Start autoresearch';
    stopButton.hidden = !state.enabled || state.starting;
    stopButton.disabled = state.busy || !state.enabled;
    stopButton.querySelector('span').textContent = state.stopping ? 'Stopping…' : 'Stop';
    refreshButton.disabled = state.busy;
    // Keep the status message useful while an explicit control call is pending.
    if (state.starting && !status.textContent) setStatus('Starting autoresearch…');
    if (state.stopping) setStatus('Stopping autoresearch…');
  };

  function render(exp, rawRuns, meta) {
    const runs = window.ompResearchJournal.summarize(rawRuns, exp?.direction, meta.segmentMetrics);
    const latest = window.ompResearchJournal.summarize(
      meta.latestRun ? [meta.latestRun] : [], exp?.direction, meta.segmentMetrics,
    ).at(-1) || runs.at(-1);
    onSummary?.(exp || null, latest || null);

    experiments.replaceChildren(...meta.experiments.map(item => {
      const option = node('option', `${item.name} · ${item.branch || 'No branch'}`);
      option.value = String(item.id);
      return option;
    }));
    experiments.value = experimentId === undefined ? '' : String(experimentId);

    const hasExperiment = Boolean(exp);
    const hasRuns = runs.length > 0;
    setPanelVisibility({ hasExperiment, hasRuns, hasDetail: Boolean(meta.hasDetail) });

    if (!hasExperiment) {
      summary.textContent = '';
      trend.replaceChildren();
      trendWrap.hidden = true;
      setStatus('No experiments recorded for this project.');
      return;
    }

    const unit = exp.metric_unit || 'unitless';
    const limit = exp.max_iterations ? ` · Limit ${exp.max_iterations}` : '';
    summary.textContent = [
      exp.goal || exp.name,
      `${exp.primary_metric || 'metric'} (${unit}, ${exp.direction || 'direction'} is better)${limit}`,
      exp.notes || '',
    ].filter(Boolean).join('\n');
    renderTrend(runs);
    renderList(runs);
    if (!hasRuns) {
      detail.replaceChildren(node('div', 'No iterations recorded yet. OMP will add them as the experiment runs.', 'research-empty-detail'));
    }

    const branch = exp.branch || 'No branch';
    const historical = exp.branch && exp.branch !== meta.branch ? ' · Historical branch' : '';
    const branchText = [branch + historical];
    if (hasRuns) branchText.push(`${rawRuns.length} iteration${rawRuns.length === 1 ? '' : 's'} on this page`);
    setStatus(branchText.join(' · '));
  }

  function renderTrend(runs) {
    trend.replaceChildren();
    const points = runs.filter(run => Number.isFinite(metric(run)));
    if (!runs.length) {
      trendWrap.hidden = true;
      return;
    }
    trendWrap.hidden = false;
    for (const run of runs) {
      const point = node('button', `${run.segment}: #${run.id} ${metricText(metric(run))}`, 'research-trend-point');
      point.type = 'button';
      point.title = `Baseline ${metricText(run.baseline)} · Best retained ${metricText(run.best)} · Improvement ${metricText(run.improvement)}`;
      point.setAttribute('aria-pressed', String(runId === run.id));
      point.onclick = () => selectRun(run.id);
      trend.append(point);
    }
    if (!points.length) return;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 300 90');
    svg.setAttribute('aria-label', 'Metrics by iteration');
    const values = points.map(metric), min = Math.min(...values), range = Math.max(...values) - min || 1;
    const groups = new Map();
    points.forEach((run, index) => {
      const x = 8 + index * 284 / Math.max(1, points.length - 1);
      const y = 80 - (metric(run) - min) * 70 / range;
      if (!groups.has(run.segment)) groups.set(run.segment, []);
      groups.get(run.segment).push(`${x},${y}`);
      const circle = document.createElementNS(svg.namespaceURI, 'circle');
      circle.setAttribute('cx', x);
      circle.setAttribute('cy', y);
      circle.setAttribute('r', '4');
      circle.setAttribute('tabindex', '0');
      circle.setAttribute('role', 'button');
      circle.setAttribute('aria-label', `Iteration ${run.id}: ${metric(run)}`);
      circle.setAttribute('aria-pressed', String(runId === run.id));
      const select = () => selectRun(run.id);
      circle.onclick = select;
      circle.onkeydown = event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(); }
      };
      svg.append(circle);
    });
    for (const coords of groups.values()) {
      const line = document.createElementNS(svg.namespaceURI, 'polyline');
      line.setAttribute('points', coords.join(' '));
      line.setAttribute('fill', 'none');
      line.setAttribute('stroke', 'currentColor');
      svg.prepend(line);
    }
    trend.prepend(svg);
  }

  function renderList(runs) {
    const scroll = list.scrollTop;
    list.replaceChildren();
    for (const run of runs) {
      const li = node('li');
      const button = node('button', '', 'research-run-button');
      button.type = 'button';
      button.dataset.run = String(run.id);
      button.setAttribute('aria-pressed', String(runId === run.id));
      const top = node('span', '', 'research-run-top');
      top.append(node('span', `#${run.id}`, 'research-run-id'), node('span', outcome(run), `research-run-status research-status-${String(outcome(run)).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`));
      const meta = node('span', `Segment ${run.segment} · ${metricText(metric(run))}`, 'research-run-meta');
      const description = node('span', run.description || 'No description recorded', 'research-run-description');
      button.append(top, meta, description);
      button.onclick = () => selectRun(run.id);
      li.append(button);
      list.append(li);
    }
    list.scrollTop = scroll;
  }

  function selectRun(id) {
    runId = id;
    focusListRun = undefined;
    reading = true;
    panel.dataset.reading = 'true';
    for (const button of list.querySelectorAll('[data-run]')) button.setAttribute('aria-pressed', String(button.dataset.run === String(id)));
    void refresh({ runId: id });
  }

  function renderDetail(result) {
    const run = result.detail;
    if (!run) return;
    const detailScroll = detail.scrollTop;
    const header = node('header', '', 'research-detail-head');
    const heading = node('h3', `Iteration ${run.id} · ${outcome(run)}`);
    const statusPill = node('span', outcome(run), `research-run-status research-status-${String(outcome(run)).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`);
    header.append(heading, statusPill);
    const description = node('p', run.description || 'No description recorded', 'research-detail-description');
    const meta = node('dl', '', 'research-detail-meta');
    const addMeta = (label, value) => {
      const term = node('dt', label);
      const def = node('dd', value);
      meta.append(term, def);
    };
    addMeta('Duration', `${run.duration_ms ?? '?'} ms`);
    addMeta('Exit', `${run.exit_code ?? '?'}${run.timed_out ? ' · Timed out' : ''}`);
    addMeta('Segment', String(run.segment));
    if (run.commit_hash) addMeta('Commit', String(run.commit_hash).slice(0, 12));
    const commandSection = node('section', '', 'research-detail-section');
    commandSection.append(node('h4', 'Command'), node('pre', run.command || '', 'research-command'));
    const reasoning = node('section', '', 'research-detail-section');
    reasoning.append(node('h4', 'Rationale'), node('p', run.justification || 'No rationale recorded.'));
    const warnings = [];
    if (run.flagged) warnings.push(node('p', `Flagged: ${run.flagged_reason || 'Review required'}`, 'research-warning'));
    if (run.scope_deviations_json) warnings.push(node('p', `Scope deviations: ${run.scope_deviations_json}`, 'research-warning'));
    const metricsSection = node('section', '', 'research-detail-section');
    metricsSection.append(node('h4', 'Metrics'), node('pre', run.metrics_json || run.parsed_metrics_json || 'No metrics recorded.', 'research-metrics'));
    const logSection = node('section', '', 'research-detail-section');
    const logText = result.log?.unavailable ? 'Log unavailable' : `${result.log?.text || ''}${result.log?.truncated ? '\nPreview truncated' : ''}`;
    logSection.append(node('h4', 'Log'), node('pre', logText || 'No log output recorded.', 'research-log'));
    const filesSection = node('section', '', 'research-detail-section');
    const files = [];
    try {
      const parsed = JSON.parse(run.modified_paths_json || '[]');
      if (Array.isArray(parsed)) files.push(...parsed.filter(item => typeof item === 'string'));
    } catch { /* An unreadable path list is simply not offered as file links. */ }
    if (files.length) {
      filesSection.append(node('h4', 'Changed files'));
      const fileList = node('div', '', 'research-file-links');
      for (const relative of files) {
        const button = node('button', `Open current file: ${relative}`, 'research-file-link');
        button.type = 'button';
        button.onclick = () => openFile(relative);
        fileList.append(button);
      }
      filesSection.append(fileList);
    }
    const diffSection = node('section', '', 'research-detail-section');
    diffSection.append(node('h4', 'Recorded diff'));
    if (result.patch) {
      const layout = node('select', '', 'research-diff-layout');
      layout.setAttribute('aria-label', 'Diff layout');
      for (const label of ['Unified', 'Split']) layout.append(node('option', label));
      const preview = node('pre', '', 'research-diff');
      const patch = window.ompDiffPreview.parsePatch(result.patch);
      const paint = () => {
        preview.replaceChildren();
        if (patch.metadata.length) preview.append(node('div', patch.metadata.join('\n'), 'diff-meta'));
        for (const hunk of patch.hunks) {
          preview.append(node('div', hunk.header, 'diff-hunk'));
          if (layout.value === 'Split') {
            for (const [old, next] of window.ompDiffPreview.splitRows(hunk.lines)) {
              const row = node('div', '', 'diff-split-row');
              row.append(node('span', `${old?.old ?? ''} ${old?.text ?? ''}`, `diff-cell diff-${old?.kind || 'blank'}`),
                node('span', `${next?.new ?? ''} ${next?.text ?? ''}`, `diff-cell diff-${next?.kind || 'blank'}`));
              preview.append(row);
            }
          } else {
            for (const line of hunk.lines) {
              const row = node('div', `${line.old ?? ''} ${line.new ?? ''} ${line.text}`, `diff-${line.kind}`);
              preview.append(row);
            }
          }
        }
        if (patch.truncated) preview.append(node('div', 'Diff preview truncated.', 'diff-limit'));
        else if (patch.binary) preview.append(node('div', 'Binary change. Text diff unavailable.', 'diff-limit'));
      };
      layout.value = diffLayout;
      layout.onchange = () => { diffLayout = layout.value; paint(); };
      paint();
      diffSection.append(layout, preview);
    } else {
      diffSection.append(node('p', 'No retained diff is available for this iteration.'));
    }
    detail.replaceChildren(header, description, meta);
    if (warnings.length) detail.append(...warnings);
    detail.append(commandSection, reasoning, metricsSection, logSection);
    if (files.length) detail.append(filesSection);
    detail.append(diffSection);
    detail.scrollTop = detailScroll;
  }

  async function refresh(query = {}) {
    if (!scope) return;
    if (loading) { queuedQuery = query; ++revision; return; }
    loading = true;
    const expected = ++revision;
    const focusedRun = list.contains(document.activeElement) ? document.activeElement.dataset.run : null;
    if (!list.children.length && !detail.childElementCount) setStatus('Loading autoresearch…', 'loading');
    panel.dataset.loading = 'true';
    try {
      if (query.offset !== undefined) pageOffset = query.offset;
      if (query.experimentOffset !== undefined) experimentOffset = query.experimentOffset;
      const result = await read({ ...scope, query: { offset: pageOffset, experimentOffset, ...(experimentId !== undefined && { experimentId }), ...query } });
      if (expected !== revision) return;
      if (result.status !== 'ok') {
        setStatus(result.message || 'History unavailable. Retry.', 'error');
        overview.hidden = true;
        reader.hidden = true;
        pagination.hidden = true;
        return;
      }
      const prior = experimentId;
      experimentId = result.experiment?.id;
      if (prior !== experimentId) runId = undefined;
      render(result.experiment, result.runs, {
        latestRun: result.latestRun, segmentMetrics: result.segmentMetrics,
        experiments: result.experiments, branch: result.branch, hasDetail: Boolean(result.detail),
      });

      experimentsPrevious.hidden = experimentOffset === 0;
      experimentsPrevious.onclick = () => void refresh({ experimentOffset: Math.max(0, experimentOffset - 100) });
      experimentsMore.hidden = result.nextExperimentOffset == null;
      experimentsMore.onclick = () => void refresh({ experimentOffset: result.nextExperimentOffset });

      if (focusedRun) list.querySelector(`[data-run="${focusedRun}"]`)?.focus({ preventScroll: true });
      previous.hidden = pageOffset === 0;
      previous.onclick = () => void refresh({ offset: Math.max(0, pageOffset - 100) });
      more.hidden = result.nextOffset == null;
      more.onclick = () => void refresh({ offset: result.nextOffset });

      if (result.detail) {
        if (reading) panel.dataset.reading = 'true';
        renderDetail(result);
      } else if (!runId) {
        detail.replaceChildren();
        reading = false;
        delete panel.dataset.reading;
      } else {
        detail.replaceChildren(node('div', 'Iteration details are unavailable. Select another iteration.', 'research-empty-detail'));
      }
      if (focusListRun !== undefined && !reading) {
        list.querySelector(`[data-run="${focusListRun}"]`)?.focus({ preventScroll: true });
        focusListRun = undefined;
      }
    } catch {
      if (expected === revision) setStatus('History read failed. Retry to recover.', 'error');
    } finally {
      loading = false;
      delete panel.dataset.loading;
      if (queuedQuery) { const next = queuedQuery; queuedQuery = undefined; void refresh(next); }
    }
  }

  experiments.onchange = () => {
    const next = Number(experiments.value);
    experimentId = Number.isFinite(next) ? next : undefined;
    runId = undefined;
    focusListRun = undefined;
    reading = false;
    delete panel.dataset.reading;
    pageOffset = 0;
    void refresh();
  };
  refreshButton.onclick = () => void refresh(reading && runId !== undefined ? { runId } : {});
  startButton.onclick = () => void control('start');
  stopButton.onclick = () => void control('stop');
  back.onclick = () => {
    reading = false;
    delete panel.dataset.reading;
    focusListRun = runId;
    list.querySelector('[aria-pressed=true]')?.focus({ preventScroll: true });
    requestAnimationFrame(() => list.querySelector(`[data-run="${focusListRun}"]`)?.focus({ preventScroll: true }));
  };
  list.onkeydown = event => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const buttons = [...list.querySelectorAll('button')];
    const index = buttons.indexOf(document.activeElement);
    if (index < 0) return;
    buttons[Math.max(0, Math.min(buttons.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
    event.preventDefault();
  };
  window.addEventListener('focus', () => { if (visible) void refresh(reading && runId !== undefined ? { runId } : {}); });
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !reading || !panel.dataset.reading) return;
    reading = false;
    delete panel.dataset.reading;
    focusListRun = runId;
    list.querySelector('[aria-pressed=true]')?.focus({ preventScroll: true });
  });

  const experimentTools = new Set(['init_experiment', 'run_experiment', 'log_experiment', 'update_notes']);
  function refreshCurrent() {
    if (!scope) return;
    void refresh(reading && runId !== undefined ? { runId } : {});
  }

  updateButtons();

  return {
    accept(update) {
      if (update.kind === 'tool' && experimentTools.has(update.name)) {
        if (update.name === 'run_experiment') benchmarkRunning = update.state === 'running';
        refreshCurrent();
      }
      if (['result', 'queue-ready'].includes(update.kind)) {
        benchmarkRunning = false;
        refreshCurrent();
      }
    },
    setScope(next, available) {
      benchmarkRunning = false;
      ++revision;
      queuedQuery = undefined;
      onSummary?.(null, null);
      scope = available ? next : null;
      experimentId = runId = undefined;
      focusListRun = undefined;
      reading = false;
      delete panel.dataset.reading;
      pageOffset = experimentOffset = 0;
      experiments.replaceChildren();
      experimentsField.hidden = true;
      experimentsPrevious.hidden = true;
      experimentsMore.hidden = true;
      trend.replaceChildren();
      trendWrap.hidden = true;
      summary.textContent = '';
      overview.hidden = true;
      reader.hidden = true;
      pagination.hidden = true;
      list.replaceChildren();
      detail.replaceChildren();
      if (scope) setStatus('');
      else setStatus('Select a project or saved chat to inspect autoresearch.');
      if (visible && scope) void refresh();
    },
    refresh: refreshCurrent,
    setState(next = {}) {
      Object.assign(state, {
        enabled: Boolean(next.enabled),
        busy: Boolean(next.busy),
        starting: Boolean(next.starting),
        stopping: Boolean(next.stopping),
      });
      updateButtons();
    },
    show() {
      visible = true;
      refreshCurrent();
      clearInterval(timer);
      timer = setInterval(refreshCurrent, 5000);
    },
    hide() { visible = false; clearInterval(timer); timer = undefined; },
  };
};
