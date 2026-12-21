/**
 * Desktop-only OMP extension. Registers the loopback Codex dictation bridge as
 * an `stt` provider for this writer process. The bridge token is supplied only
 * through the Desktop-spawned child environment; it is never written to OMP
 * config or exposed to renderer content.
 */
export default function registerCodexDictation(pi) {
  const baseUrl = process.env.OMP_DESKTOP_CODEX_DICTATION_URL;
  const token = process.env.OMP_DESKTOP_CODEX_DICTATION_TOKEN;
  if (typeof baseUrl !== 'string' || typeof token !== 'string' || !token) return;
  if (!/^http:\/\/127\.0\.0\.1:\d+\/v1\/?$/.test(baseUrl)) return;
  pi.registerProvider('omp-codex-dictation', {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    apiKey: token,
    models: [{
      id: 'codex-dictation',
      name: 'Codex Desktop dictation (experimental)',
      api: 'openai-transcriptions',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
  });
}
