'use strict';

const { supportsPinnedFs } = require('../platform/pinned-dir.cjs');

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const MIN_METADATA_VERSION = '19.4.4';
const MIN_DAILY_CHAT_VERSION = '19.4.5';
const MIN_NATIVE_DESKTOP_VERSION = '19.4.7';

function parseSemver(input) {
  if (typeof input !== 'string') return null;
  const match = SEMVER_RE.exec(input.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] ? match[4].split('.') : [];
  return { major, minor, patch, prerelease };
}

function comparePrerelease(a, b) {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1; // stable > prerelease of same X.Y.Z
  if (b.length === 0) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    const ai = a[i];
    const bi = b[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

function compareSemver(a, b) {
  const pa = typeof a === 'string' ? parseSemver(a) : a;
  const pb = typeof b === 'string' ? parseSemver(b) : b;
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

function semverGte(version, minVersion) {
  const cmp = compareSemver(version, minVersion);
  return cmp !== null && cmp >= 0;
}

function supportsSessionMetadata(version, platform = process.platform) {
  return supportsPinnedFs(platform) && semverGte(version, MIN_METADATA_VERSION);
}

function supportsDailyChat(version, platform = process.platform) {
  return supportsPinnedFs(platform) && semverGte(version, MIN_DAILY_CHAT_VERSION);
}

function supportsNativeDesktopFeatures(version) {
  return semverGte(version, MIN_NATIVE_DESKTOP_VERSION);
}

function describeCapabilities(version, platform = process.platform) {
  return {
    metadata: supportsSessionMetadata(version, platform),
    dailyChat: supportsDailyChat(version, platform),
    nativeDesktop: supportsNativeDesktopFeatures(version),
  };
}

module.exports = {
  MIN_METADATA_VERSION,
  MIN_DAILY_CHAT_VERSION,
  MIN_NATIVE_DESKTOP_VERSION,
  parseSemver,
  compareSemver,
  semverGte,
  supportsSessionMetadata,
  supportsDailyChat,
  supportsNativeDesktopFeatures,
  describeCapabilities,
};
