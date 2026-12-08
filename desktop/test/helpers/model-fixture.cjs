const fs = require('node:fs');
const path = require('node:path');

function writeModelFixture(root, port, { vision = false, reasoningModel, usageModels = false, contextWindow = 8192 } = {}) {
  const agent = path.join(root, 'home', '.omp', 'profiles', 'qa', 'agent');
  fs.mkdirSync(agent, { recursive: true });
  fs.writeFileSync(path.join(agent, 'config.yml'),
    'modelRoles:\n  default: localfixture/test-local\nretry:\n  enabled: false\n');
  fs.writeFileSync(path.join(agent, 'models.yml'), [
    'providers:',
    '  localfixture:',
    '    type: ollama',
    '    api: openai-completions',
    `    baseUrl: http://127.0.0.1:${port}/v1`,
    '    apiKey: fixture-only',
    '    models:',
    '      - id: test-local',
    '        name: Test Local',
    '        reasoning: false',
    vision ? '        input: [text, image]' : '        input: [text]',
    `        contextWindow: ${contextWindow}`,
    '        maxTokens: 1024',
    ...(usageModels ? [
      '      - id: usage-8k',
      '        name: Usage Fixture 8K',
      '        reasoning: false',
      '        input: [text]',
      '        contextWindow: 8192',
      '        maxTokens: 1024',
      '        cost: { input: 80, output: 40, cacheRead: 0, cacheWrite: 0 }',
      '      - id: usage-16k',
      '        name: Usage Fixture 16K',
      '        reasoning: false',
      '        input: [text]',
      '        contextWindow: 16384',
      '        maxTokens: 1024',
      '        cost: { input: 40, output: 80, cacheRead: 0, cacheWrite: 0 }',
    ] : []),
    ...(reasoningModel ? [
      `      - id: ${reasoningModel}`,
      '        name: Test Reasoning',
      '        reasoning: true',
      '        thinking: {mode: effort, efforts: [low, high], defaultLevel: low}',
      '        input: [text]',
      '        contextWindow: 8192',
      '        maxTokens: 1024',
    ] : []),
  ].join('\n') + '\n');
  return agent;
}

module.exports = { writeModelFixture };
