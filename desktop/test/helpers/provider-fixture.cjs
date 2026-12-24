'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SOURCE = `import http from 'node:http';

export default function providerFixture(pi) {
  pi.registerProvider('fixture-oauth', {
    oauth: {
      name: 'Fixture OAuth',
      login: callbacks => new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          callbacks.signal?.removeEventListener('abort', onAbort);
          if (server.listening) server.close();
          if (error) reject(error); else resolve(value);
        };
        const server = http.createServer((req, res) => {
          if (req.method === 'GET' && req.url && req.url.startsWith('/fixture-callback')) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end('<h1>Fixture sign-in complete</h1>');
            finish(null, {
              access: 'fixture-access',
              refresh: 'fixture-refresh',
              expires: Date.now() + 3600000,
              email: 'fixture@example.test',
            });
          } else {
            res.writeHead(404);
            res.end();
          }
        });
        const onAbort = () => finish(new Error('cancelled'));
        server.on('error', error => finish(error));
        callbacks.signal?.addEventListener('abort', onAbort, { once: true });
        server.listen(0, '127.0.0.1', () => {
          const address = server.address();
          const port = typeof address === 'object' && address ? address.port : 0;
          callbacks.onAuth({
            url: 'http://127.0.0.1:' + port + '/fixture-callback',
            instructions: 'Complete sign-in in the browser. Device code: FIXTURE-1234',
          });
        });
      }),
    },
  });
  pi.registerProvider('fixture-key', {
    oauth: {
      name: 'Fixture Key',
      login: async callbacks => {
        callbacks.onAuth({ url: 'https://fixture.example.test/keys', instructions: 'Copy a fixture key from the fixture page.' });
        const value = await callbacks.onPrompt({ message: 'Paste your Fixture Key API key', placeholder: 'sk-fixture-...' });
        callbacks.onProgress?.('Validating API key...');
        if (value.trim() !== 'sk-fixture-test-key') throw new Error('Invalid fixture API key.');
        return value.trim();
      },
    },
  });
  pi.registerProvider('bad id', {
    oauth: {
      name: 'Invalid provider id',
      login: async () => 'fixture-never-used',
    },
  });
  pi.registerProvider('fixture-long', {
    oauth: {
      name: 'L'.repeat(420),
      login: async () => 'fixture-never-used',
    },
  });
}
`;

/** Write the fixture extension outside the ambient extensions/ folder; callers opt it in through config.yml. */
function writeProviderFixture(agentDir) {
  fs.mkdirSync(agentDir, { recursive: true });
  const extension = path.join(agentDir, 'provider-fixture.mjs');
  fs.writeFileSync(extension, SOURCE);
  return extension;
}

/** Add the fixture extension, setupVersion and setupWizard fields to an isolated profile config. */
function configureProviderFixture(agentDir, configFile = path.join(agentDir, 'config.yml')) {
  const extension = writeProviderFixture(agentDir);
  const existing = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : '';
  let next = existing;
  if (!next.includes(`- ${JSON.stringify(extension)}`)) {
    next += `${next && !next.endsWith('\n') ? '\n' : ''}extensions:\n  - ${JSON.stringify(extension)}\n`;
  }
  if (!/^setupVersion:/m.test(next)) next += `${next.endsWith('\n') ? '' : '\n'}setupVersion: 3\n`;
  if (!/^startup:/m.test(next)) next += 'startup:\n  setupWizard: false\n';
  fs.writeFileSync(configFile, next);
  return extension;
}

module.exports = { writeProviderFixture, configureProviderFixture };
