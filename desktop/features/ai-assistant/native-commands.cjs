'use strict';

const { nativeChatTitle } = require('../chat/composer-commands.cjs');
const { NATIVE_CONTROLS, REVIEWED_TIERS, controlChoice } = require('../chat/assistant-native-control.cjs');
const { MODE_NAMES, modeChoice, checkedModeResult } = require('../chat/assistant-native-modes.cjs');
const inspectNames = ['tools','todo','jobs','dirs','skills'];
const { optionChoice, pickerQuery, modelOf, sameModel, effortOf } = require('../models/chat-options.cjs');

const nameOK = value => typeof value === 'string' && value.length <= 128 && tokenName.test(value);
const activeMutations = new WeakSet();
const reviewed = new Set(['compact','extended-context',...REVIEWED_TIERS]);
const tokenName = /^[\p{L}\p{N}][\p{L}\p{N}_.:-]*(?:\/[\p{L}\p{N}][\p{L}\p{N}_.:-]*)*$/u;
const readKeys = new Set(['model', 'effort', 'session', 'stats', 'context', 'extended-context', 'mcp', 'usage']);
const tools = new Map([['btw','omp_side_chat'], ['autoresearch','omp_autoresearch'], ['new','omp_create'], ['resume','omp_open'], ['hub','omp_subagents'], ['git','omp_git'], ['quit','omp_release'], ['exit','omp_release']]);
const dedicatedReason = name => ({git:'Use omp_git for read-only Git inspection; staging and commit remain local.',quit:'Use omp_release to release an assistant-managed writer; app quit remains local.',exit:'Use omp_release to release an assistant-managed writer; app exit remains local.',hub:'Use omp_subagents for the scoped task roster; the native Agent Hub UI stays local.'})[name] || 'Use the dedicated OMP tool.';

function commandDefinition(handle, requestKey) {
  return {
    name: 'omp_commands',
    description: 'Discover the opened chat’s native slash registry. List or inspect first; use canonical name without /. /rename takes title (1–120 characters) on an idle, materialized chat. /pin and /unpin set the exact saved chat’s pin state (never toggle). /usage, /mcp, /tools, /todo, /jobs, /dirs and /skills permit inspect only if offered. /skillful takes enabled; /sampling takes parameter and value or reset:true. /fast, /ultrafast and /slow take enabled; higher-cost and profile-wide changes require local review. For /model run with the exact provider and id from inspect. /effort takes an offered effort; /advisor and /extended-context take enabled; /plan takes operation enter or exit; /vibe takes enter (exit is local); /goal takes enter with objective and positive tokenBudget, or pause, resume, drop. An idle verified saved assistant-created background chat can hand off to native interactive mode without changing chats; human-presented RPC chats need the local transition; pending Plan review remains local. Goal continuations and persistent Vibe worker tasks start locally until their lifecycles are remotely tracked; Vibe exit stays local. /compact and profile-wide /extended-context changes need local confirmation. Other commands may require the local UI or a dedicated tool. Never types prompts, approves decisions, or opens another writer.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['chatId','action'], properties: {
      chatId: handle('Opaque handle for an already opened chat.'), action: {type:'string',enum:['list','inspect','run']},
      name:{type:'string',maxLength:128}, query:{type:'string',maxLength:128}, offset:{type:'integer',minimum:0,maximum:20000},
      provider:{type:'string',maxLength:256},id:{type:'string',maxLength:256},effort:{type:'string',maxLength:32},
      enabled:{type:'boolean'},operation:{type:'string',enum:['enter','exit','pause','resume','drop']},objective:{type:'string',minLength:1,maxLength:10000},tokenBudget:{type:'integer',minimum:1,maximum:1000000000},parameter:{type:'string',enum:['temperature','top_p','top_k']},value:{type:'number'},reset:{type:'boolean'},title:{type:'string',minLength:1,maxLength:120},requestKey,
    } },
  };
}

