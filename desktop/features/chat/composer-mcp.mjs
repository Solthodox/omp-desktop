import { MCPManager } from '@oh-my-pi/pi-coding-agent/mcp/manager';

export function composerMcpStatus(ctx, { cwd, sessionId, sessionFile }) {
  if (ctx?.agent?.kind !== 'main' || ctx.cwd !== cwd || ctx.sessionManager.getSessionId() !== sessionId ||
      ctx.sessionManager.getSessionFile() !== sessionFile) return { status: 'unavailable' };
  // Read the existing root manager. `load()` can start deferred connections.
  const manager = MCPManager.instance();
  if (!manager) return { status: 'unavailable' };
  const snapshot = manager.listServers();
  const servers = [];
  for (const { name, status } of snapshot) {
    if (typeof name !== 'string' || !name || name.length > 160 || /[\p{C}]|:\/\//u.test(name) ||
        !['connected', 'connecting', 'disconnected'].includes(status)) continue;
    if (servers.length === 100) return { status: 'ready', servers, limited: true };
    servers.push({ name, status });
  }
  return { status: 'ready', servers };
}
