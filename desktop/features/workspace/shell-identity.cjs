const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { resolveScope, scan, readChosenJournal } = require('../sessions/catalog/omp-metadata.cjs');
const { savedWorkspaceKey, projectWorkspaceKey, journalMatch } = require('./shell-host.cjs');

async function verifiedDirectory(cwd) {
  const real = await fs.realpath(cwd);
  if (!(await fs.stat(real)).isDirectory()) throw new Error('Not a directory');
  await fs.access(real, constants.X_OK);
  return real;
}

// A writer's initial acknowledgment pins the provisional chat, not merely its
// document or launch directory. Only that same writer's verified journal can adopt it.
function createWriterWorkspaceIdentities(registry) {
  const acknowledgments = new WeakMap();
  return {
    acknowledge(writer, executable, { sessionId, continuation, adoptWorkspace = false }) {
      const target = writer.target;
      if (continuation || !target?.id || sessionId !== target.id || !target.path || !writer.effectiveProfile) return;
      const row = { ...target, executable, profile: writer.effectiveProfile };
      const previous = acknowledgments.get(writer);
      if (!target.identity && !writer.newSession) return;
      const key = target.identity ? savedWorkspaceKey(row) : previous?.key ?? `provisional:${randomUUID()}`;
      if (previous && target.identity && (adoptWorkspace || journalMatch(previous.row) === journalMatch(row)))
        registry()?.migrate(previous.key, key);
      acknowledgments.set(writer, { row, key });
    },
    get(writer) { return acknowledgments.get(writer); },
  };
}

async function resolveWorkspaceIdentity({ panels, request, writer, acknowledged, project, catalogScope, executable, version, current }) {
  if (!executable || !current()) return;
  try {
    if (writer && panels.kind === 'unavailable' && request && 'handle' in request && request.handle == null &&
        writer.newSession && !writer.target?.identity && acknowledged && !acknowledged.row.identity) {
      const { target } = writer;
      if (!target || journalMatch({ ...target, executable, profile: writer.effectiveProfile }) !== journalMatch(acknowledged.row) ||
          !await writer.handoffReady({ allowUnmaterialized: true })) return;
      const cwd = await verifiedDirectory(target.cwd);
      return current() && writer.target === target ? { key: acknowledged.key, cwd, provisional: true } : undefined;
    }
    if (!request) return;
    const kind = panels.kind;
    if (kind === 'project') {
      if (writer || 'handle' in request) return;
      const scope = await resolveScope({ cwd: project, profile: catalogScope?.request.profile, env: process.env, version });
      const cwd = await verifiedDirectory(project);
      return current() ? { key: projectWorkspaceKey({ executable, profile: scope.profile, cwd }), cwd } : undefined;
    }
    const resolved = await panels.resolve(request);
    if (resolved.status !== 'ready' || !resolved.identity || !resolved.profile || !current()) return;
    const cwd = await verifiedDirectory(resolved.cwd);
    const file = await fs.realpath(resolved.path);
    if (kind === 'writer') {
      // The catalog performs this collision check for previews. For a writer
      // verify its current pinned target and search the same OMP storage scope.
      const target = writer?.target;
      if (!target || target.path !== resolved.path || target.id !== resolved.id || target.cwd !== resolved.cwd ||
          target.identity !== resolved.identity || writer.proposed || writer.stopping) return;
      const scope = await resolveScope({ cwd: resolved.cwd, profile: resolved.profile, version, env: process.env,
        sessionDir: writer.resume?.sessionDir });
      const rows = await scan(scope, resolved.id, () => { if (!current()) throw new Error('Selection changed'); });
      if (writer.target !== target || rows.length !== 1 || rows[0].path !== resolved.path || rows[0].identity !== resolved.identity) return;
    }
    const exact = await readChosenJournal(file, version);
    if (!current() || !resolved.current() || exact.status !== 'ready' || exact.id !== resolved.id ||
        exact.cwd !== resolved.cwd || exact.identity !== resolved.identity) return;
    return { key: savedWorkspaceKey({ ...resolved, executable, path: file }), cwd };
  } catch { return undefined; }
}

module.exports = { createWriterWorkspaceIdentities, resolveWorkspaceIdentity };
