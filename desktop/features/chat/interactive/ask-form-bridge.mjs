import { randomUUID } from 'node:crypto';

const MAX_FORM_BYTES = 128 * 1024;

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Re-register OMP's ask tool while routing only its form presentation to the desktop host. */
export function installAskFormBridge(pi, send) {
  const { BUILTIN_TOOLS } = pi.pi;
  const pending = new Map();
  const acknowledged = new Set();
  let queue = Promise.resolve();
  let generation = 0;
  const registrationTool = BUILTIN_TOOLS.ask({ canPromptUser: true });
  if (!registrationTool) throw new Error('Installed OMP ask tool is unavailable.');

  function present(html, signal) {
    const current = generation;
    const result = queue.then(() => current === generation ? open(html, signal) : undefined);
    queue = result.catch(() => undefined);
    return result;
  }

  function open(html, signal) {
    if (typeof html !== 'string' || Buffer.byteLength(html) > MAX_FORM_BYTES || pending.size !== 0 || signal?.aborted)
      return Promise.resolve(undefined);
    const id = randomUUID();
    return new Promise(resolve => {
      let settled = false;
      const finish = data => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', aborted);
        pending.delete(id);
        send({ type: 'ask_form_closed', id });
        resolve(data === undefined ? undefined : { data });
      };
      const aborted = () => finish(undefined);
      pending.set(id, finish);
      signal?.addEventListener('abort', aborted, { once: true });
      if (!send({ type: 'ask_form', id, html })) finish(undefined);
      if (signal?.aborted) aborted();
    });
  }

  pi.registerTool({
    name: registrationTool.name,
    label: registrationTool.label,
    description: registrationTool.description,
    parameters: registrationTool.parameters,
    approval: registrationTool.approval,
    strict: registrationTool.strict,
    lenientArgValidation: registrationTool.lenientArgValidation,
    loadMode: registrationTool.loadMode,
    execute(toolCallId, params, signal, onUpdate, ctx) {
      const tc = ctx?.toolContext || ctx;
      if (ctx?.agent?.kind !== 'main' || !tc?.hasUI || !tc?.ui) {
        if (typeof ctx?.invokeTool !== 'function') throw new Error('Installed OMP ask tool is unavailable.');
        return ctx.invokeTool(params, { signal, onUpdate });
      }
      const settings = ctx.settings || pi.pi.settings;
      if (!settings || typeof ctx.sessionModes?.getState !== 'function' || typeof ctx.abort !== 'function')
        throw new Error('OMP ask context is unavailable.');
      const native = BUILTIN_TOOLS.ask({
        settings,
        canPromptUser: true,
        hasUI: false,
        sessionManager: ctx.sessionManager,
        modelRegistry: ctx.modelRegistry,
        getActiveModel: () => ctx.model,
        getActiveModelString: () => ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
        getSessionId: () => ctx.sessionManager?.getSessionId?.(),
        getPlanModeState: () => ({ enabled: ctx.sessionModes.getState()?.plan?.status === 'active' }),
      });
      if (!native) throw new Error('Installed OMP ask tool is unavailable.');
      const toolContext = {
        ...tc,
        hasUI: true,
        abort: () => ctx.abort(),
        ui: { formDialog: (html, options = {}) => present(html, options.signal || signal) },
      };
      return native.execute(toolCallId, params, signal, onUpdate, toolContext);
    },
  });

  function reset() {
    generation++;
    acknowledged.clear();
    for (const finish of pending.values()) finish(undefined);
  }
  pi.on('session_shutdown', (_event, ctx) => { if (!ctx?.agent || ctx.agent.kind === 'main') reset(); });
  pi.on('session_switch', (_event, ctx) => { if (ctx?.agent?.kind === 'main') reset(); });

  return function answerAskForm(id, data) {
    if (typeof id !== 'string' || id.length > 128) return false;
    if (acknowledged.has(id)) return true;
    const finish = pending.get(id);
    if (!finish || (data !== undefined && (!record(data) || Buffer.byteLength(JSON.stringify(data)) > MAX_FORM_BYTES)))
      return false;
    // A retry after an interrupted acknowledgment must never resolve the tool twice.
    acknowledged.add(id);
    if (acknowledged.size > 32) acknowledged.delete(acknowledged.values().next().value);
    finish(data);
    return true;
  };
}
