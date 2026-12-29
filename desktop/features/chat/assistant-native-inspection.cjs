'use strict';

// Read-only slash inspection is deliberately separate from command execution.
// Project only bounded, typed values; raw prompts, tool schemas, job command
// lines, credentials, and ungranted additional-directory paths never escape.
const names = new Set(['tools','todo','jobs','skills','dirs']);
const unavailable = () => ({ status: 'unavailable' });
const token = value => typeof value === 'string' && value.length <= 128 &&
  /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*(?:\/[\p{L}\p{N}_][\p{L}\p{N}_.:-]*)*$/u.test(value);
const plain = (value, limit) => typeof value === 'string' ?
  value.slice(0, limit).replace(/[\p{C}\u2028\u2029]/gu, ' ').trim() : '';
const boolean = value => typeof value === 'boolean';
const isInspection = value => names.has(value);
function offeredInspection(commands, name) {
  if (!isInspection(name) || !Array.isArray(commands) || commands.length > 20000) return false;
  const exact = commands.filter(c => c?.name === name);
  return exact.length === 1 && ['builtin','tui'].includes(exact[0].source);
}
function collectTokens(values, max = 128) {
  if (!Array.isArray(values)) return null;
  const selected = new Set();
  let limited = false;
  for (const value of values.slice(0, 20000)) {
    if (!token(value)) continue;
    if (selected.has(value)) continue;
    if (selected.size === max) { limited = true; break; }
    selected.add(value);
  }
  return { values: [...selected], limited: limited || values.length > 20000 };
}
function projectTools(active, all) {
  const a = collectTokens(active), b = all === undefined ? null : collectTokens(all);
  if (!a || (all !== undefined && !b)) return unavailable();
  const activeSet = new Set(a.values);
  const items = collectTokens([...a.values, ...(b?.values || [])]);
  return { status: 'ready', coverage: b ? 'active_and_available' : 'active',
    tools: items.values.map(name => ({ name, active: activeSet.has(name) })),
    ...(a.limited || b?.limited || items.limited ? { limited: true } : {}) };
}
const todoStatuses = new Set(['pending','in_progress','completed','abandoned']);
function projectTodo(raw) {
  if (!Array.isArray(raw)) return unavailable();
  const phases = [];
  let remaining = 64, limited = raw.length > 16;
  for (const phase of raw.slice(0,16)) {
    if (!Array.isArray(phase?.tasks)) continue;
    const tasks = [];
    for (const t of phase.tasks.slice(0,64)) {
      if (!remaining) { limited = true; break; }
      const content = plain(t?.content, 280);
      if (!content) continue;
      tasks.push({ content, status: todoStatuses.has(t.status) ? t.status : 'unknown' });
      remaining--;
    }
    if (phase.tasks.length > 64) limited = true;
    if (tasks.length) phases.push({ name: plain(phase.name,120) || 'Unnamed phase', tasks });
  }
  return { status: 'ready', phases, ...(limited ? { limited: true } : {}) };
}
const jobStatuses = ['running','queued','pending','completed','failed','cancelled','unknown'];
function projectJobs(raw, scope, { ownerId, pendingAsyncWork } = {}) {
  if (!Array.isArray(raw) || !['reported_root_jobs','known_subagents'].includes(scope)) return unavailable();
  if (scope === 'reported_root_jobs' && (typeof ownerId !== 'string' || !ownerId)) return unavailable();
  const counts = Object.fromEntries(jobStatuses.map(status => [status,0]));
  const seen = new Set();
  let limited = raw.length > 256;
  for (const row of raw.slice(0,256)) {
    if (!row || (scope === 'reported_root_jobs' && row.ownerId !== ownerId)) continue;
    const id = scope === 'reported_root_jobs' ? row.id : row.token || row.key;
    if (typeof id !== 'string' || !id || id.length > 256 || seen.has(id)) continue;
    seen.add(id);
    const status = ['error'].includes(row.status) ? 'failed' :
      ['stopped','canceled'].includes(row.status) ? 'cancelled' :
        jobStatuses.includes(row.status) ? row.status : 'unknown';
    counts[status]++;
  }
  return { status: 'ready', scope, counts, ...(boolean(pendingAsyncWork) ? { pendingAsyncWork } : {}),
    ...(limited ? { limited: true } : {}) };
}
function projectSkills(commands) {
  if (!Array.isArray(commands) || commands.length > 20000) return unavailable();
  const skillNames = commands.filter(c => c?.source === 'skill' && typeof c.name === 'string' &&
    c.name.startsWith('skill:')).map(c => c.name.slice(6));
  const items = collectTokens(skillNames,100);
  return { status: 'ready', skills: items.values.map(name => ({ name })),
    ...(items.limited ? { limited: true } : {}) };
}
function projectDirs(workspace, additionalCount) {
  const label = plain(workspace,120);
  if (!label || (label !== '/' && label.includes('/')) || !Number.isSafeInteger(additionalCount) || additionalCount < 0) return unavailable();
  return { status: 'ready', workspace: label, additionalCount };
}
function projectRpcInspection(name,state,commands,children) {
  switch(name) {
    case 'tools': return projectTools(Array.isArray(state.dumpTools) ? state.dumpTools.map(row => row?.name) : null);
    case 'todo': return projectTodo(state.todoPhases);
    case 'jobs': return projectJobs(children,'known_subagents',{pendingAsyncWork:state.hasPendingAsyncWork});
    case 'skills': return projectSkills(commands);
    default: return unavailable();
  }
}
// Re-project the interactive sideband result before it crosses the host's
// assistant boundary. Do not retain unknown fields even from a native writer.
function checkedInspection(name, value) {
  if (!isInspection(name) || value?.status !== 'ready') return unavailable();
  let result;
  switch(name) {
    case 'tools': {
      if (!['active','active_and_available'].includes(value.coverage) || !Array.isArray(value.tools)) return unavailable();
      const items = value.tools.slice(0,128);
      result = projectTools(items.filter(row => row?.active === true).map(row => row.name),
        value.coverage === 'active_and_available' ? items.map(row => row?.name) : undefined);
      break;
    }
    case 'todo': result = projectTodo(value.phases); break;
    case 'skills': {
      if (!Array.isArray(value.skills)) return unavailable();
      result = projectSkills(value.skills.slice(0,100).filter(row => token(row?.name)).map(row => ({source:'skill',name:'skill:'+row.name})));
      break;
    }
    case 'dirs': result = projectDirs(value.workspace,value.additionalCount); break;
    case 'jobs': {
      if (!['reported_root_jobs','known_subagents'].includes(value.scope) || jobStatuses.some(s =>
        !Number.isSafeInteger(value.counts?.[s]) || value.counts[s] < 0 || value.counts[s] > 256) ||
        jobStatuses.reduce((n,s) => n + value.counts[s],0) > 256) return unavailable();
      result = {status:'ready',scope:value.scope,counts:Object.fromEntries(jobStatuses.map(s => [s,value.counts[s]])),
        ...(boolean(value.pendingAsyncWork) ? {pendingAsyncWork:value.pendingAsyncWork} : {})};
      break;
    }
    default: return unavailable();
  }
  return result.status === 'ready' && value.limited === true ? {...result,limited:true} : result;
}
module.exports = { isInspection, offeredInspection, projectTools, projectTodo, projectJobs, projectSkills,
  projectDirs, projectRpcInspection, checkedInspection };
