'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseSemver,
  compareSemver,
  semverGte,
  supportsSessionMetadata,
  supportsDailyChat,
  supportsNativeDesktopFeatures,
  describeCapabilities,
} = require('./version-compat.cjs');

test('parseSemver and compareSemver handle stable, prerelease, build metadata, and invalid inputs', () => {
  assert.deepEqual(parseSemver('19.4.7'), { major: 19, minor: 4, patch: 7, prerelease: [] });
  assert.deepEqual(parseSemver('v19.5.0-canary.2+abc123'), { major: 19, minor: 5, patch: 0, prerelease: ['canary', '2'] });
  assert.equal(parseSemver(''), null);
  assert.equal(parseSemver('19.4'), null);
  assert.equal(parseSemver(null), null);

  assert.ok(compareSemver('19.4.8', '19.4.7') > 0);
  assert.ok(compareSemver('19.5.0-canary.1', '19.4.7') > 0);
  assert.ok(compareSemver('19.4.7-rc.1', '19.4.7') < 0);
  assert.ok(compareSemver('20.0.0', '19.99.99') > 0);
  assert.equal(compareSemver('19.4.7', '19.4.7'), 0);
  assert.equal(compareSemver('invalid', '19.4.7'), null);
});

test('capability gates enforce minimum OMP CLI versions while accepting all newer releases', () => {
  assert.equal(supportsSessionMetadata('19.4.3', 'linux'), false);
  assert.equal(supportsSessionMetadata('19.4.4', 'linux'), true);
  assert.equal(supportsSessionMetadata('19.4.7', 'linux'), true);
  assert.equal(supportsSessionMetadata('19.4.8', 'linux'), true);
  assert.equal(supportsSessionMetadata('20.1.0', 'linux'), true);
  assert.equal(supportsSessionMetadata('19.4.7', 'darwin'), true);
  assert.equal(supportsSessionMetadata('19.4.3', 'darwin'), false);
  assert.equal(supportsSessionMetadata('19.4.7', 'win32'), false);

  assert.equal(supportsDailyChat('19.4.4', 'linux'), false);
  assert.equal(supportsDailyChat('19.4.5', 'linux'), true);
  assert.equal(supportsDailyChat('19.4.7', 'linux'), true);
  assert.equal(supportsDailyChat('19.5.0-canary.1', 'linux'), true);
  assert.equal(supportsDailyChat('21.0.0', 'linux'), true);
  assert.equal(supportsDailyChat('19.4.5', 'darwin'), true);
  assert.equal(supportsDailyChat('19.4.4', 'darwin'), false);
  assert.equal(supportsDailyChat('19.4.7', 'win32'), false);

  assert.equal(supportsNativeDesktopFeatures('19.4.5'), false);
  assert.equal(supportsNativeDesktopFeatures('19.4.6'), false);
  assert.equal(supportsNativeDesktopFeatures('19.4.7-beta.1'), false);
  assert.equal(supportsNativeDesktopFeatures('19.4.7'), true);
  assert.equal(supportsNativeDesktopFeatures('19.4.8'), true);
  assert.equal(supportsNativeDesktopFeatures('19.5.0-canary.1'), true);
  assert.equal(supportsNativeDesktopFeatures('20.0.0'), true);
  assert.equal(semverGte('not-a-version', '19.4.7'), false);

  assert.deepEqual(describeCapabilities('19.4.8', 'linux'), {
    metadata: true,
    dailyChat: true,
    nativeDesktop: true,
  });
  assert.deepEqual(describeCapabilities('19.4.5', 'linux'), {
    metadata: true,
    dailyChat: true,
    nativeDesktop: false,
  });
});
