// The pinned RPC picker ranks and filters the session's catalog. Only model
// identities and display names cross the bridge, never the underlying Models.
const PICKER_LIMIT = 100;
// OMP providers can add single-word wire levels independently of Desktop.
// An identifier is NOT authorization: both writers re-read the live model's
// actual offers immediately before set. auto/inherit are display-only.
const MAX_LEVELS = 32;
const effortToken = value => typeof value === 'string' && /^[a-z][a-z0-9]{0,31}$/u.test(value) &&
  value !== 'auto' && value !== 'inherit';

function label(value) {
  return typeof value === 'string' && /^[^\p{C}\p{Zl}\p{Zp}]{1,256}$/u.test(value) && value.trim() === value;
}

function modelOf(value) {
  return label(value?.provider) && label(value?.id) ? { provider: value.provider, id: value.id } : null;
}

function sameModel(a, b) { return !!a && !!b && a.provider === b.provider && a.id === b.id; }

function effortOf(value) {
  // auto/inherit can describe the session even though the discovery RPC
  // deliberately excludes them from its list of user-selectable levels.
  if (value == null) return null;
  return effortToken(value) || value === 'auto' || value === 'inherit' ? value : undefined;
}

function pickerQuery(value) {
  if (typeof value !== 'string' || value.length > 256 || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new Error('Search by model or provider (up to 256 characters).');
  }
  return value;
}

// A string keeps the old all-fields API. Renderer model browsing must never
// wait for a provider's thinking-level probe (which can hang or reject).
function pickerRead(value = '') {
  if (typeof value === 'string') return { query: pickerQuery(value), view: 'all' };
  if (!value || !['model', 'effort', 'summary'].includes(value.view))
    throw new Error('Choose a supported model picker view.');
  return { query: pickerQuery(value.query), view: value.view };
}

function pickerCatalog(data) {
  if (!Array.isArray(data?.rows) || data.rows.length > PICKER_LIMIT ||
      !Number.isSafeInteger(data.total) || data.total < data.rows.length) {
    throw new Error('OMP returned an unsupported model catalog.');
  }
  const models = data.rows.map(row => {
    const model = modelOf(row);
    if (!model) throw new Error('OMP returned an unverifiable model in its picker.');
    return { ...model, name: label(row.name) ? row.name : model.id };
  });
  return { models, total: data.total };
}

function offeredLevels(value) {
  if (!Array.isArray(value) || value.length > MAX_LEVELS) return undefined;
  const levels = [...new Set(value.filter(effortToken))];
  // Distinguish a real empty offer from malformed/unavailable metadata.
  return value.length && !levels.length ? undefined : levels;
}

function pickerLevels(data) {
  const levels = offeredLevels(data?.levels);
  if (!levels) throw new Error('OMP returned unsupported thinking levels for this model.');
  return levels;
}

function modelEfforts(model) {
  if (!modelOf(model)) return undefined;
  if (model.reasoning === false) return [];
  return offeredLevels(model.thinking?.efforts) ?? offeredLevels(model.reasoningLevels);
}

// Prefer OMP's actual session accessor over projected metadata. A missing or
// failing accessor is not evidence of no support, and reasoning:true alone
// is never a promise of a specific set of levels.
async function resolveEfforts(model, read, timeoutMs = 1500) {
  let levels, timer;
  try {
    if (typeof read === 'function') {
      const value = await Promise.race([Promise.resolve().then(read), new Promise(resolve => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      })]);
      levels = offeredLevels(value);
    }
  } catch { /* A versioned live model may still advertise its exact offers. */ }
  finally { clearTimeout(timer); }
  levels ??= modelEfforts(model);
  return levels ? { levels } : { levels: [], effortUnavailable: true };
}

function optionChoice(choice) {
  if (choice && typeof choice === 'object' && !Array.isArray(choice)) {
    const keys = Object.keys(choice);
    if (keys.length === 1 && keys[0] === 'effort' && effortToken(choice.effort)) return { effort: choice.effort };
    if (keys.length === 2 && keys.includes('provider') && keys.includes('id')) {
      const model = modelOf(choice);
      if (model) return model;
    }
  }
  throw new Error('Choose one model or one effort offered by this OMP session.');
}

function interactiveCatalog(models, query) {
  const search = pickerQuery(query).toLocaleLowerCase();
  const matches = models.filter(model => modelOf(model) &&
    (!search || [model.provider + '/' + model.id, model.name].join(' ').toLocaleLowerCase().includes(search)));
  return pickerCatalog({ rows: matches.slice(0, PICKER_LIMIT), total: matches.length });
}

module.exports = { modelEfforts, resolveEfforts, interactiveCatalog, PICKER_LIMIT, pickerRead, modelOf, sameModel, effortOf, pickerQuery, pickerCatalog, pickerLevels, optionChoice };
