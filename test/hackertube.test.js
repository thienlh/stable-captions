const test = require('node:test');
const assert = require('node:assert/strict');
const manifest = require('../manifest.json');
require('../src/content/main.js');

const { StableCaptionsController } = globalThis.YTSC;

function videoIdAt(url) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { value: new URL(url), configurable: true });
  try {
    return StableCaptionsController.prototype.currentVideoId();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'location', previous);
    else delete globalThis.location;
  }
}

test('video IDs come from YouTube watch pages and privacy-enhanced embeds', () => {
  assert.equal(videoIdAt('https://www.youtube.com/watch?v=mScpHTIi-kM'), 'mScpHTIi-kM');
  assert.equal(videoIdAt('https://www.youtube-nocookie.com/embed/mScpHTIi-kM?rel=0&autoplay=1'), 'mScpHTIi-kM');
  assert.equal(videoIdAt('https://www.youtube.com/'), null);
  assert.equal(videoIdAt('https://www.youtube-nocookie.com/embed/'), null);
  assert.equal(videoIdAt('https://hackertube.org/watch/mScpHTIi-kM'), null);
});

test('every caption content script runs in HackerTube\'s YouTube iframe without injecting into non-embed youtube.com subframes or double-matching top-level embeds', () => {
  const matchPattern = (pattern, url) => {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(url);
  };
  const matchesEntry = (entry, url, isTopFrame) => {
    if (!isTopFrame && !entry.all_frames) return false;
    if (!entry.matches.some((p) => matchPattern(p, url))) return false;
    if (entry.exclude_matches?.some((p) => matchPattern(p, url))) return false;
    return true;
  };

  const embedScripts = manifest.content_scripts.filter((s) => s.matches.includes('https://www.youtube-nocookie.com/embed/*'));
  const topScripts = manifest.content_scripts.filter((s) => s.matches.includes('https://www.youtube.com/*'));
  assert.equal(embedScripts.length, 3, 'bridge, tap, and main run in embed iframes');
  for (const script of embedScripts) {
    assert.equal(script.all_frames, true);
    assert.ok(script.matches.includes('https://www.youtube.com/embed/*'));
  }
  assert.equal(topScripts.length, 3, 'bridge, tap, and main run on top-level youtube.com');
  for (const script of topScripts) {
    assert.equal(script.all_frames, false, 'non-embed youtube.com iframes (e.g. live chat) stay untouched');
    assert.ok(script.exclude_matches?.includes('https://www.youtube.com/embed/*'));
  }

  // Each phase (bridge, tap, main) must match exactly once on watch pages and top-level/framed embeds,
  // and zero times on non-embed youtube.com iframes like live chat.
  for (const [url, isTop, expected] of [
    ['https://www.youtube.com/watch?v=abc', true, 3],
    ['https://www.youtube.com/embed/abc', true, 3],
    ['https://www.youtube.com/embed/abc', false, 3],
    ['https://www.youtube-nocookie.com/embed/abc', false, 3],
    ['https://www.youtube.com/live_chat?v=abc', false, 0],
  ]) {
    const hits = manifest.content_scripts.filter((entry) => matchesEntry(entry, url, isTop));
    assert.equal(hits.length, expected, `${url} (top=${isTop}) should match ${expected} script phases`);
  }

  assert.ok(manifest.host_permissions.includes('https://www.youtube-nocookie.com/*'));
  assert.ok(manifest.host_permissions.includes('https://hackertube.org/*'));
  assert.ok(manifest.web_accessible_resources[0].matches.includes('https://www.youtube-nocookie.com/*'));
});