function requestedMode(p) {
  if (!MODE_NAMES.includes(p.name)) return null;
  if (p.name==='plan' && p.enabled===true && p.operation===undefined) return modeChoice('plan',{operation:'enter'});
  const args={operation:p.operation,...(p.objective!==undefined&&{objective:p.objective}),...(p.tokenBudget!==undefined&&{tokenBudget:p.tokenBudget})};
  return modeChoice(p.name,args);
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
    if (NATIVE_CONTROLS.includes(p.name)) return only('name','requestKey',...(p.name === 'sampling' ? ['parameter','value','reset'] : ['enabled'])) && !!controlChoice(p.name,p);
    if (p.name === 'rename') return only('name','title','requestKey') && !!nativeChatTitle(p.title);
    if (p.name === 'model') return only('name','provider','id','requestKey') && !!optionChoice({ provider:p.provider,id:p.id });
    if (p.name === 'effort') return only('name','effort','requestKey') && !!optionChoice({effort:p.effort});
    if (MODE_NAMES.includes(p.name)) return (p.enabled!==undefined ? p.name==='plan' && only('name','enabled','requestKey') : only('name','operation','objective','tokenBudget','requestKey')) && !!requestedMode(p);
    if (p.name === 'advisor' || p.name === 'extended-context') return only('name','enabled','requestKey') && typeof p.enabled === 'boolean';
  } catch { return false; }
  // A recognized command without arguments can return a local-only disposition,
  // not run a text command, even if an installed extension shadows its name.
  return only('name','requestKey');
}

