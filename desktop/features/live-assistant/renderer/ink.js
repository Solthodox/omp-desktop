(function drawOmpScreenInk() {
  'use strict';

  const canvas = document.getElementById('ink-canvas');
  const ctx = canvas?.getContext?.('2d');
  if (!canvas || !ctx || !window.ompInk?.onScene) return;

  const COLORS = Object.freeze({
    blue: { stroke: '#5ba7ff', fill: 'rgba(91, 167, 255, 0.20)', light: '#d9ecff' },
    yellow: { stroke: '#ffd75e', fill: 'rgba(255, 215, 94, 0.20)', light: '#fff3c4' },
    coral: { stroke: '#ff7468', fill: 'rgba(255, 116, 104, 0.20)', light: '#ffd9d5' },
    green: { stroke: '#57dc8b', fill: 'rgba(87, 220, 139, 0.20)', light: '#d4ffe4' },
  });
  const BACKING = 'rgba(8, 10, 14, 0.78)';
  const FONT = '600 14px Inter, "Segoe UI", system-ui, sans-serif';

  function colorOf(mark) {
    return COLORS[mark.color] || COLORS.blue;
  }

  function drawPointer(point, color) {
    ctx.save();
    ctx.translate(point.x, point.y);
    ctx.beginPath();
    ctx.arc(0, 0, 13, 0, Math.PI * 2);
    ctx.lineWidth = 5;
    ctx.strokeStyle = BACKING;
    ctx.stroke();
    ctx.lineWidth = 2.8;
    ctx.strokeStyle = color.stroke;
    ctx.stroke();
    for (const [dx, dy] of [[0, -19], [0, 19], [-19, 0], [19, 0]]) {
      ctx.beginPath();
      ctx.moveTo(dx * 0.62, dy * 0.62);
      ctx.lineTo(dx, dy);
      ctx.lineWidth = 5;
      ctx.strokeStyle = BACKING;
      ctx.stroke();
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = color.stroke;
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(-3, -6);
    ctx.lineTo(-3, 10);
    ctx.lineTo(1.3, 6.4);
    ctx.lineTo(4.6, 13);
    ctx.lineTo(7.6, 11.4);
    ctx.lineTo(4.4, 5.2);
    ctx.lineTo(9.6, 4.6);
    ctx.closePath();
    ctx.fillStyle = color.light;
    ctx.fill();
    ctx.lineWidth = 2.6;
    ctx.strokeStyle = BACKING;
    ctx.stroke();
    ctx.restore();
  }

  function drawArrow(a, b, color) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const length = Math.hypot(dx, dy) || 1;
    const ux = dx / length, uy = dy / length;
    const head = Math.min(20, Math.max(8, length * 0.24));
    const half = head * 0.52;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.lineWidth = 6.4;
    ctx.lineCap = 'round';
    ctx.strokeStyle = BACKING;
    ctx.stroke();
    ctx.lineWidth = 3.2;
    ctx.strokeStyle = color.stroke;
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - ux * head - uy * half, b.y - uy * head + ux * half);
    ctx.lineTo(b.x - ux * head + uy * half, b.y - uy * head - ux * half);
    ctx.closePath();
    ctx.fillStyle = color.stroke;
    ctx.fill();
    ctx.lineWidth = 2.6;
    ctx.strokeStyle = BACKING;
    ctx.stroke();
  }

  function drawBoundedShape(kind, a, b, color) {
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    const w = Math.max(1, Math.abs(b.x - a.x)), h = Math.max(1, Math.abs(b.y - a.y));
    ctx.save();
    if (kind === 'box') {
      const radius = Math.min(10, w / 4, h / 4);
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, radius);
      ctx.fillStyle = color.fill;
      ctx.fill();
      ctx.lineWidth = 6;
      ctx.strokeStyle = BACKING;
      ctx.stroke();
      ctx.lineWidth = 2.8;
      ctx.strokeStyle = color.stroke;
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      ctx.fillStyle = color.fill;
      ctx.fill();
      ctx.lineWidth = 6;
      ctx.strokeStyle = BACKING;
      ctx.stroke();
      ctx.lineWidth = 2.8;
      ctx.strokeStyle = color.stroke;
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawStroke(points, color) {
    if (points.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let index = 1; index < points.length; index += 1) ctx.lineTo(points[index].x, points[index].y);
    ctx.lineWidth = 7;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = BACKING;
    ctx.stroke();
    ctx.lineWidth = 3.4;
    ctx.strokeStyle = color.stroke;
    ctx.stroke();
  }

  function wrapText(text, maxWidth) {
    const words = String(text).split(/\s+/u).filter(Boolean);
    const lines = [];
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth || !line) line = candidate;
      else { lines.push(line); line = word; }
      if (line.length > 200) line = line.slice(0, 200);
    }
    if (line) lines.push(line);
    return lines.slice(0, 8);
  }

  function drawNote(point, text, color, width, height) {
    ctx.save();
    ctx.font = FONT;
    const maxTextWidth = Math.max(80, Math.min(280, width - 28));
    const lines = wrapText(text, maxTextWidth - 42);
    const lineHeight = 18;
    const textWidth = Math.max(24, ...lines.map(line => ctx.measureText(line).width));
    const boxWidth = Math.min(width - 12, Math.max(76, textWidth + 46));
    const boxHeight = Math.min(height - 12, lines.length * lineHeight + 18);
    const x = Math.min(Math.max(6, point.x + 14), Math.max(6, width - boxWidth - 6));
    const y = Math.min(Math.max(6, point.y - boxHeight - 10), Math.max(6, height - boxHeight - 6));
    ctx.beginPath();
    ctx.roundRect(x, y, boxWidth, boxHeight, 11);
    ctx.fillStyle = BACKING;
    ctx.fill();
    ctx.lineWidth = 2.4;
    ctx.strokeStyle = color.stroke;
    ctx.stroke();
    ctx.beginPath();
    ctx.roundRect(x + 9, y + 10, 16, 16, 5);
    ctx.fillStyle = color.fill;
    ctx.fill();
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = color.stroke;
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x + 13, y + 18);
    ctx.lineTo(x + 17, y + 14);
    ctx.lineTo(x + 21, y + 18);
    ctx.lineTo(x + 17, y + 22);
    ctx.closePath();
    ctx.fillStyle = color.light;
    ctx.fill();
    ctx.fillStyle = '#f6f8fb';
    ctx.textBaseline = 'top';
    ctx.font = FONT;
    lines.forEach((line, index) => {
      ctx.fillText(line, x + 32, y + 10 + index * lineHeight);
    });
    ctx.restore();
  }

  function drawScene(scene) {
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const pixelWidth = Math.max(1, Math.round(scene.width * dpr));
    const pixelHeight = Math.max(1, Math.round(scene.height * dpr));
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    canvas.style.width = `${scene.width}px`;
    canvas.style.height = `${scene.height}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, scene.width, scene.height);
    for (const mark of scene.marks) {
      const color = colorOf(mark);
      if (mark.kind === 'pointer') drawPointer(mark.points[0], color);
      else if (mark.kind === 'arrow') drawArrow(mark.points[0], mark.points[1], color);
      else if (mark.kind === 'circle' || mark.kind === 'box') drawBoundedShape(mark.kind, mark.points[0], mark.points[1], color);
      else if (mark.kind === 'stroke') drawStroke(mark.points, color);
      else if (mark.kind === 'note') drawNote(mark.points[0], mark.text, color, scene.width, scene.height);
    }
    return scene.sequence;
  }

  let lastSequence = -1;
  window.ompInk.onScene(scene => {
    if (!scene || scene.sequence <= lastSequence) return;
    lastSequence = scene.sequence;
    const sequence = drawScene(scene);
    requestAnimationFrame(() => {
      if (sequence === lastSequence) window.ompInk.ack(sequence);
    });
  });
})();
