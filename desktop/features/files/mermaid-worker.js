/* Classic dedicated worker; only this bundled script is loaded. No workspace/Electron APIs. */
'use strict';
importScripts('./vendor/mermaid-13.0.0/mermaid.min.js');

// Nothing from a document selects a stylesheet, font, URL, plugin or script.
// Remove network and child-worker capabilities before accepting any input.
for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport',
  'Worker', 'SharedWorker', 'importScripts']) {
  Object.defineProperty(globalThis, name, { value: undefined, configurable: false, writable: false });
}

const MAX_SOURCE = 16384;
self.onmessage = async ({ data }) => {
  try {
    const { source, colors } = data;
    if (typeof source !== 'string' || !source.trim()) throw Error('The diagram is empty.');
    if (source.length > MAX_SOURCE || source.split('\n').length > 300) throw Error('Diagram exceeds the offline preview limit.');
    // Do not let source opt into plugins, interactions, external resources or configuration.
    if (/%%\s*\{|^\s*---\s*$|^\s*click\b/imu.test(source) ||
        /<\/?[a-z][\w:-]*(?:\s[^<>]*|\s*\/?)>/iu.test(source.replace(/<br\s*\/?>/giu, ''))) {
      throw Error('Diagram configuration, active HTML and interactions are not supported in offline preview.');
    }
    const base = { surface:'#262628', raised:'#303033', edge:'#55555b', line:'#c4c4ca', ink:'#f2f2f3', accent:'#e3e3e7', canvas:'#1c1c1e' };
    for (const key of Object.keys(base)) if (typeof colors?.[key] === 'string' && /^#[a-f\d]{6}$/iu.test(colors[key])) base[key] = colors[key];
    mermaid.initialize({
      startOnLoad: false, securityLevel: 'stricter', deterministic: true, theme: 'base',
      output: { cssVariables: false }, themeVariables: {
        background: base.canvas, primaryColor: base.raised, primaryTextColor: base.ink, textColor: base.ink,
        mainBkg: base.surface, nodeTextColor: base.ink, primaryBorderColor: base.edge, lineColor: base.line,
        secondaryColor: base.raised, tertiaryColor: base.surface, clusterBkg: base.surface,
        clusterBorder: base.edge, edgeLabelBackground: base.canvas, titleColor: base.ink,
        actorBkg: base.surface, actorBorder: base.accent, actorTextColor: base.ink, signalColor: base.line,
        signalTextColor: base.ink, labelTextColor: base.ink, loopTextColor: base.ink, noteBkgColor: base.raised,
        noteBorderColor: base.edge, noteTextColor: base.ink
      }
    });
    const { svg } = await mermaid.render('omp-diagram', source);
    if (typeof svg !== 'string' || svg.length > 400000) throw Error('Diagram exceeds the offline preview limit.');
    self.postMessage({ svg });
  } catch (e) {
    self.postMessage({ error: String(e?.message || 'Invalid Mermaid syntax.').split('\n', 1)[0].replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 220) });
  }
};