'use strict';

// Experimental opt-in connector. The actual status (Codex sign-in present/expired)
// is read by the Desktop host; this descriptor is the side-effect-free fallback.
const CODEX_DICTATION_MODEL = 'omp-codex-dictation/codex-dictation';
const CODEX_DICTATION_PROVIDER = Object.freeze({
  id: 'omp-codex-dictation',
  label: 'Codex Desktop dictation',
  status: 'opt-in',
  selectable: true,
  model: CODEX_DICTATION_MODEL,
  reasonCode: 'experimental-local-bridge',
  message: "Experimental: uses the installed Codex Desktop sign-in through OMP Desktop's local bridge. Audio is sent to Codex's private dictation service; check that Codex Desktop is signed in.",
});

module.exports = Object.freeze({ CODEX_DICTATION_PROVIDER, CODEX_DICTATION_MODEL });
