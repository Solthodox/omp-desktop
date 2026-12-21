// A diagram is data, not HTML. Only numeric geometry, literal paint and text
// leave this projection; no DOM parser, HTML sink, stylesheet, href or event
// binding ever sees a document/vendor SVG. Unknown drawing elements fail closed.
(() => {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const drawing = new Set('svg g rect path text tspan line polyline polygon ellipse circle title desc'.split(' '));
  const numbers = new Set('x y dx dy x1 y1 x2 y2 cx cy r rx ry width height stroke-width opacity fill-opacity stroke-opacity font-size stroke-dashoffset stroke-miterlimit'.split(' '));
  const words = {
    'text-anchor': /^(start|middle|end)$/u, 'dominant-baseline': /^(auto|middle|central|alphabetic|hanging)$/u,
    'stroke-linecap': /^(butt|round|square)$/u, 'stroke-linejoin': /^(arcs|bevel|miter|miter-clip|round)$/u,
    'fill-rule': /^(evenodd|nonzero)$/u, 'font-weight': /^(?:[1-9]00|normal|bold|bolder|lighter)$/u,
    'font-style': /^(normal|italic|oblique)$/u, 'text-decoration': /^(none|underline|line-through)$/u,
  };
  const spaceNum = /^[-+\d.,\seE]+$/u;
  const number = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/iu;
  const paint = /^(?:#[\da-f]{3,4}|#[\da-f]{6}|#[\da-f]{8}|none|currentColor|transparent|black|white|red|blue|green|orange|gray|grey|rgba?\([\d.,/%\s]+\))$/iu;
  const entities = { amp:'&', lt:'<', gt:'>', quot:'"', apos:"'" };
  function decode(s) {
    return s.replace(/&(?:amp|lt|gt|quot|apos|#(?:\d{1,7}|x[\da-f]{1,6}));/giu, m => {
      const body = m.slice(1,-1);
      if (Object.hasOwn(entities, body)) return entities[body];
      const n = body.startsWith('#x') ? parseInt(body.slice(2), 16) : Number(body.slice(1));
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '\ufffd';
    });
  }
  // This deliberately narrow XML lexer accepts the pinned renderer's quoted
  // shape attributes. It never expands external entities, loads fonts/images,
  // adopts ids/classes/styles, or parses source XML into the browser.
  function geometry(xml) {
    if (typeof xml !== 'string' || !xml.length || xml.length > 400000) throw Error('Diagram is too large to display.');
    const opens = /<([A-Za-z][\w-]*)/uy, closes = /<\/([A-Za-z][\w-]*)\s*>/uy;
    const attr = /\s+([A-Za-z_:][\w.:-]*)="([^"<>]*)"/uy, ending = /\s*(\/?)>/uy;
    let root, pos = 0, count = 0, hasView = false;
    const stack = [];
    function at(re) { re.lastIndex = pos; const result = re.exec(xml); if (result) pos = re.lastIndex; return result; }
    function invalid() { throw Error('This diagram uses unsupported or unsafe SVG content.'); }
    while (pos < xml.length) {
      const parent = stack[stack.length - 1];
      if (xml[pos] !== '<') {
        let end = xml.indexOf('<', pos); if (end === -1) end = xml.length;
        const text = xml.slice(pos, end); pos = end;
        if (parent && ['text','tspan','title','desc'].includes(parent.tag)) {
          parent.node.appendChild(document.createTextNode(decode(text)));
        } else if (text.trim()) invalid();
        continue;
      }
      if (xml.startsWith('</', pos)) {
        const m = at(closes); if (!m || parent?.tag !== m[1]) invalid();
        stack.pop(); continue;
      }
      const m = at(opens), tag = m?.[1];
      if (!drawing.has(tag) || (++count > 3500) || stack.length > 48 || (!root ? tag !== 'svg' : (!parent || tag === 'svg'))) invalid();
      const el = document.createElementNS(NS, tag);
      if (parent) parent.node.appendChild(el); else root = el;
      for (;;) {
        const end = at(ending);
        if (end) { if (!end[1]) stack.push({ tag, node:el }); break; }
        const pair = at(attr); if (!pair) invalid();
        const [,name,v] = pair;
        if (name === 'viewBox' && tag === 'svg') {
          const ns = v.trim().split(/[\s,]+/u);
          if (ns.length !== 4 || !ns.every(n => number.test(n) && Math.abs(+n) <= 40000) || +ns[2] <= 0 || +ns[3] <= 0) invalid();
          hasView = true;
          el.setAttribute('viewBox', ns.join(' '));
          if (+ns[2] > 760) el.setAttribute('data-wide-diagram', 'true');
          el.setAttribute('width', String(Math.ceil(+ns[2]))); el.setAttribute('height', String(Math.ceil(+ns[3])));
        } else if (numbers.has(name) && !(tag === 'svg' && (name === 'width' || name === 'height')) &&
          v.length <= 32 && number.test(v) && Math.abs(+v) <= 100000) el.setAttribute(name,v);
        else if ((name === 'fill' || name === 'stroke') && v.length <= 80 && paint.test(v)) el.setAttribute(name,v);
        else if (Object.hasOwn(words,name) && words[name].test(v)) el.setAttribute(name,v);
        else if (name === 'd' && tag === 'path' && v.length <= 32000 && /^[MmZzLlHhVvCcSsQqTtAaEe\d.,+\s-]+$/u.test(v)) el.setAttribute(name,v);
        else if ((name === 'points' || name === 'stroke-dasharray') && v.length <= 12000 && spaceNum.test(v)) el.setAttribute(name,v);
        else if (name === 'transform' && v.length <= 256 &&
          /^(?:(?:translate|rotate|scale|matrix|skewX|skewY)\s*\([-+\d.,\seE]+\)\s*)+$/u.test(v)) el.setAttribute(name,v);
        // All other attributes, including style/filter, id/class/data, namespace
        // changes, href, on*, url() paint, and external references are discarded.
      }
    }
    if (!root || stack.length || !hasView) invalid();
    root.setAttribute('role','img'); root.setAttribute('aria-label','Mermaid diagram');
    root.setAttribute('font-family','Arial, sans-serif');
    return root;
  }

  const workerUrl = document.currentScript?.src ? new URL('mermaid-worker.js', document.currentScript.src).href : null;
  const queue = []; let worker, active, timer, idle;
  function stop() {
    if (worker) { worker.onmessage = worker.onerror = worker.onmessageerror = null; worker.terminate(); }
    worker = null;
  }
  function settle(payload, reset = false) {
    if (!active) return;
    clearTimeout(timer);
    if (reset) stop();
    const job = active; active = null;
    if (job.box.isConnected) {
      try {
        if (payload.error || !payload.svg) throw Error(payload.error || 'The local diagram renderer returned no diagram.');
        job.box.replaceChildren(geometry(payload.svg));
      } catch (e) { job.fail(e.message); }
    }
    queueMicrotask(pump);
  }
  function pump() {
    if (active) return;
    let next;
    while ((next = queue.shift()) && !next.box.isConnected) { /* preview was replaced */ }
    if (!next) {
      clearTimeout(idle); idle = setTimeout(stop, 1500);
      return;
    }
    clearTimeout(idle);
    active = next;
    try {
      if (!worker) {
        if (!workerUrl) throw Error('The local diagram renderer is unavailable.');
        worker = new Worker(workerUrl, { name:'omp-files-mermaid' });
        worker.onmessage = e => settle(e.data || {});
        worker.onerror = e => { e.preventDefault(); settle({error:'The local diagram renderer could not start.'}, true); };
        worker.onmessageerror = () => settle({error:'The local diagram renderer returned an unreadable result.'}, true);
      }
      const css = getComputedStyle(document.documentElement);
      const colors = {};
      for (const [key, name] of Object.entries({surface:'surface',raised:'surface-raised',edge:'edge',line:'secondary',ink:'ink',accent:'accent',canvas:'canvas'})) {
        colors[key] = css.getPropertyValue('--' + name).trim();
      }
      timer = setTimeout(() => settle({error:'Diagram layout exceeded 4 seconds.'}, true), 4000);
      worker.postMessage({source:active.source, colors});
    } catch { settle({error:'The local diagram renderer is unavailable.'}, true); }
  }
  function enqueue(box, source, fail) {
    // The Markdown fragment is installed synchronously by the Files panel.
    // Deduplicate detached work on rapid navigation before applying the limit.
    for (let i = queue.length - 1; i >= 0; --i) if (queue[i].wasConnected && !queue[i].box.isConnected) queue.splice(i, 1);
    if (queue.length >= 24) { fail('Too many diagrams are queued for preview.'); return; }
    const job = {box, source, fail};
    queue.push(job);
    queueMicrotask(() => { job.wasConnected = box.isConnected; pump(); });
  }
  window.ompFileMermaid = { enqueue, geometry };
})();