function localReason(r) {
  if (r.name === 'browser' && r.source === 'builtin') return 'This changes the native eval browser setting; use omp_browser for the separate embedded Browser tab.';
  if (r.name === 'fresh' && r.source === 'builtin') return 'Refreshing rotates OMP provider-session identity; local use only until exact journal rebinding is verified.';
  if (r.source === 'tui') return 'Interactive OMP UI required.';
  if (['skill','extension','custom','file','prompt','mcp_prompt'].includes(r.source)) return 'Installed command can run project or third-party logic; use the local OMP UI.';
  if (/^(?:login|logout|setup|auth|providers|account|secrets|keys)$/u.test(r.name)) return 'Provider or credential controls stay local.';
  if (/^(?:approve|permission|permissions|trust|computer|sandbox|plan-review)$/u.test(r.name)) return 'Permissions and decision controls stay with the human.';
  if (/^(?:clear|reset|delete|tree|branch|fork|quit|exit|resume|new)$/u.test(r.name)) return 'Journal or writer lifecycle stays in the local UI.';
  return 'No safe, typed native action is wired for this command.';
}
function route(row) {
  if (['tui','builtin'].includes(row.source) && MODE_NAMES.includes(row.name)) return 'native';
  if (row.source === 'builtin' && reviewed.has(row.name)) return 'owner_review';
  if (['builtin','tui'].includes(row.source) && tools.has(row.name)) return tools.get(row.name);
  if (['builtin','tui'].includes(row.source) && inspectNames.includes(row.name)) return 'inspect_only';
  if (row.source !== 'builtin') return 'local_only';
  if (['model','effort','advisor','rename','pin','unpin','skillful','sampling'].includes(row.name)) return 'native';
  if (readKeys.has(row.name)) return 'inspect_only';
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
  const pin = ['pin','unpin'].includes(p.name);
  const materializedMutation = runningCompact || (['rename',...NATIVE_CONTROLS,...MODE_NAMES].includes(p.name) && p.action === 'run') || pin;
  const target = materializedMutation ? viewApi.getTarget?.() : null;
  const journal = target?.identity && { id:target.id, path:target.path, identity:target.identity, cwd:target.cwd };
  const sameTarget = () => !materializedMutation || (journal && Object.entries(journal).every(([key,value]) =>
    value && viewApi.getTarget?.()?.[key] === value) && ws.bindingCurrent?.() === true);
  const lastTurn = record.lastTurn, activeTurn = record.activeTurn;
  const owner = () => !signal?.aborted && sameTarget() && current() && viewApi.getWriter() === writer && viewApi.getGeneration() === gen &&
    !writer.closed && !writer.stopping && !writer.proposed && (!record.scopeKey || viewApi.getScope?.()?.scopeKey === record.scopeKey);
  const idle = () => !writer.activeTurn && !writer.dialogWaiting && !writer.pendingReview &&
    !record.pendingQuestion && !record.pendingHumanKind && (!record.activeTurn || record.activeTurn.settled);
  const requiresQuietLive = ['model',...MODE_NAMES,'compact','extended-context','rename','pin','unpin',...NATIVE_CONTROLS].includes(p.name);
  const admitted = () => owner() && idle() && (!materializedMutation || (record.lastTurn === lastTurn && record.activeTurn === activeTurn)) && (!requiresQuietLive || viewApi.assistantModelChangeAllowed?.(writer) === true);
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
    if (p.action === 'list') return {...page,items:page.items.map(r => ({...r,route:route(r),...(route(r) === 'local_only' && {reason:localReason(r)}),...(route(r).startsWith('omp_') && {reason:dedicatedReason(r.name)})}))};
    const rows = page.items.filter(r => r.name === p.name);
    if (!rows.length) return {ok:false,status:'not_offered',error:'This name is not in the current writer’s catalog. Use its canonical name.'};
    const row = rows[0], mode = rows.length === 1 ? route(row) : 'local_only';
    if (mode === 'local_only' || mode.startsWith('omp_') || (mode === 'inspect_only' && p.action === 'run'))
      return {status:mode, name:p.name, message:mode.startsWith('omp_') ? dedicatedReason(p.name) : mode === 'local_only' ? localReason(row) : 'This operation is read-only from the assistant. No command ran.'};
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
      if (NATIVE_CONTROLS.includes(p.name)) {
        if (typeof writer.controlAssistantCommand !== 'function') return unavailable();
        const r=await writer.controlAssistantCommand(p.name,{action:'inspect'},owner);
        if (!owner()) return stale();
        if (r?.status!=='ready') return unavailable();
        return REVIEWED_TIERS.includes(p.name) ? {...r,review: r.scope==='global'?'any_change':p.name==='slow'?'disable':'enable'} : r;
      }
      if (inspectNames.includes(p.name)) {
        if (typeof writer.inspectAssistantCommand !== 'function') return unavailable();
        const r=await writer.inspectAssistantCommand(p.name);
        if (!owner()) return stale();
        // Both writer adapters already project the native result to the
        // closed names/statuses/counts schema in assistant-native-inspection.
        return r?.status==='ready' ? r : unavailable();
      }
      if (p.name === 'rename') {
        const r = await writer.getSessionInfo();
        return !owner() ? stale() : r?.status === 'ready' && r.info ?
          {status:'ready',title:r.info.name || '',maxLength:120,requiresMaterialized:true} : unavailable();
      }
      if (pin) {
        if (typeof ws.pinChat !== 'function') return unavailable();
        const r = await ws.pinChat(undefined, admitted, signal);
        if (!owner()) return stale();
        return r?.status === 'ready' && typeof r.pinned === 'boolean' ? {status:'ready',pinned:r.pinned} : unavailable();
      }
      if (p.name === 'usage') {
        if (typeof viewApi.inspectAssistantUsage !== 'function') return unavailable();
        const r = await viewApi.inspectAssistantUsage(writer, owner, signal);
        if (!owner()) return stale();
        if (!['ready','stale'].includes(r?.status) || !Array.isArray(r.accounts)) return unavailable();
        const timestamp = n => Number.isSafeInteger(n) && n > 0 && n <= 8640000000000000 ? n : null;
        const providerToken = /^[a-z0-9][a-z0-9._-]{0,63}$/;
        const accounts = r.accounts.slice(0,40).filter(a => typeof a?.provider === 'string' && providerToken.test(a.provider) && Array.isArray(a.windows))
          .map(a => ({provider:a.provider,fetchedAt:timestamp(a.fetchedAt),windows:a.windows.slice(0,24).map(w => ({
            kind:['5h','weekly','other'].includes(w?.kind) ? w.kind : 'other',
            remainingPercent:Number.isFinite(w?.remainingPercent) && w.remainingPercent >= 0 && w.remainingPercent <= 100 ? w.remainingPercent : null,
            resetsAt:timestamp(w?.resetsAt),
            ...(typeof w?.model === 'string' && /^[\w][\w.:/-]{0,95}$/u.test(w.model) && !w.model.includes('://') && {model:w.model}),
          }))}));
        return {status:r.status,accounts,fetchedAt:timestamp(r.fetchedAt),stale:r.status==='stale',
          ...(r.accounts.length > 40 || r.accounts.some(a => a?.windows?.length > 24) ? {limited:true} : {})};
      }
      if (p.name === 'mcp') {
        if (typeof writer.listComposerMcp !== 'function') return unavailable();
        const r = await writer.listComposerMcp();
        if (!owner()) return stale();
        if (r?.status !== 'ready' || !Array.isArray(r.servers)) return unavailable();
        const servers = r.servers.slice(0,100).filter(s => typeof s?.name === 'string' && s.name && s.name.length <= 160 &&
          !/[\p{C}]|:\/\//u.test(s.name) && ['connected','connecting','disconnected'].includes(s.status))
          .map(({name,status}) => ({name,status}));
        return {status:'ready',servers,...(r.limited === true || r.servers.length > 100 ? {limited:true} : {}),...(r.toolsDisabled === true && {toolsDisabled:true})};
      }
      if (MODE_NAMES.includes(p.name)) {
        const operations=p.name==='goal'?['enter','pause','resume','drop']:p.name==='vibe'?['enter']:['enter','exit'];
        if (writer.surface!=='interactive') return {status:'requires_interactive',operations,
          message:'Run on an idle verified saved assistant-created background chat to hand off to native interactive mode. Human-presented RPC chats need the local transition.',
          ...(p.name==='vibe'&&{requiresLocal:'Start persistent workers and exit Vibe locally; native exit rewrites the journal.'})};
        if(typeof writer.inspectAssistantMode!=='function') return unavailable();
        const r=checkedModeResult(await writer.inspectAssistantMode(p.name));
        return !owner()?stale():r.status==='ready'?{...r,operations,
          ...(p.name==='goal'&&{requiresBudget:true,requiresLocal:'Start automatic goal work locally; its complete lifetime is not yet remotely tracked.'}),
          ...(p.name==='plan'&&{requiresLocal:'Review, approval and execution of a submitted Plan remain local.'}),
          ...(p.name==='vibe'&&{operations:['enter'],requiresLocal:'Start persistent workers and exit Vibe locally; native exit rewrites the journal.'})}:r;
      }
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
    if (REVIEWED_TIERS.includes(p.name)) {
      if (typeof writer.controlAssistantCommand !== 'function') return unavailable();
      const before=await writer.getChatOptions({query:'',view:'effort'});
      if (before?.status!=='ready' || !modelOf(before.current) || !admitted() || writer.checking) return stale();
      const state=await writer.controlAssistantCommand(p.name,{action:'inspect'},admitted);
      if (!admitted() || writer.checking) return stale();
      if (state?.status!=='ready' || !['session','global'].includes(state.scope) || state.supported===false) return {status:'unsupported',error:'The current native model does not offer this mode.'};
      // Do not repeatedly prompt for lower-cost, chat-only controls already
      // authorized by the OMP grant. Increases and global changes are reviewed.
      const requiresReview=state.scope==='global' || (p.name==='slow'?!p.enabled:p.enabled);
      if (requiresReview) {
        if (typeof viewApi.confirmAssistantCommand !== 'function') return unavailable();
        const allowed=await viewApi.confirmAssistantCommand(p.name,p.enabled,admitted,{
          signal,scope:state.scope,target:{id:journal.id,title:record.title,project:record.projectLabel,profile:viewApi.getScope()?.profileLabel},
          model:modelOf(before.current),
        });
        if (!admitted()) return stale();
        if (allowed!=='approved') return {status:['needs_window','timeout','busy','stale','unavailable'].includes(allowed)?allowed:'declined',
          message:'Native review did not approve this service-tier change. No command ran.'};
      }
      const after=await writer.getChatOptions({query:'',view:'effort'});
      if (after?.status!=='ready' || !sameModel(before.current,after.current) || before.effort!==after.effort || !admitted() || writer.checking) return stale();
      submitted=true;
      const r=await writer.controlAssistantCommand(p.name,{action:'run',choice:{enabled:p.enabled},expect:{...modelOf(before.current),scope:state.scope}},admitted);
      if (!owner()) return stale();
      if (r?.status==='unsupported') return {status:'unsupported',error:'OMP did not offer this mode for the active model.'};
      if (r?.status!=='changed' || r.enabled!==p.enabled || r.scope!==state.scope) return {status:r?.status==='stale'?'stale':'unconfirmed'};
      touch(record,{action:'Changed /'+p.name});announce(p.name);
      return r;
    }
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
    if (NATIVE_CONTROLS.includes(p.name)) {
      if (typeof writer.controlAssistantCommand !== 'function') return unavailable();
      const r=await writer.controlAssistantCommand(p.name,{action:'run',choice:controlChoice(p.name,p)},admitted);
      if (!owner()) return stale();
      if (r?.status!=='changed') return {status:['stale','refused','unsupported','unfiled','unavailable'].includes(r?.status)?r.status:'unconfirmed'};
      touch(record,{action:'Changed /'+p.name});announce(p.name);
      return r;
    }
    if (pin) {
      if (typeof ws.pinChat !== 'function') return unavailable();
      const pinned = p.name === 'pin';
      const r = await ws.pinChat(pinned, admitted, signal);
      if (!owner()) return stale();
      if (r?.status !== 'done' || r.pinned !== pinned)
        return {status:r?.status === 'stale' ? 'stale' : 'unconfirmed',error:'OMP did not confirm the pin state. Inspect before retrying.'};
      touch(record,{action:'Changed /'+p.name});
      announce(p.name);
      return {status:'changed',pinned};
    }
    if (p.name === 'rename') {
      if (typeof writer.renameChat !== 'function') return unavailable();
      const title = nativeChatTitle(p.title);
      const r = await writer.renameChat(title, admitted);
      if (!owner()) return stale();
      if (r?.status === 'legacy') return {status:'local_only',message:'Close this legacy chat and use its local saved-chat rename action; OMP must rewrite the journal.'};
      if (r?.status === 'unfiled') return {status:'unfiled',message:'Send a turn to materialize this chat first.'};
      if (r?.status === 'stale' || r?.status === 'refused') return {status:r.status};
      if (r?.status !== 'changed' || r.title !== title) return {status:'unconfirmed',error:'OMP did not confirm the saved title. Inspect before retrying.'};
      touch(record,{title,action:'Changed /rename'});
      announce('rename',title);
      return {status:'changed',title};
    }
    if (MODE_NAMES.includes(p.name)) {
      if(writer.surface!=='interactive' || typeof writer.changeAssistantMode!=='function')
        return {status:'requires_interactive',message:'This chat needs an idle same-journal interactive handoff.'};
      const r=checkedModeResult(await writer.changeAssistantMode(p.name,requestedMode(p),admitted));
      if(!owner()) return stale();
      if(r.status==='changed') touch(record,{action:'Changed /'+p.name});
      return r;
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

module.exports = { commandDefinition, validateCommand, runAssistantCommands, requestedMode };
