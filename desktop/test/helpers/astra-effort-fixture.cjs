'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Public capability fields only, from OMP's openai-codex discovery record
// (models-v2 0.179.0). Never use a personal cache, auth file, or journal in a
// test; OMP 19.6.1 runs this model through its normal catalog in a private home.
const astra = Object.freeze({ provider: 'openai-codex', id: 'gpt-6.3-astra' });
const advertisedEfforts = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'persistent']);

function installAstraEffortFixture(f) {
  const model = { id: astra.id, name: 'GPT-6.3 Astra', reasoning: true,
    thinking: { mode: 'effort', efforts: advertisedEfforts, effortMap: { persistent: 'disabled' }, prefixBinding: true },
    input: ['text', 'image', 'audio'],
    contextWindow: 272000, maxTokens: 128000 };
  fs.appendFileSync(path.join(f.agent, 'models.yml'), [
    '  openai-codex:', '    api: openai-codex-responses',
    '    baseUrl: http://127.0.0.1:' + f.server.address().port + '/v1',
    '    apiKey: fixture-only', '    models:', '      - ' + JSON.stringify(model), '',
  ].join('\n'));
}

module.exports = { astra, advertisedEfforts, installAstraEffortFixture };
