const entryState = (ctx, session) => {
  const entries = ctx.sessionManager.getBranch();
  const control = entries.findLast(entry => entry.type === 'custom' && entry.customType === 'autoresearch-control');
  return { enabled: control?.data?.mode === 'on' && (!session?.getActiveToolNames || session.getActiveToolNames().includes('run_experiment')), objective: control?.data?.goal || '' };
};

export async function controlAutoresearch({ ctx, session }, action, objective = '') {
  const runner = session.extensionRunner;
  const command = runner?.getCommand?.('autoresearch');
  if (!command || !runner.createCommandContext || !runner.runScoped)
    return { status: 'unavailable', message: 'This OMP session does not expose autoresearch controls.' };
  if (action === 'state') return { status: 'ready', idle: ctx.isIdle() && !session.isStreaming && !session.queuedMessageCount, ...entryState(ctx, session) };
  if (!['start', 'stop'].includes(action) || typeof objective !== 'string' || objective.length > 10000)
    return { status: 'refused', message: 'Choose a valid autoresearch action.' };
  if (action === 'start') {
    if (!ctx.isIdle() || ctx.getPendingPlanReview?.() || session.queuedMessageCount)
      return { status: 'refused', message: 'Finish the current turn and pending review before starting autoresearch.' };
    const modes = await ctx.sessionModes?.getState?.();
    if (['plan', 'goal', 'vibe'].some(mode => modes?.[mode]?.status === 'active'))
      return { status: 'refused', message: 'Leave the current OMP mode before starting autoresearch.' };
    if (/^(?:off|clear)(?:\s|$)/i.test(objective.trim()))
      return { status: 'refused', message: 'Describe an optimization objective rather than an autoresearch subcommand.' };
  }
  if (action === 'start' && !objective.trim() && entryState(ctx, session).enabled) return { status: 'ready', ...entryState(ctx, session) };
  if (action === 'stop' && !entryState(ctx, session).enabled) return { status: 'ready', ...entryState(ctx, session) };
  const commandContext = runner.createCommandContext(command.extensionPath);
  await runner.runScoped(() => command.handler(action === 'stop' ? 'off' : objective.trim(), commandContext));
  if (action === 'stop') await session.abort();
  const state = entryState(ctx, session);
  return state.enabled === (action === 'start') ? { status: 'ready', ...state } :
    { status: 'uncertain', message: 'OMP did not confirm the autoresearch change. Refresh its state before retrying.', ...state };
}
