'use strict';

const VALID_STATUSES = new Set(['running', 'complete', 'cancelled', 'error', 'interrupted']);
const MAX_QUESTION_LEN = 12000;
const MAX_ANSWER_LEN = 200000;

function normalizeTurn(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const question = typeof raw.question === 'string' ? raw.question.slice(0, MAX_QUESTION_LEN) : '';
  const answer = typeof raw.answer === 'string' ? raw.answer.slice(0, MAX_ANSWER_LEN) : '';
  const status = VALID_STATUSES.has(raw.status) ? raw.status : 'complete';
  const error = typeof raw.error === 'string' && raw.error.trim() ? raw.error.trim().slice(0, 400) : undefined;
  const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now();
  const updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt;
  return {
    question,
    answer,
    status,
    ...(error ? { error } : {}),
    createdAt,
    updatedAt,
  };
}

function normalizeBtwRecord(raw, inject) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id.trim()) return null;
  const root = normalizeTurn(raw);
  if (!root) return null;
  const followUps = Array.isArray(raw.followUps)
    ? raw.followUps.slice(0, 64).map(normalizeTurn).filter(Boolean)
    : [];
  const parsedInject = typeof inject === 'string' && inject.trim()
    ? inject.trim().slice(0, 4000)
    : (typeof raw.inject === 'string' && raw.inject.trim() ? raw.inject.trim().slice(0, 4000) : undefined);
  return {
    id: raw.id.trim().slice(0, 128),
    leafId: typeof raw.leafId === 'string' ? raw.leafId : null,
    ...root,
    followUps,
    ...(parsedInject ? { inject: parsedInject } : {}),
  };
}

function upsertBtwRecord(records, incoming) {
  const list = Array.isArray(records) ? records.slice() : [];
  if (!incoming || typeof incoming.id !== 'string') return list;
  const idx = list.findIndex(r => r.id === incoming.id);
  if (idx >= 0) {
    const prev = list[idx];
    list[idx] = {
      ...incoming,
      ...(!incoming.inject && prev.inject ? { inject: prev.inject } : {}),
    };
  } else {
    list.unshift(incoming);
  }
  return list.sort((a, b) => (b.createdAt - a.createdAt) || a.id.localeCompare(b.id));
}

function mergeBtwDelta(records, recordId, delta) {
  if (!Array.isArray(records) || typeof recordId !== 'string' || typeof delta !== 'string' || !delta) {
    return Array.isArray(records) ? records : [];
  }
  let changed = false;
  const next = records.map(record => {
    if (record.id !== recordId) return record;
    changed = true;
    if (record.followUps && record.followUps.length > 0) {
      const followUps = record.followUps.slice();
      const last = followUps[followUps.length - 1];
      followUps[followUps.length - 1] = {
        ...last,
        answer: (last.answer + delta).slice(0, MAX_ANSWER_LEN),
        status: 'running',
        updatedAt: Date.now(),
      };
      return { ...record, followUps };
    }
    return {
      ...record,
      answer: (record.answer + delta).slice(0, MAX_ANSWER_LEN),
      status: 'running',
      updatedAt: Date.now(),
    };
  });
  return changed ? next : records;
}

function formatBtwWithFiles(question, files) {
  const text = typeof question === 'string' ? question.trim() : '';
  const list = Array.isArray(files)
    ? [...new Set(files.map(f => (typeof f === 'string' ? f.trim() : '')).filter(Boolean))].slice(0, 16)
    : [];
  if (!list.length) return text;
  const projectRefs = [];
  const externalRefs = [];
  for (const file of list) {
    if (file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file)) {
      externalRefs.push(`[Attached file: ${file}]`);
    } else if (file.startsWith('@')) {
      projectRefs.push(file);
    } else {
      projectRefs.push(/\s/.test(file) ? `@"${file}"` : `@${file}`);
    }
  }
  const header = [...externalRefs, ...(projectRefs.length ? [projectRefs.join(' ')] : [])].join('\n');
  return text ? `${header}\n\n${text}` : header;
}

module.exports = {
  normalizeBtwRecord,
  upsertBtwRecord,
  mergeBtwDelta,
  formatBtwWithFiles,
};
