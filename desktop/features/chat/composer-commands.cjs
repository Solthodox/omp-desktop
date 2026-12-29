const SKILL_PREFIX = 'skill:';
const COMPOSER_LIMIT = 10000;

// Titles are literal metadata, never slash input. Keep the existing desktop
// 120-character limit, match OMP's ASCII-space normalization, and reject
// invisible formatting/line controls before trimming at all trust boundaries.
function nativeChatTitle(value) {
  if (typeof value !== 'string' || value.length > 120 || /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value)) return null;
  return value.trim().replace(/ +/g, ' ') || null;
}
const SKILLS_UNAVAILABLE = 'OMP could not list skills for this chat. Close and reopen the command picker to retry.';

function validSkillName(name) {
  return typeof name === 'string' && name.length <= COMPOSER_LIMIT - SKILL_PREFIX.length - 2 &&
    /^[^\s\p{C}/\\]+(?:\/[^\s\p{C}/\\]+)?$/u.test(name) && !name.split('/').some(part => part === '.' || part === '..');
}

function projectSkillCommands(commands) {
  if (!Array.isArray(commands)) throw new Error(SKILLS_UNAVAILABLE);
  const skills = [];
  const seen = new Set();
  let bytes = 0;
  for (const command of commands) {
    if (command?.source !== 'skill' || typeof command.name !== 'string' || !command.name.startsWith(SKILL_PREFIX)) continue;
    const name = command.name.slice(SKILL_PREFIX.length);
    if (!validSkillName(name) || seen.has(name)) continue;
    const description = typeof command.description === 'string' ?
      command.description.slice(0, 320).replace(/[\s\p{C}]+/gu, ' ').trim() : '';
    const row = { name, description };
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > 240 * 1024) throw new Error(SKILLS_UNAVAILABLE);
    seen.add(name);
    skills.push(row);
  }
  return skills;
}
function skillInvocation(name, args) {
  const token = `/${SKILL_PREFIX}`;
  if (!validSkillName(name) || typeof args !== 'string' || token.length + name.length + 1 + args.length > COMPOSER_LIMIT)
    throw new Error('Enter a valid skill command of at most 10,000 characters.');
  return `${token}${name}${args ? ` ${args}` : ''}`;
}

function advisorOutput(enabled) {
  if (typeof enabled !== 'boolean') throw new Error('Choose Advisor on or Advisor off.');
  let outcome, ambiguous = false;
  return {
    accept(value) {
      if (typeof value !== 'string' || value.length > 512) return;
      const text = value.trim();
      const result = enabled ?
        text === 'Advisor enabled.' ? 'enabled' :
          text === "Advisor setting enabled, but no model is assigned to the 'advisor' role." ? 'no-model' : null :
        text === 'Advisor disabled.' ? 'disabled' : null;
      if (!result) return;
      if (outcome) ambiguous = true;
      outcome = result;
    },
    confirm() {
      if (ambiguous || !outcome) throw new Error('OMP did not confirm the Advisor change. Check this chat before retrying.');
      return { status: 'changed', advisor: outcome };
    },
  };
}

// The command acknowledgement reports the requested change, not necessarily the
// effective value (project/environment overrides can take precedence). Use a
// separate native status read after every mutation; never infer a token limit.
function extendedContextOutput(action) {
  if (!['on', 'off', 'status'].includes(action)) throw new Error('Choose Extended context on or off.');
  let confirmed, ambiguous = false;
  return {
    accept(value) {
      const text = typeof value === 'string' && value.length <= 96 ? value.trim() : '';
      const expected = action === 'status' ? ['Extended context is off.', 'Extended context is on.'] :
        action === 'on' ? [null, 'Extended context enabled.'] : ['Extended context disabled.', null];
      const match = expected.indexOf(text);
      if (match < 0) return;
      if (confirmed !== undefined) ambiguous = true;
      confirmed = match === 1;
    },
    confirm() {
      if (ambiguous || typeof confirmed !== 'boolean') throw new Error('OMP did not confirm Extended context.');
      return confirmed;
    },
  };
}

function compactError(message) {
  return typeof message === 'string' && /^(?:Already compacted|Nothing to compact(?: \([^)]+\))?)$/u.test(message) ?
    'There’s nothing to compact in this chat yet.' : 'OMP could not compact this chat. Your draft was kept.';
}

// Project the installed writer's own catalog. Never return source paths, markup,
// executable handlers or extension-supplied arbitrary output to an assistant.
function assistantCommandPage(commands, { query = '', offset = 0, exact = false } = {}) {
  if (!Array.isArray(commands) || commands.length > 20000 || typeof query !== 'string' ||
      query.length > 128 || !Number.isSafeInteger(offset) || offset < 0) return { status: 'unavailable' };
  const token = s => typeof s === 'string' && s.length <= 128 && /^[\p{L}\p{N}][\p{L}\p{N}_.:-]*(?:\/[\p{L}\p{N}][\p{L}\p{N}_.:-]*)*$/u.test(s);
  const matches = [];
  const term = query.toLowerCase();
  for (const c of commands) {
    if (!token(c?.name)) continue;
    const aliases = Array.isArray(c.aliases) ? c.aliases.filter(token).slice(0, 12) : [];
    if (![c.name, ...aliases].some(x => exact ? x === query : x.toLowerCase().includes(term))) continue;
    const source = ['builtin','tui','skill','extension','custom','mcp_prompt','file','prompt'].includes(c.source) ? c.source : 'other';
    const verbs = Array.isArray(c.subcommands) ? c.subcommands.map(v => v?.name).filter(token).slice(0, 16) : [];
    matches.push({ name: c.name, source, ...(aliases.length && { aliases }), ...(verbs.length && { verbs }) });
  }
  const items = matches.slice(offset, offset + 30);
  return { status: 'ready', items, total: matches.length, nextOffset: offset + items.length < matches.length ? offset + items.length : null };
}

module.exports = { nativeChatTitle, assistantCommandPage, SKILL_PREFIX, SKILLS_UNAVAILABLE, validSkillName, projectSkillCommands, skillInvocation, advisorOutput, extendedContextOutput, compactError };
