'use strict';

const { optionChoice, pickerQuery, modelOf, sameModel, effortOf } = require('../models/chat-options.cjs');

const nameOK = value => typeof value === 'string' && value.length <= 128 && tokenName.test(value);
const activeMutations = new WeakSet();
const reviewed = new Set(['compact','extended-context']);
const tokenName = /^[\p{L}\p{N}][\p{L}\p{N}_.:-]*(?:\/[\p{L}\p{N}][\p{L}\p{N}_.:-]*)*$/u;
const readKeys = new Set(['model', 'effort', 'session', 'stats', 'context', 'extended-context']);
const tools = new Map([['btw','omp_side_chat'], ['autoresearch','omp_autoresearch']]);

function commandDefinition(handle, requestKey) {
  return {
    name: 'omp_commands',
    description: 'Discover the opened chat’s native slash registry. List or inspect first; use canonical name without /. For /model run with the exact provider and id from inspect. /effort takes an offered effort; /advisor and /extended-context take enabled; /plan only permits enabled=true on interactive writers. /compact and profile-wide /extended-context changes need local confirmation. Other commands may require the local UI or a dedicated tool. Never types prompts, approves decisions, or opens another writer.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['chatId','action'], properties: {
      chatId: handle('Opaque handle for an already opened chat.'), action: {type:'string',enum:['list','inspect','run']},
      name:{type:'string',maxLength:128}, query:{type:'string',maxLength:128}, offset:{type:'integer',minimum:0,maximum:20000},
      provider:{type:'string',maxLength:256},id:{type:'string',maxLength:256},effort:{type:'string',maxLength:32},
      enabled:{type:'boolean'},requestKey,
    } },
  };
}

function validateCommand(p, keyOK) {
  const keys = Object.keys(p);
  const only = (...names) => keys.every(k => k === 'action' || k === 'chatId' || names.includes(k));
  const queryOK = () => {
    if (p.query === undefined) return true;
    try { return pickerQuery(p.query).length <= 128; } catch { return false; }
  };
  if (p.action === 'list') return only('query','offset') && queryOK() &&
    (p.offset === undefined || (Number.isSafeInteger(p.offset) && p.offset >= 0 && p.offset <= 20000));
  if (!nameOK(p.name)) return false;
  if (p.action === 'inspect') return only('name','query') && queryOK() && (p.query === undefined || p.name === 'model');
  if (p.action !== 'run' || !keyOK(p.requestKey)) return false;
  try {
    if (p.name === 'model') return only('name','provider','id','requestKey') && !!optionChoice({ provider:p.provider,id:p.id });
    if (p.name === 'effort') return only('name','effort','requestKey') && !!optionChoice({effort:p.effort});
    if (p.name === 'plan') return only('name','enabled','requestKey') && p.enabled === true;
    if (p.name === 'advisor' || p.name === 'extended-context') return only('name','enabled','requestKey') && typeof p.enabled === 'boolean';
  } catch { return false; }
  // A recognized command without arguments can return a local-only disposition,
  // not run a text command, even if an installed extension shadows its name.
  return only('name','requestKey');
}

function localReason(r) {
  if (r.source === 'tui') return 'Interactive OMP UI required.';
  if (['skill','extension','custom','file','prompt','mcp_prompt'].includes(r.source)) return 'Installed command can run project or third-party logic; use the local OMP UI.';
  if (/^(?:login|logout|setup|auth|providers|account|secrets|keys)$/u.test(r.name)) return 'Provider or credential controls stay local.';
  if (/^(?:approve|permission|permissions|trust|computer|sandbox|plan-review)$/u.test(r.name)) return 'Permissions and decision controls stay with the human.';
  if (/^(?:clear|reset|delete|tree|branch|fork|quit|exit|resume|new)$/u.test(r.name)) return 'Journal or writer lifecycle stays in the local UI.';
  return 'No safe, typed native action is wired for this command.';
}
function route(row) {
  if (row.source === 'tui' && row.name === 'plan') return 'enter_only';
  if (row.source === 'builtin' && reviewed.has(row.name)) return 'owner_review';
  if (row.source !== 'builtin') return 'local_only';
  if (['model','effort','advisor'].includes(row.name)) return 'native';
  if (readKeys.has(row.name)) return 'inspect_only';
  if (tools.has(row.name)) return tools.get(row.name);
  return 'local_only';
}

const unavailable = () => ({ok:false,status:'unavailable',error:'This writer could not verify the native command.'});
const stale = () => ({ok:false,status:'stale',error:'Chat or access changed. Reopen the chat before retrying.'});
const busy = () => ({ok:false,status:'busy',error:'Wait for this chat’s turn or human decision to settle.'});

