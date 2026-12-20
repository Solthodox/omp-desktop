/**
 * Standalone OMP CLI entry for the opt-in Linux Computer Use plugin.
 *
 * Desktop injects its own entry (`desktop.mjs`) and sets
 * OMP_DESKTOP_COMPUTER_USE=managed, so a linked copy of this module is inert
 * inside Desktop's RPC and embedded interactive writers.
 */
import { createTurnController } from './controller.mjs';
import { registerComputerUse } from './tool.mjs';

export default function registerCliComputerUse(pi) {
  if (process.env.OMP_DESKTOP_COMPUTER_USE === 'managed') return;

  const cliContext = ctx => {
    if (!ctx) return null;
    const ui = ctx.ui;
    return {
      agentKind: ctx.agent?.kind,
      mode: ctx.mode,
      hasUI: ctx.hasUI === true,
      ...(typeof ui?.confirm === 'function' && { confirm: (title, message) => ui.confirm(title, message) }),
      ...(typeof ui?.setStatus === 'function' && { setStatus: (key, text) => ui.setStatus(key, text) }),
    };
  };

  const controller = createTurnController({
    env: process.env,
    validateContext: context => Boolean(context &&
      context.agentKind === 'main' &&
      context.mode === 'tui' &&
      context.hasUI === true &&
      typeof context.confirm === 'function' &&
      typeof context.setStatus === 'function'),
    confirm: async (dialog, { context } = {}) => {
      if (!context || context.mode !== 'tui' || context.hasUI !== true || typeof context.confirm !== 'function') return false;
      return Boolean(await context.confirm(dialog.title, dialog.message));
    },
    status: (event, context) => {
      if (!context || typeof context.setStatus !== 'function') return;
      const text = event.state === 'observing' ? 'Linux Computer Use: Observing'
        : event.state === 'controlling' ? 'Linux Computer Use: Controlling'
          : event.state === 'stopped' ? 'Linux Computer Use: Stopped'
            : event.state === 'unavailable' ? 'Linux Computer Use: Unavailable'
              : undefined;
      try { context.setStatus('computer-use', text); } catch { /* status is cosmetic */ }
    },
  });

  let lastContext = null;
  const transport = {
    ready(payload) {
      if (payload?.ctx) lastContext = cliContext(payload.ctx);
    },
    begin(payload) {
      if (payload?.ctx) lastContext = cliContext(payload.ctx);
      const context = payload?.ctx ? cliContext(payload.ctx) : lastContext;
      controller.beginTurn({
        epoch: payload?.epoch,
        sessionId: payload?.sessionId,
        mode: context?.mode,
        agentKind: context?.agentKind || 'main',
        context,
      });
    },
    end(payload) {
      if (payload?.ctx) lastContext = cliContext(payload.ctx);
      controller.endTurn({ epoch: payload?.epoch, reason: payload?.reason });
    },
    cancel(payload) {
      controller.cancel({ id: payload?.id, epoch: payload?.epoch });
    },
    async call(payload) {
      const context = payload?.ctx ? cliContext(payload.ctx) : lastContext;
      if (payload?.ctx) lastContext = context;
      return controller.execute({
        callId: payload?.id,
        epoch: payload?.epoch,
        sessionId: payload?.sessionId,
        action: payload?.action,
        params: payload?.params,
        signal: payload?.signal,
        context,
      });
    },
    async close() {
      await controller.close();
    },
  };

  registerComputerUse(pi, transport);
}
