const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { readChosenJournal } = require('../sessions/catalog/omp-metadata.cjs');

const unavailable = () => ({ status: 'unavailable', message: 'The selected chat’s recorded project is unavailable. Refresh sessions and select it again.' });

// One scope per document. A failed or pending chat selection is still a chat:
// absence of a usable journal never grants access to the project-picker cwd.
class PanelScope {
  #scope = { kind: 'project' };
  constructor(catalog, changed = () => {}) { this.catalog = catalog; this.changed = changed; }
  get handle() { return this.#scope.handle ?? null; }
  get kind() { return this.#scope.kind; }
  get revision() { return this.#scope; }
  #replace(scope) { this.#scope = scope; this.changed(); }
  project() { this.#replace({ kind: 'project' }); }
  block() { this.#replace({ kind: 'unavailable' }); }
  select(handle) { this.#replace({ kind: 'catalog', handle }); }
  writer(connection, result, version) {
    const journal = connection.target;
    if (result.continuation || !connection.sessionFile || !result.sessionId || (connection.newSession && !journal?.identity)) {
      this.block();
      return null;
    }
    const handle = randomUUID();
    this.#replace({ kind: 'writer', handle, version, id: result.sessionId, path: connection.sessionFile,
      cwd: journal?.cwd ?? connection.cwd, profile: connection.effectiveProfile, identity: journal?.identity });
    return handle;
  }

  async resolve(request) {
    const scope = this.#scope;
    const current = () => this.#scope === scope;
    if (!request || typeof request !== 'object') return unavailable();
    let row;
    if (scope.kind === 'project') {
      if ('handle' in request || !('cwd' in request)) return unavailable();
      row = { status: 'ready', cwd: request.cwd };
    } else {
      if ('cwd' in request || !scope.handle || request.handle !== scope.handle) return unavailable();
      if (scope.kind === 'catalog') {
        row = await this.catalog.resolve(scope.handle);
        if (row.status !== 'ready') return unavailable();
      } else {
        // For a new chat only its materialized header can authorize Git/Files.
        row = await readChosenJournal(scope.path, scope.version);
        if (row.status !== 'ready' || row.id !== scope.id || row.cwd !== scope.cwd ||
            (scope.identity !== undefined && row.identity !== scope.identity)) return unavailable();
        try {
          if (!(await fs.stat(row.cwd)).isDirectory()) return unavailable();
          await fs.access(row.cwd, constants.X_OK);
        } catch { return unavailable(); }
        if (!current()) return unavailable();
        scope.identity ??= row.identity;
        row = { ...row, path: scope.path, profile: scope.profile };
      }
    }
    return current() ? { ...row, current } : unavailable();
  }

  async inspect(request, fields, inspect) {
    const resolved = await this.resolve(request);
    if (resolved.status !== 'ready') return resolved;
    const result = await inspect({ ...fields, cwd: resolved.cwd });
    return resolved.current() ? result : unavailable();
  }
}

module.exports = { PanelScope };
