import { isPlainObject } from './backend.mjs';
import { errorResult, refusalResult } from './tool.mjs';

export const ANNOTATE_TOOL_NAME = 'annotate_screen';
export const TOOL_NAME = ANNOTATE_TOOL_NAME;
export const TOOL_LABEL = 'Screen ink';
export const MAX_MARKS = 16;
export const MAX_STROKE_POINTS = 64;
export const MAX_NOTE_LENGTH = 200;
export const MAX_PAYLOAD_BYTES = 32 * 1024;
export const KINDS = Object.freeze(['pointer', 'arrow', 'circle', 'box', 'stroke', 'note']);
export const COLORS = Object.freeze(['blue', 'yellow', 'coral', 'green']);
const KIND_SET = new Set(KINDS);
const COLOR_SET = new Set(COLORS);

export const TOOL_DESCRIPTION = [
  'Show an authorized screen annotation for the active Live call: pointer, arrow, circle, box, stroke or note.',
  'When asked to show, point, explain visually or draw on screen, first call computer_use_linux screenshot without window_id, then annotate that image observation_id. Never click, type or change the underlying application to annotate.',
  'Only replace the whole scene with 1–16 marks, or clear it with op clear. Coordinates are pixels in the latest full-desktop screenshot image. A window-relative screenshot cannot anchor screen ink.',
  'Marks are display-only overlays and never input into applications. Stop or End clears them; local Clear always works without a model.',
].join(' ');

const POINT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['x', 'y'],
  properties: {
    x: { type: 'number' },
    y: { type: 'number' },
  },
});

export const ANNOTATE_PARAMETERS_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['op'],
  properties: {
    op: { type: 'string', enum: ['replace', 'clear'], description: 'replace paints one complete scene; clear removes the current ink without a screenshot.' },
    observation_id: { type: 'string', pattern: '^obs-[0-9]{1,12}$', description: 'Fresh full-desktop screenshot observation_id from computer_use_linux.' },
    marks: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_MARKS,
      description: 'All overlays for the scene; 1–16 marks.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'points'],
        properties: {
          kind: { type: 'string', enum: [...KINDS] },
          points: { type: 'array', minItems: 1, maxItems: MAX_STROKE_POINTS, items: POINT_SCHEMA },
          color: { type: 'string', enum: [...COLORS] },
          text: { type: 'string', minLength: 1, maxLength: MAX_NOTE_LENGTH },
        },
      },
    },
  },
});
export const TOOL_PARAMETERS_SCHEMA = ANNOTATE_PARAMETERS_SCHEMA;

function hasUnsafeText(value) {
  const text = String(value);
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
    if (code === 0x200e || code === 0x200f || (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069) || code === 0x2028 || code === 0x2029 ||
        (code >= 0xfff9 && code <= 0xfffb)) return true;
  }
  return false;
}

function validatePoint(value, where) {
  if (!isPlainObject(value)) return { error: `${where} must be an {x, y} object.` };
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('x') || !keys.includes('y')) return { error: `${where} must have only x and y.` };
  if (typeof value.x !== 'number' || typeof value.y !== 'number' ||
      !Number.isFinite(value.x) || !Number.isFinite(value.y)) return { error: `${where} needs finite numeric coordinates.` };
  return { ok: true, point: { x: value.x, y: value.y } };
}

const SHAPE_LENGTH = Object.freeze({ pointer: [1, 1], note: [1, 1], arrow: [2, 2], circle: [2, 2], box: [2, 2], stroke: [2, MAX_STROKE_POINTS] });

