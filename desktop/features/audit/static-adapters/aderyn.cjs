'use strict';

const {observation} = require('./normalize.cjs');
const VERSION = '0.6.8', MAX_BYTES = 2 * 1024 * 1024;
const bad = () => { throw new Error('Unsupported or malformed Aderyn 0.6.8 JSON report.'); };
const integer = n => Number.isSafeInteger(n) && n >= 0;
function parseReport(raw, version) {
  if (version !== VERSION || typeof raw !== 'string' || Buffer.byteLength(raw)>MAX_BYTES) bad();
  let doc;
  try { doc=JSON.parse(raw); } catch { bad(); }
  // Historical wire format, not the internal Rust Report struct. Extra fields are not another dialect.
  // Reference: Cyfrin/aderyn tag aderyn-v0.6.8, reports/playground-json-report.json.
  const fields=new Set(['files_summary','files_details','issue_count','high_issues','low_issues','detectors_used']);
  if (!doc || Object.keys(doc).some(k=>!fields.has(k)) || !integer(doc.files_summary?.total_source_units) || !integer(doc.files_summary?.total_sloc)
    || !Array.isArray(doc.files_details?.files_details) || !Array.isArray(doc.detectors_used)
    || !doc.detectors_used.every(x=>typeof x==='string')
    || !doc.files_details.files_details.every(x=>typeof x?.file_path==='string' && integer(x.n_sloc))) bad();
  const results=[];
  for (const sev of ['high','low']) {
    const issues=doc[sev+'_issues']?.issues;
    if (!Array.isArray(issues) || doc.issue_count?.[sev] !== issues.length) bad();
    for (const issue of issues) {
      if (!issue || typeof issue.title !== 'string' || typeof issue.description !== 'string' ||
        typeof issue.detector_name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(issue.detector_name) || (!Array.isArray(issue.instances) || !issue.instances.length)) bad();
      for (const inst of issue.instances) {
        if (!inst || typeof inst.contract_path !== 'string' || !Number.isSafeInteger(inst.line_no) || inst.line_no < 1 ||
          typeof inst.src !== 'string' || !/^\d{1,12}:\d{1,12}$/.test(inst.src) ||
          typeof inst.src_char !== 'string' || !/^\d{1,12}:\d{1,12}$/.test(inst.src_char)) bad();
        const [start,length]=inst.src.split(':').map(Number);
        results.push({engine:'aderyn',rule:issue.detector_name,severity:sev==='high'?'High':'Low',title:issue.title,
          file:inst.contract_path,line:inst.line_no,start,length,chars:inst.src_char});
        if (results.length > 2000) bad();
      }
    }
  }
  return results;
}
function evaluate(raw, version, manifest, sourceRevision) {
  const items=parseReport(raw,version);
  const observations=items.map(x=>observation(x,manifest,sourceRevision)).filter(Boolean);
  return {status:observations.length===items.length?'success':'partial', checkedFiles:null,coverage:'unknown',observations,
    matched:observations.length,rejected:items.length-observations.length,totalDetectors:items.length,
    error:observations.length===items.length?null:'Some instances were outside scope or lacked an exact valid source anchor.'};
}
module.exports={VERSION,MAX_BYTES,parseReport,evaluate};
