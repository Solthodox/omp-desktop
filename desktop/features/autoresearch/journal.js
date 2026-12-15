(function (global) {
  'use strict';
  function summarize(runs, direction, recordedSegments = []) {
    const segments = new Map(recordedSegments.map(item => [item.segment, { baseline: item.baseline ?? undefined, best: (direction === 'higher' ? item.maximum : item.minimum) ?? undefined }]));
    return runs.map(run => {
      const metric = run.metric ?? run.parsed_primary;
      let segment = segments.get(run.segment);
      if (!segment) { segment = { baseline: undefined, best: undefined }; segments.set(run.segment, segment); }
      if (!run.flagged && run.status === 'keep' && Number.isFinite(metric) && segment.baseline === undefined) segment.baseline = metric;
      if (!run.flagged && run.status === 'keep' && Number.isFinite(metric) && (segment.best === undefined ||
        (direction === 'higher' ? metric > segment.best : metric < segment.best))) segment.best = metric;
      const improvement = !run.flagged && Number.isFinite(metric) && segment.baseline !== undefined ?
        (direction === 'higher' ? metric - segment.baseline : segment.baseline - metric) : undefined;
      return { ...run, improvement, baseline: segment.baseline, best: segment.best };
    });
  }
  const api = { summarize };
  if (typeof module !== 'undefined') module.exports = api;
  else global.ompResearchJournal = api;
})(globalThis);
