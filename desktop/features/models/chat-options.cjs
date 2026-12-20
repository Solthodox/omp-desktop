// The pinned RPC picker ranks and filters the session's catalog. Only model
// identities and display names cross the bridge, never the underlying Models.
const PICKER_LIMIT = 100;
const EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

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
  return EFFORTS.has(value) || value === 'auto' || value === 'inherit' ? value : undefined;
}

function pickerQuery(value) {
  if (typeof value !== 'string' || value.length > 256 || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new Error('Search by model or provider (up to 256 characters).');
  }
  return value;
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

function pickerLevels(data) {
  if (!Array.isArray(data?.levels) || !data.levels.length || data.levels.length > EFFORTS.size ||
      data.levels.some(level => !EFFORTS.has(level)) || new Set(data.levels).size !== data.levels.length) {
    throw new Error('OMP returned unsupported thinking levels for this model.');
  }
  return data.levels;
}

function optionChoice(choice) {
  if (choice && typeof choice === 'object' && !Array.isArray(choice)) {
    const keys = Object.keys(choice);
    if (keys.length === 1 && keys[0] === 'effort' && EFFORTS.has(choice.effort)) return { effort: choice.effort };
    if (keys.length === 2 && keys.includes('provider') && keys.includes('id')) {
      const model = modelOf(choice);
      if (model) return model;
    }
  }
  throw new Error('Choose one model or one effort offered by this OMP session.');
}

// A model can report a current effort without exposing any adjustable levels.
function interactiveLevels(value) {
  return Array.isArray(value) ? [...new Set(value.filter(level => EFFORTS.has(level)))] : [];
}

function interactiveCatalog(models, query) {
  const search = pickerQuery(query).toLocaleLowerCase();
  const matches = models.filter(model => modelOf(model) &&
    (!search || [model.provider + '/' + model.id, model.name].join(' ').toLocaleLowerCase().includes(search)));
  return pickerCatalog({ rows: matches.slice(0, PICKER_LIMIT), total: matches.length });
}

module.exports = { interactiveLevels, interactiveCatalog, PICKER_LIMIT, modelOf, sameModel, effortOf, pickerQuery, pickerCatalog, pickerLevels, optionChoice };
