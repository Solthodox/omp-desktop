const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { readChosenJournal } = require('../sessions/catalog/omp-metadata.cjs');

const unavailable = () => ({ status: 'unavailable', message: 'The selected chat’s recorded project is unavailable. Refresh sessions and select it again.' });

// One scope per document. A failed or pending chat selection is still a chat:
// absence of a usable journal never grants access to the project-picker cwd.
class PanelScope {
  #scope = { kind: 'project' };
  constructor(catalog) { this.catalog = catalog; }
  get handle() { return this.#scope.handle ?? null; }
  project() { this.#scope = { kind: 'project' }; }
  block() { this.#scope = { kind: 'unavailable' }; }
  select(handle) { this.#scope = { kind: 'catalog', handle }; }
  writer(connection, result, version) {
    const journal = connection.target;
    if (result.continuation || !connection.sessionFile || !result.sessionId || (connection.newSession && !journal?.identity)) {
      this.block();
      return null;
    }
    const handle = randomUUID();
    this.#scope = { kind: 'writer', handle, version, id: result.sessionId, path: connection.sessionFile,
      cwd: journal?.cwd ?? connection.cwd, identity: journal?.identity };
    return handle;
  }

  async inspect(request, fields, inspect) {
    const scope = this.#scope;
    if (!request || typeof request !== 'object') return unavailable();
    let cwd;
    if (scope.kind === 'project') {
      if ('handle' in request || !('cwd' in request)) return unavailable();
      cwd = request.cwd;
    } else {
      if ('cwd' in request || !scope.handle || request.handle !== scope.handle) return unavailable();
      if (scope.kind === 'catalog') {
        const row = await this.catalog.resolve(scope.handle);
        if (row.status !== 'ready') return unavailable();
        cwd = row.cwd;
      } else {
        // For a new chat the file may not yet exist. Only its real header can
        // authorize a panel, including when the picker names the same directory.
        const row = await readChosenJournal(scope.path, scope.version);
        if (row.status !== 'ready' || row.id !== scope.id || row.cwd !== scope.cwd ||
            (scope.identity !== undefined && row.identity !== scope.identity)) return unavailable();
        scope.identity ??= row.identity;
        cwd = row.cwd;
        try { if (!(await fs.stat(cwd)).isDirectory()) return unavailable(); }
        catch { return unavailable(); }
      }
    }
    if (this.#scope !== scope) return unavailable();
    const result = await inspect({ ...fields, cwd });
    return this.#scope === scope ? result : unavailable();
  }
}

module.exports = { PanelScope };
