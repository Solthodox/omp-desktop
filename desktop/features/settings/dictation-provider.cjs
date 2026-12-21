'use strict';

const { CODEX_DICTATION_PROVIDER } = require('./codex-provider.cjs');
const FISH = 'fish-audio/transcribe-2-pro:free';
const safeId = id => typeof id === 'string' && id.length <= 160 &&
  /^[a-z0-9][a-z0-9.:_-]*(?:\/[a-z0-9][a-z0-9.:_-]*)*$/i.test(id);

const allowedRoute = m => m?.kind === 'stt' && ((m.provider === 'local' && m.api === 'local-inference') ||
  (m.provider === 'openrouter' && m.api === 'openai-transcriptions' &&
    /^https:\/\/openrouter\.ai\/api\/v1\/?$/.test(m.baseUrl || '')) ||
  (m.provider === 'omp-codex-dictation' && m.id === 'codex-dictation' &&
    m.api === 'openai-transcriptions' && /^http:\/\/127\.0\.0\.1:\d+\/v1\/?$/.test(m.baseUrl || '')));
const FISH_SETUP = [
  'In the active OMP profile, merge this entry into models.yml under providers.openrouter. Keep other models and existing provider settings. If this provider uses a gateway, different credentials or a custom URL, do not replace it.',
  'providers:',
  '  openrouter:',
  '    baseUrl: https://openrouter.ai/api/v1',
  '    auth: oauth',
  '    models:',
  '      - id: fish-audio/transcribe-2-pro:free',
  '        name: Fish Audio Transcribe 2 Pro (free)',
  '        api: openai-transcriptions',
  '        kind: stt',
  '        reasoning: false',
  '        input: [text]',
  '        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }',
  'Free endpoint limits reported 2026-12-21: up to 20 requests/minute; 50/day below $10 in purchased credits, 1000/day after purchasing at least $10. Quotas and availability can change.',
  'Connect OpenRouter in OMP. The auth setting is not a login or proof of access. Check "omp models openrouter --kind stt" in that profile, reconnect the writer, then select the exact Fish model here. Do not paste an API key into Desktop.',
].join('\n');

// Inside the active OMP writer only. Neither auth material, headers, endpoint URLs,
// raw registry errors nor full model objects cross the bridge.
async function dictationProviders({ all = [], available = [], cache, effective = '', active = true } = {}) {
  const fish = 'openrouter/' + FISH;
  const availableIds = new Set(available.filter(m => safeId(m?.id) &&
    allowedRoute(m))
    .map(m => m.provider + '/' + m.id));
  const choices = [], seen = new Set();
  if (active) {
    const listed = all.filter(m => safeId(m?.id) &&
      allowedRoute(m));
    // Include the preferred model and current selection even on a very large custom catalog.
    listed.sort((a,b) => score(b) - score(a));
    function score(m) { const s = m.provider + '/' + m.id; return s === fish ? 3 : s === effective ? 2 : m.provider === 'local' ? 1 : 0; }
    for (const m of listed) {
      const value = m.provider + '/' + m.id;
      if (seen.has(value) || choices.length >= 64) continue;
      seen.add(value);
      const eligible = availableIds.has(value);
      let state = eligible ? 'credential-configured' : 'not-eligible';
      if (m.provider === 'local' && eligible) {
        state = 'cache-unknown';
        try {
          const cached = await cache?.(m.id);
          if (cached === true) state = 'cached';
          else if (cached === false) state = 'not-downloaded';
        } catch { /* Optional OMP cache probe; never download or infer ready. */ }
      }
      choices.push({ value, provider: m.provider, state, selectable: eligible });
    }
  }
  if (!seen.has(fish)) choices.unshift({ value: fish, provider: 'openrouter', state: active ? 'not-listed' : 'needs-writer', selectable: false });
  return { active, choices, codex: CODEX_DICTATION_PROVIDER, setup: FISH_SETUP };
}
module.exports = { dictationProviders, FISH_SETUP };
