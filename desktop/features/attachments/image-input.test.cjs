const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validatePngImages, MAX_IMAGE_BYTES } = require('./image-input.cjs');

test('accepts two distinct marked PNGs without changing their bytes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp png input '));
  try {
    const corpus = path.join(root, 'corpus');
    execFileSync('python3', ['-B', 'scripts/make_file_fixture.py', corpus],
      { cwd: path.resolve(__dirname, '../../..'), timeout: 15000 });
    const paths = ['North project', 'South project'].map(project => path.join(corpus, project, 'nested', 'tile.png'));
    const input = paths.map(file => ({ type: 'image', mimeType: 'image/png', data: fs.readFileSync(file).toString('base64') }));
    const accepted = validatePngImages(input);
    assert.deepEqual(accepted, input);
    assert.notEqual(accepted[0].data, accepted[1].data);
    assert.equal(validatePngImages(undefined), undefined);
    assert.deepEqual(validatePngImages([]), []);
    assert.deepEqual(paths.map(file => fs.readFileSync(file).toString('base64')), input.map(item => item.data));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('rejects oversize, malformed, misdeclared and excessive image input before dispatch', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
  const image = { type: 'image', mimeType: 'image/png', data: png.toString('base64') };
  const hugeDimensions = Buffer.from(png);
  hugeDimensions.writeUInt32BE(50000, 16);
  hugeDimensions.writeUInt32BE(50000, 20);
  for (const bad of [
    { ...image, data: image.data + '=' },
    { ...image, mimeType: 'image/jpeg' },
    { ...image, data: Buffer.from('not a png').toString('base64') },
    { ...image, data: 'A'.repeat(Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4) },
    { ...image, data: hugeDimensions.toString('base64') },
  ]) assert.throws(() => validatePngImages([bad]), /valid PNG/);
  assert.throws(() => validatePngImages(Array(5).fill(image)), /at most four/);
  assert.throws(() => validatePngImages('image'), /at most four/);
});
