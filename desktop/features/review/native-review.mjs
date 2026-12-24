// Desktop adapts the installed, bundled review command. It does not construct
// a review prompt, inspect the Git diff itself, choose agents or call a provider.
const choices = Object.freeze({
  uncommitted: { menu: '2. Review uncommitted changes' },
  base: { menu: '1. Review against a base branch (PR Style)', picker: 'Select base branch to compare against' },
  commit: { menu: '3. Review a specific commit', picker: 'Select commit to review' },
});
export const REVIEW_UNAVAILABLE = Object.freeze({
  status: 'unavailable',
  message: 'This installed OMP does not offer the supported bundled /review command.',
});
const REFUSED = Object.freeze({ status: 'refused', message: 'The review target is no longer available. Choose it again.' });
const validLabel = label => typeof label === 'string' && label.length > 0 && label.length <= 512 &&
  !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(label);
export function validReviewKind(kind) { return typeof kind === 'string' && Object.hasOwn(choices, kind); }
export function validReviewTarget(kind, target) {
  return validReviewKind(kind) && (choices[kind].picker ? validLabel(target) : target === undefined);
}
function nativeCommand(session) {
  // Commands from user/project extensions can override the bundled command.
  // Don't invoke an override, fall back to a prompt, or override the user's override.
  const registered = Array.isArray(session?.customCommands) &&
    session.customCommands.filter(row => row?.command?.name === 'review');
  if (!registered || registered.length !== 1 || session?.extensionRunner?.getCommand?.('review')) return null;
  const row = registered[0];
  return row.source === 'bundled' && row.path === 'bundled:review' &&
    row.resolvedPath === 'bundled:review' && typeof row.command.execute === 'function' ? row.command : null;
}
function displayedOptions(options) {
  if (!Array.isArray(options)) return [];
  return [...new Set(options.filter(validLabel))].slice(0, 200);
}
function notification(message, type) {
  // Don't forward arbitrary native errors, ref contents or filesystem paths.
  if (type === 'warning' && /^(No (?:uncommitted changes|diff content|reviewable files|changes between)|Commit has no diff content)/u.test(message))
    return { status: 'empty', message: 'OMP found no reviewable changes for that target. No review was sent.' };
  if (/^No repository in /u.test(message))
    return { status: 'refused', message: 'Choose a workspace that is itself a repository.' };
  return { status: 'refused', message: 'OMP could not resolve that review target. Check the repository and try again.' };
}
export async function resolveNativeReview({ session, ctx, kind, target, listing = false, current }) {
  if (!validReviewKind(kind) || (listing ? target !== undefined : !validReviewTarget(kind, target))) return REFUSED;
  const selected = choices[kind];
  const command = nativeCommand(session);
  if (!command) return REVIEW_UNAVAILABLE;
  if (typeof current !== 'function' || !await current()) return REFUSED;
  if (listing && !selected.picker) return { status: 'ready', options: [] };
  let menuSeen = false, pickerSeen = false, targetChosen = false, offered, notice, unsupported = false;
  // Native code must supply these exact picker contracts. Never select a remote
  // target, custom instructions, arbitrary paths or an unoffered revision.
  const ui = {
    async select(title, options) {
      if (!await current()) { unsupported = true; return undefined; }
      if (!menuSeen && title === 'Review Mode' && Array.isArray(options) && options.includes(selected.menu)) {
        menuSeen = true;
        if (!selected.picker) targetChosen = true;
        return selected.menu;
      }
      if (menuSeen && !pickerSeen && selected.picker && title === selected.picker) {
        pickerSeen = true;
        offered = displayedOptions(options);
        if (!listing && offered.includes(target)) { targetChosen = true; return target; }
        return undefined;
      }
      unsupported = true;
      return undefined;
    },
    notify(message, type) { if (typeof message === 'string') notice = notification(message, type); },
  };
  let prompt;
  try {
    // Installed OMP owns cwd resolution, ref lookup, diff filtering, the
    // reviewer distribution and generated prompt; only UI selection is adapted.
    prompt = await command.execute([], { hasUI: true, sessionManager: ctx.sessionManager, ui }, '');
  } catch { return REVIEW_UNAVAILABLE; }
  if (!await current() || nativeCommand(session) !== command) return REFUSED;
  if (notice) return notice;
  if (unsupported || !menuSeen) return REVIEW_UNAVAILABLE;
  if (listing) return pickerSeen && offered?.length ?
    { status: 'ready', options: offered } :
    { status: 'refused', message: 'OMP found no available review targets.' };
  if (!targetChosen) return REFUSED;
  if (typeof prompt !== 'string' || !prompt.trim()) return { status: 'empty', message: 'OMP did not produce a review request. Nothing was sent.' };
  // This is the actual native local review request; don't accidentally send
  // an unexpected command result/error string to the provider.
  if (prompt.length > 512 * 1024 || !/^## Code Review Request\s/m.test(prompt)) return REVIEW_UNAVAILABLE;
  return { status: 'ready', prompt };
}
