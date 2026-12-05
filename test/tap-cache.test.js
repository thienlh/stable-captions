const test = require('node:test');
const assert = require('node:assert/strict');

const { TapCache } = require('../src/content/tap-cache.js');

const entry = (videoId, url, body = '{}') => ({ videoId, url, body });

test.beforeEach(() => {
  globalThis.window = globalThis.window || {};
  delete globalThis.window.__ytscTimedtext;
});

test('remember deduplicates by url and enforces entry limit', () => {
  const cache = new TapCache({ limit: 2, charLimit: 1000 });
  cache.remember(entry('A', 'u1', '11'));
  cache.remember(entry('A', 'u2', '22'));
  cache.remember(entry('A', 'u1', '11-new'));
  assert.deepEqual(cache.entries.map((e) => [e.url, e.body]), [['u2', '22'], ['u1', '11-new']]);

  cache.remember(entry('A', 'u3', '33'));
  assert.deepEqual(cache.entries.map((e) => e.url), ['u1', 'u3']);
});

test('oversized response is evicted and cleared from window.__ytscTimedtext', () => {
  const cache = new TapCache({ limit: 4, charLimit: 10 });
  const big = entry('A', 'u-big', 'x'.repeat(20));
  globalThis.window.__ytscTimedtext = big;

  cache.remember(big);
  assert.equal(cache.entries.length, 0);
  assert.equal(globalThis.window.__ytscTimedtext, undefined);
});

test('prune drops entries and global reference belonging to another video', () => {
  const cache = new TapCache();
  const old = entry('A', 'u1', 'abc');
  globalThis.window.__ytscTimedtext = old;
  cache.remember(old);

  cache.prune('B');
  assert.equal(cache.entries.length, 0);
  assert.equal(globalThis.window.__ytscTimedtext, undefined);
});

test('resume prefers the matching resumeUrl and falls back to the newest entry for that video', () => {
  const cache = new TapCache();
  cache.remember(entry('A', 'u1', '1'));
  cache.remember(entry('A', 'u2', '2'));

  assert.equal(cache.resume('A', 'u1')?.url, 'u1');
  assert.equal(cache.resume('A', 'missing')?.url, 'u2');
  assert.equal(cache.resume('B', 'u1'), null);
});