async function runAssistantCommands({params:p,current,resolve,touch,signal}) {
  const ws = await resolve();
  if (!ws.ok) return ws;
  const {writer,viewApi,record} = ws, gen = viewApi.getGeneration();
  const compact = p.name === 'compact', runningCompact = compact && p.action === 'run';
  const target = runningCompact ? viewApi.getTarget?.() : null;
  const journal = target?.identity && { id:target.id, path:target.path, identity:target.identity, cwd:target.cwd };
  const sameTarget = () => !runningCompact || (journal && Object.entries(journal).every(([key,value]) =>
    value && viewApi.getTarget?.()?.[key] === value) && ws.bindingCurrent?.() === true);
  const lastTurn = record.lastTurn, activeTurn = record.activeTurn;
  const owner = () => !signal?.aborted && sameTarget() && current() && viewApi.getWriter() === writer && viewApi.getGeneration() === gen &&
    !writer.closed && !writer.stopping && !writer.proposed && (!record.scopeKey || viewApi.getScope?.()?.scopeKey === record.scopeKey);
  const idle = () => !writer.activeTurn && !writer.dialogWaiting && !writer.pendingReview &&
    !record.pendingQuestion && !record.pendingHumanKind && (!record.activeTurn || record.activeTurn.settled);
  const requiresQuietLive = ['model','plan','compact','extended-context'].includes(p.name);
  const admitted = () => owner() && idle() && (!runningCompact || (record.lastTurn === lastTurn && record.activeTurn === activeTurn)) && (!requiresQuietLive || viewApi.assistantModelChangeAllowed?.(writer) === true);
  if (!owner()) return stale();
  if (!idle() || writer.checking) return busy();
  if (typeof writer.listAssistantCommands !== 'function') return unavailable();
  let submitted = false, reserved = false;
  const announce = (name,value) => { try { viewApi.assistantCommandChanged?.(writer,name,value); } catch { /* UI may be closing */ } };
  try {
    if (p.action === 'run') {
      if (activeMutations.has(writer)) return busy();
      activeMutations.add(writer); reserved = true;
    }
    const page = await writer.listAssistantCommands({query:p.action === 'list' ? p.query || '' : p.name,offset:p.offset || 0,exact:p.action !== 'list'});
    if (!owner()) return stale();
    if (page?.status !== 'ready' || !Array.isArray(page.items)) return unavailable();
    if (p.action === 'list') return {...page,items:page.items.map(r => ({...r,route:route(r),...(route(r) === 'local_only' && {reason:localReason(r)})}))};
    const rows = page.items.filter(r => r.name === p.name);
    if (!rows.length) return {ok:false,status:'not_offered',error:'This name is not in the current writer’s catalog. Use its canonical name.'};
    const row = rows[0], mode = rows.length === 1 ? route(row) : 'local_only';
    if (mode === 'local_only' || mode.startsWith('omp_') || (mode === 'inspect_only' && p.action === 'run'))
      return {status:mode, name:p.name, message:mode.startsWith('omp_') ? 'Use the dedicated OMP tool.' : mode === 'local_only' ? localReason(row) : 'This operation is read-only from the assistant. No command ran.'};
    if (!idle() || writer.checking) return busy();
    if (p.action === 'inspect') {
      if (['model','effort'].includes(p.name)) {
        const r = await writer.getChatOptions({ query:p.query || '',view:p.name });
        if (!owner()) return stale();
        if (r?.status !== 'ready') return unavailable();
        return {status:'ready', current:modelOf(r.current), effort:effortOf(r.effort),
          ...(p.name === 'model' ? {items:(r.models || []).map(modelOf).filter(Boolean), total:r.total,
            ...(r.catalogUnavailable && {catalogUnavailable:true})} :
            {levels:r.levels || [], ...(r.effortUnavailable && {effortUnavailable:true})})};
      }
      if (p.name === 'plan') return {status:'ready',operations:['enter'],requiresLocal:'Reviewing, approving, or exiting Plan'};
      if (p.name === 'compact') return {status:'ready',requiresLocal:'Confirm in the OMP Desktop window. The target chat can stay in the background.'};
      if (p.name === 'advisor') return {status:'ready',choices:[true,false]};
      if (p.name === 'extended-context') {
        const r = await writer.composerExtendedContext('read');
        return !owner() ? stale() : r?.status === 'ready' && typeof r.enabled === 'boolean' ? {status:'ready',enabled:r.enabled} : unavailable();
      }
      const r = await writer.getSessionInfo();
      if (!owner()) return stale();
      if (r?.status !== 'ready' || !r.info) return unavailable();
      // Only copy pre-projected metrics needed for this request, never private
      // journal identity/cwd/profile or the underlying session/model record.
      return {status:'ready', ...(p.name === 'stats' ? {stats:r.info.stats || null} :
        p.name === 'context' ? {context:r.info.context || null} : {model:r.info.model, effort:r.info.effort, context:r.info.context || null})};
    }
    if (!admitted()) return requiresQuietLive && owner() && idle() ?
      {status:'local_only',message:'Use the local control while Live owns this writer or its safety check is unavailable.'} : busy();
    // Compaction consumes context and may incur provider cost; extended-context
    // changes the selected profile, not only this chat. Neither is an implicit
    // privilege of the assistant grant. The local human must confirm in view.
    if (reviewed.has(p.name)) {
      if (typeof viewApi.confirmAssistantCommand !== 'function') return {status:'local_only',message:'Use the local OMP UI to review this request.'};
      const before = await writer.getChatOptions({query:'',view:'effort'});
      if (before?.status !== 'ready' || !modelOf(before.current) || !admitted() || writer.checking) return stale();
      const allowed = await viewApi.confirmAssistantCommand(p.name,p.enabled,admitted, runningCompact ? {
        signal, target:{ id:journal.id, title:record.title, project:record.projectLabel, profile:viewApi.getScope()?.profileLabel },
      } : undefined);
      if (!admitted()) return stale();
      if (runningCompact && ['needs_window','timeout','busy','stale','unavailable'].includes(allowed))
        return {status:allowed,message:({
          needs_window:'Show the OMP Desktop window to confirm; you do not need to select the target chat.',
          timeout:'Local confirmation timed out; no command ran.',busy:'Another chat is awaiting confirmation; no command ran.',
          stale:'The chat or grant changed; no command ran.',unavailable:'Local confirmation unavailable; no command ran.',
        })[allowed]};
      if (allowed !== 'approved') return {status:allowed === 'open_chat' ? 'open_chat' : 'declined',message:allowed === 'open_chat' ?
        'Open this chat locally and issue a new request for the native confirmation.' : 'The local confirmation was declined; no command ran.'};
      const after = await writer.getChatOptions({query:'',view:'effort'});
      if (after?.status !== 'ready' || !sameModel(before.current,after.current) || before.effort !== after.effort ||
          !admitted() || writer.checking) return stale();
      submitted = true;
      const r = p.name === 'compact' ? await writer.compactComposerContext(admitted) :
        await writer.composerExtendedContext(p.enabled ? 'on' : 'off',admitted);
      if (!owner()) return stale();
      if (p.name === 'compact' ? r?.status !== 'completed' : r?.status !== 'ready' || typeof r.enabled !== 'boolean')
        return {status:r?.status === 'stale' ? 'stale' : 'unconfirmed',error:'OMP did not confirm this operation. Inspect before retrying.'};
      announce(p.name);
      touch(record,{action:'Changed /'+p.name});
      return p.name === 'compact' ? {status:'completed'} : {status:'changed',enabled:r.enabled,scope:'profile',requested:p.enabled};
    }
    submitted = true;
    if (p.name === 'plan') {
      if (writer.surface !== 'interactive' || typeof writer.setMode !== 'function') return unavailable();
      const r = await writer.setMode('plan','enter',undefined,undefined,admitted);
      if (!owner()) return stale();
      if (r?.status !== 'changed' || r.mode !== 'plan') return {status:'refused',message:'OMP did not confirm entry into Plan mode.'};
      touch(record,{action:'Entered /plan'}); return {status:'changed',mode:'plan'};
    }
    if (p.name === 'advisor') {
      const r = await writer.setComposerAdvisor(p.enabled,admitted);
      if (!owner()) return stale();
      if (!['changed','ready'].includes(r?.status)) return {status:r?.status === 'stale' ? 'stale' : 'uncertain'};
      announce('advisor',r.advisor);
      touch(record,{action:'Changed /advisor'});
      return {status:r.status, advisor:r.advisor};
    }
    const model = p.name === 'model', choice = model ? {provider:p.provider,id:p.id} : {effort:p.effort};
    const r = await writer.setChatOption(choice,admitted);
    if (!owner()) return stale();
    if (r?.status !== 'ready' || !(model ? sameModel(r.current,choice) : r.effort === p.effort))
      return {ok:false,status:r?.status === 'stale' ? 'stale' : 'uncertain',error:'OMP did not confirm the selection; inspect before retrying.'};
    announce(p.name);
    touch(record,{action:'Changed /'+p.name});
    return {status:'changed',current:modelOf(r.current),effort:effortOf(r.effort)};
  } catch {
    return !owner() ? stale() : submitted ? {ok:false,status:'unconfirmed',error:'OMP did not confirm the change. Inspect before retrying.'} : unavailable();
  } finally { if (reserved) activeMutations.delete(writer); }
}

module.exports = { commandDefinition, validateCommand, runAssistantCommands };