export function validateAnnotationParams(raw) {
  if (!isPlainObject(raw)) return { ok: false, error: 'Annotation parameters must be a plain object.' };
  if (raw.op === 'clear') {
    if (Object.keys(raw).length !== 1) return { ok: false, error: 'Clear accepts only op.' };
    return { ok: true, params: { op: 'clear' } };
  }
  if (raw.op !== 'replace') return { ok: false, error: 'Choose op replace or clear.' };
  const keys = Object.keys(raw);
  if (keys.some(key => !['op', 'observation_id', 'marks'].includes(key))) {
    return { ok: false, error: 'Annotation accepts only op, observation_id and marks.' };
  }
  if (typeof raw.observation_id !== 'string' || !/^obs-[0-9]{1,12}$/.test(raw.observation_id)) {
    return { ok: false, error: 'Pass the observation_id of a fresh full-desktop screenshot.' };
  }
  if (!Array.isArray(raw.marks) || raw.marks.length < 1 || raw.marks.length > MAX_MARKS) {
    return { ok: false, error: `Provide 1–${MAX_MARKS} marks.` };
  }
  const marks = [];
  let totalPoints = 0;
  for (const [index, mark] of raw.marks.entries()) {
    if (!isPlainObject(mark)) return { ok: false, error: `Mark ${index + 1} must be a plain object.` };
    const markKeys = Object.keys(mark);
    if (markKeys.some(key => !['kind', 'points', 'color', 'text'].includes(key))) {
      return { ok: false, error: `Mark ${index + 1} has an unsupported field.` };
    }
    if (!KIND_SET.has(mark.kind)) return { ok: false, error: `Mark ${index + 1} has an invalid kind.` };
    const color = mark.color === undefined ? 'blue' : mark.color;
    if (!COLOR_SET.has(color)) return { ok: false, error: `Mark ${index + 1} has an invalid color.` };
    if (mark.kind === 'note') {
      if (typeof mark.text !== 'string' || mark.text.length < 1 || mark.text.length > MAX_NOTE_LENGTH ||
          !mark.text.trim() || hasUnsafeText(mark.text)) {
        return { ok: false, error: 'A note needs 1–200 printable characters without control or bidi characters.' };
      }
    } else if (Object.hasOwn(mark, 'text')) {
      return { ok: false, error: 'Only a note mark may carry text.' };
    }
    if (!Array.isArray(mark.points)) return { ok: false, error: `Mark ${index + 1} needs points.` };
    const [min, max] = SHAPE_LENGTH[mark.kind];
    if (mark.points.length < min || mark.points.length > max) {
      return { ok: false, error: `${mark.kind} needs ${min === max ? min : `${min}–${max}`} points.` };
    }
    const points = [];
    for (const [pointIndex, point] of mark.points.entries()) {
      const checked = validatePoint(point, `Mark ${index + 1} point ${pointIndex + 1}`);
      if (checked.error) return { ok: false, error: checked.error };
      points.push(checked.point);
    }
    totalPoints += points.length;
    if (totalPoints > MAX_MARKS * MAX_STROKE_POINTS) return { ok: false, error: 'The drawing has too many points.' };
    marks.push({ kind: mark.kind, points, color, ...(mark.kind === 'note' ? { text: mark.text } : {}) });
  }
  const params = { op: 'replace', observation_id: raw.observation_id, marks };
  if (new TextEncoder().encode(JSON.stringify(params)).length > MAX_PAYLOAD_BYTES) {
    return { ok: false, error: 'The drawing exceeds the 32 KiB annotation limit. Use fewer or simpler marks.' };
  }
  return { ok: true, params };
}

export function registerScreenAnnotations(pi, transport, { getEpoch = () => 0, getSessionId = () => '' } = {}) {
  if (!pi || typeof pi.registerTool !== 'function') throw new TypeError('OMP extension API is required.');
  if (!transport || typeof transport.call !== 'function') throw new TypeError('A computer-use transport is required.');
  const main = ctx => ctx?.agent?.kind === 'main';
  pi.registerTool({
    name: ANNOTATE_TOOL_NAME,
    label: TOOL_LABEL,
    description: TOOL_DESCRIPTION,
    loadMode: 'essential',
    parameters: ANNOTATE_PARAMETERS_SCHEMA,
    approval: () => 'exec',
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      if (!main(ctx)) return refusalResult('Screen ink is available only to the main agent.');
      if (signal?.aborted) return refusalResult('The screen annotation request was cancelled.');
      const validation = validateAnnotationParams(params);
      if (!validation.ok) return refusalResult(validation.error);
      if (new TextEncoder().encode(JSON.stringify(validation.params)).length > MAX_PAYLOAD_BYTES) {
        return refusalResult('The drawing exceeds the 32 KiB annotation limit. Use fewer or simpler marks.');
      }
      const id = typeof toolCallId === 'string' && toolCallId.length > 0 && toolCallId.length <= 128 ? toolCallId : `annotate-${Date.now()}`;
      const epoch = Number.isSafeInteger(getEpoch()) ? getEpoch() : 0;
      const sessionId = typeof getSessionId() === 'string' ? getSessionId() :
        (typeof ctx?.sessionManager?.getSessionId === 'function' ? ctx.sessionManager.getSessionId() : '');
      const result = await transport.call({
        id, epoch, sessionId, action: ANNOTATE_TOOL_NAME, params: validation.params, signal, ctx,
      });
      if (!isPlainObject(result) || !Array.isArray(result.content)) {
        return errorResult(result?.error || 'The screen-ink transport returned no result.');
      }
      const content = [];
      for (const block of result.content.slice(0, 4)) {
        if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
          content.push({ type: 'text', text: block.text.slice(0, 64 * 1024) });
        }
      }
      if (!content.length) return errorResult('The screen-ink transport returned an empty result.');
      return { content, ...(result.isError === true && { isError: true }), ...(isPlainObject(result.details) && { details: result.details }) };
    },
  });
}
