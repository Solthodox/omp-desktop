'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyAttachmentFile,
  formatAttachmentBytes,
  formatAttachedFilesPrompt,
  extractAttachedFilesFromText,
} = require('./file-attachments.js');

test('classifyAttachmentFile maps common extensions and MIME types to distinct categories and badges', () => {
  assert.deepEqual(classifyAttachmentFile('contract.sol'), { category: 'code', badge: 'SOL', ext: 'sol' });
  assert.deepEqual(classifyAttachmentFile('spec.pdf', 'application/pdf'), { category: 'pdf', badge: 'PDF', ext: 'pdf' });
  assert.deepEqual(classifyAttachmentFile('demo.mp4', 'video/mp4'), { category: 'video', badge: 'MP4', ext: 'mp4' });
  assert.deepEqual(classifyAttachmentFile('voice.wav', 'audio/wav'), { category: 'audio', badge: 'WAV', ext: 'wav' });
  assert.deepEqual(classifyAttachmentFile('config.json', 'application/json'), { category: 'data', badge: 'JSON', ext: 'json' });
  assert.deepEqual(classifyAttachmentFile('notes.md'), { category: 'doc', badge: 'MD', ext: 'md' });
  assert.deepEqual(classifyAttachmentFile('bundle.tar.gz'), { category: 'archive', badge: 'GZ', ext: 'gz' });
  assert.deepEqual(classifyAttachmentFile('budget.xlsx'), { category: 'spreadsheet', badge: 'XLSX', ext: 'xlsx' });
  assert.deepEqual(classifyAttachmentFile('photo.webp', 'image/webp'), { category: 'image', badge: 'WEBP', ext: 'webp' });
  assert.deepEqual(classifyAttachmentFile('Makefile'), { category: 'file', badge: 'FILE', ext: '' });
});

test('formatAttachmentBytes produces compact human-readable sizes', () => {
  assert.equal(formatAttachmentBytes(512), '512 B');
  assert.equal(formatAttachmentBytes(2048), '2.0 KB');
  assert.equal(formatAttachmentBytes(15 * 1024), '15 KB');
  assert.equal(formatAttachmentBytes(3.5 * 1024 * 1024), '3.5 MB');
});

test('formatAttachedFilesPrompt and extractAttachedFilesFromText round-trip in-project and external files', () => {
  const files = [
    { name: 'Vault.sol', path: '/repo/contracts/Vault.sol' },
    { name: 'report.pdf', path: '/home/user/Downloads/report.pdf' },
  ];
  const prompt = formatAttachedFilesPrompt('Please audit these.', files, '/repo');
  assert.equal(prompt, '[Attached file: contracts/Vault.sol]\n[Attached file: /home/user/Downloads/report.pdf]\n\nPlease audit these.');

  const parsed = extractAttachedFilesFromText(prompt);
  assert.equal(parsed.text, 'Please audit these.');
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.files[0].name, 'Vault.sol');
  assert.equal(parsed.files[0].category, 'code');
  assert.equal(parsed.files[0].badge, 'SOL');
  assert.equal(parsed.files[1].name, 'report.pdf');
  assert.equal(parsed.files[1].category, 'pdf');

  const filesOnly = formatAttachedFilesPrompt('', [files[0]], '/repo');
  assert.equal(filesOnly, '[Attached file: contracts/Vault.sol]');
  assert.equal(extractAttachedFilesFromText(filesOnly).text, '');

  const withSkill = extractAttachedFilesFromText('/skill:video-inspect [Attached file: /home/user/finalvideo.mp4]\n\nPlease edit this.');
  assert.equal(withSkill.text, '/skill:video-inspect\n\nPlease edit this.');
  assert.equal(withSkill.files.length, 1);
  assert.equal(withSkill.files[0].name, 'finalvideo.mp4');
  assert.equal(withSkill.files[0].category, 'video');
  assert.equal(withSkill.files[0].badge, 'MP4');
});
