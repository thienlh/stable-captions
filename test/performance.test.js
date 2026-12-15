const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

require('../src/core/text-utils.js');
require('../src/core/rolling-merger.js');
require('../src/core/cue-lookup.js');
require('../src/core/json3-parser.js');
require('../src/core/disfluency.js');
require('../src/core/caption-normalizer.js');
require('../src/core/chunker.js');
require('../src/content/live-source.js');

const {
  TextUtils,
  CueLookup,
  Json3Parser,
  Disfluency,
  CaptionNormalizer,
  CaptionChunker,
  LiveDomSource,
} = globalThis.YTSC;

test('CueLookup O(1) sequential fast path matches binary search across gaps, overlaps, and seeks', () => {
  const lookup = new CueLookup();
  const cues = [
    { startMs: 100, endMs: 500, text: 'a' },
    { startMs: 500, endMs: 900, text: 'b' },
    { startMs: 1200, endMs: 1600, text: 'c' }, // gap 900..1200
    { startMs: 1400, endMs: 2000, text: 'd' }, // overlaps c at 1400..1600
  ];
  const brute = (t) => {
    let cand = null;
    for (const c of cues) if (c.startMs <= t) cand = c;
    return cand && t < cand.endMs ? cand : null;
  };
  // Forward sweep
  for (let t = 0; t <= 2200; t += 25) {
    assert.equal(lookup.atTime(cues, t), brute(t), `forward t=${t}`);
  }
  // Backward seeks and random jumps
  for (const t of [1500, 300, 1000, 1450, 50, 1999, 2000, 600]) {
    assert.equal(lookup.atTime(cues, t), brute(t), `seek t=${t}`);
  }
  // New cue list invalidates cached index
  const cues2 = [{ startMs: 0, endMs: 200, text: 'x' }];
  assert.equal(lookup.atTime(cues2, 100), cues2[0]);
});

test('ASCII fast paths preserve Unicode and Turkish locale casing fidelity', () => {
  assert.equal(TextUtils.comparableWord('“Xin chào!”'), 'xin chào');
  assert.equal(TextUtils.comparableWord('hello,'), 'hello');
  assert.equal(TextUtils.pauseAfter('hello'), null);
  assert.equal(TextUtils.pauseAfter('hello.'), 'sentence');
  assert.equal(TextUtils.pauseAfter('你好！'), 'sentence');
  assert.equal(TextUtils.sentenceIsComplete('done'), false);
  assert.equal(TextUtils.sentenceIsComplete('done.  '), true);
  assert.equal(TextUtils.sentenceIsComplete('done.\u3000'), true);
  assert.equal(TextUtils.sentenceIsComplete('終わり。\u3000'), true);
  assert.equal(TextUtils.sentenceIsComplete('done.\u202f'), true);

  const normalizer = new CaptionNormalizer();
  // Turkish dotted/dotless I must keep locale-aware casing
  const trWords = [
    { text: 'ISTANBUL', startMs: 0, endMs: 300 },
    { text: 'IS', startMs: 300, endMs: 600 },
    { text: 'BIG', startMs: 600, endMs: 900 },
    { text: 'TODAY', startMs: 900, endMs: 1200 },
  ];
  const trOut = normalizer.normalize(trWords, { language: 'tr' });
  assert.equal(trOut[1].text, 'ıs');
});

test('LiveDomSource ignores player-wide DOM churn outside the caption container', () => {
  const prevDoc = globalThis.document;
  const prevMO = globalThis.MutationObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  try {
    let observerCb = null;
    let rafCalls = 0;
    let queryCalls = 0;
    const captionChild = { nodeType: 3 };
    const scrubber = { nodeType: 1 };
    const container = {
      isConnected: true,
      contains: (node) => node === captionChild,
      querySelectorAll: () => [{ textContent: 'hello world' }],
    };
    const player = { isConnected: true };
    globalThis.document = {
      body: player,
      querySelector: (sel) => {
        if (sel === '.ytp-caption-window-container') { queryCalls++; return container; }
        if (sel === '.html5-video-player') return player;
        return null;
      },
    };
    globalThis.MutationObserver = class {
      constructor(cb) { observerCb = cb; }
      observe() {}
      disconnect() {}
    };
    globalThis.requestAnimationFrame = () => ++rafCalls;
    globalThis.cancelAnimationFrame = () => {};

    const source = new LiveDomSource({ onChunk: () => {} });
    source.start();
    assert.equal(queryCalls, 1, 'initial read finds and caches container');

    // Unrelated player mutations (scrubber/timer/tooltips) must not schedule rAF
    observerCb([{ target: scrubber }, { target: player }]);
    assert.equal(rafCalls, 0, 'unrelated player mutations ignored');

    // Mutation inside the caption container wakes the reader
    observerCb([{ target: captionChild }]);
    assert.equal(rafCalls, 1, 'caption container mutation schedules a read');

    // Detached container re-enables wakeups so replacement container is found
    source.frame = 0;
    container.isConnected = false;
    observerCb([{ target: player }]);
    assert.equal(rafCalls, 2, 'detached container wakes reader to re-attach');

    source.stop();
  } finally {
    globalThis.document = prevDoc;
    globalThis.MutationObserver = prevMO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test('LiquidGlass caches connected video, static WebGL2 uniforms, and WebGPU bindGroupLayout', () => {
  const { LiquidGlass } = require('../src/content/liquid-glass.js');
  const prevDoc = globalThis.document;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  const prevMO = globalThis.MutationObserver;
  const prevMM = globalThis.matchMedia;
  const prevCS = globalThis.getComputedStyle;
  try {
    let videoQueries = 0;
    let computedStyleCalls = 0;
    const uniformCounts = {};
    const gl = new Proxy({
      getShaderParameter: () => true,
      getProgramParameter: () => true,
      getAttribLocation: () => 0,
      getUniformLocation: (_p, name) => name,
      createProgram: () => ({}),
      createShader: () => ({}),
      uniform1f: (name) => { uniformCounts[name] = (uniformCounts[name] || 0) + 1; },
      uniform3f: (name) => { uniformCounts[name] = (uniformCounts[name] || 0) + 1; },
      getExtension: () => ({ loseContext() {} }),
    }, { get: (t, k) => (k in t ? t[k] : typeof k === 'string' && /^[A-Z_0-9]+$/.test(k) ? k : () => {}) });

    const rect = (x, y, w, h) => () => ({ left: x, top: y, width: w, height: h, right: x + w, bottom: y + h });
    const classList = (...init) => {
      const s = new Set(init);
      return { add: (c) => s.add(c), remove: (c) => s.delete(c), contains: (c) => s.has(c), toggle: (c, on) => (on ? s.add(c) : s.delete(c)) };
    };
    const video = {
      isConnected: true,
      videoWidth: 1920,
      videoHeight: 1080,
      readyState: 4,
      paused: false,
      ended: false,
      currentTime: 1,
      getBoundingClientRect: rect(0, 0, 1280, 720),
      addEventListener() {},
      removeEventListener() {},
      requestVideoFrameCallback: () => 1,
      cancelVideoFrameCallback() {},
    };
    const overlayEl = { isConnected: true, classList: classList('ytsc-visible'), getBoundingClientRect: rect(400, 600, 480, 50) };
    const player = {
      isConnected: true,
      classList: classList(),
      getBoundingClientRect: rect(0, 0, 1280, 720),
      contains: (node) => node === video,
      insertBefore() {},
      querySelector: (sel) => {
        if (sel === '.ytp-hdr-quality-badge') return null;
        videoQueries++;
        return video;
      },
    };
    const html = { dataset: { ytscStyle: 'frosted', ytscFrostedWindow: 'lens', ytscEnabled: 'true' } };
    const frames = [];
    globalThis.document = {
      documentElement: html,
      createElement: () => ({
        setAttribute() {},
        addEventListener() {},
        classList: classList(),
        style: {},
        remove() {},
        getContext: () => gl,
      }),
    };
    globalThis.getComputedStyle = () => { computedStyleCalls++; return { fontSize: '24px' }; };
    globalThis.MutationObserver = class { observe() {} disconnect() {} };
    globalThis.requestAnimationFrame = (fn) => frames.push(fn);
    globalThis.cancelAnimationFrame = () => {};
    globalThis.matchMedia = () => ({ matches: false });

    const glass = new LiquidGlass();
    glass.attach(player, overlayEl);
    let now = 1000;
    for (let i = 0; i < 10 && frames.length; i++) {
      now += 16;
      video.currentTime += 0.016;
      frames.shift()(now);
    }

    assert.equal(videoQueries, 1, 'video element queried once and reused while connected');
    assert.equal(computedStyleCalls, 1, 'fontSize computed once per kick, not on every settle frame');
    assert.equal(uniformCounts.uZoom, 1, 'static lens uniforms uploaded once at init');
    assert.equal(uniformCounts.uLightFx, 1, 'static speaker-light constants uploaded once at init');
    assert.ok(uniformCounts.uRadius >= 5, 'dynamic uniforms still update per frame');

    // Verify shader interior fast path is present in both GLSL and WGSL
    const src = fs.readFileSync(path.join(root, 'src/content/liquid-glass.js'), 'utf8');
    assert.match(src, /if \(d <= -max\(uBezel, 3\.6\)\)/, 'both shaders keep the flat-interior fast path');

    glass.destroy();
  } finally {
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
    globalThis.MutationObserver = prevMO;
    globalThis.matchMedia = prevMM;
    globalThis.getComputedStyle = prevCS;
  }
});

test('Json3Parser words stay monomorphic without delete-induced internal flags', () => {
  const parser = new Json3Parser();
  const words = parser.parseWords({
    events: [{
      tStartMs: 0,
      dDurationMs: 1000,
      wWinId: 1,
      segs: [{ utf8: 'Hello', tOffsetMs: 0 }, { utf8: ' world', tOffsetMs: 400 }],
    }],
  }, { asr: true });
  assert.equal(words.length, 2);
  assert.equal('timed' in words[0], false);
  assert.equal('lastStartMs' in words[0], false);

  // Mid-word join does not treat non-whitespace C0 controls as spaces
  assert.equal(parser._joinsMidWord({ utf8: 'hel\x01' }, { utf8: 'lo' }), true);
  assert.equal(parser._joinsMidWord({ utf8: 'hel' }, { utf8: ' lo' }), false);

  // Oversized untimed manual cues drop lineBreak without calling delete on word objects
  const parserSrc = fs.readFileSync(path.join(root, 'src/core/json3-parser.js'), 'utf8');
  assert.doesNotMatch(parserSrc, /\bdelete\s+word\./);
  const longManual = parser.parseWords({
    events: [{
      tStartMs: 0,
      dDurationMs: 4000,
      wWinId: 1,
      segs: [{ utf8: 'This is a very long manual subtitle line that exceeds sixty four\ncharacters across two lines' }],
    }],
  }, { asr: false });
  assert.ok(longManual.length > 10);
  assert.equal(longManual.some((w) => 'lineBreak' in w), false);

  const disfluency = new Disfluency();
  const normalizer = new CaptionNormalizer();
  const chunker = new CaptionChunker();
  const chunks = chunker.build(normalizer.normalize(disfluency.clean(words, { language: 'en' }), { language: 'en' }), { language: 'en' });
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].text, 'Hello world');
});

test('StableCaptionsController aborts obsolete fetches on navigation and caches connected player/CC nodes', async () => {
  require('../src/content/track-provider.js');
  require('../src/content/tap-cache.js');
  require('../src/content/language-switcher.js');
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  try {
    let search = '?v=A';
    globalThis.location = {
      get search() { return search; },
      get pathname() { return '/watch'; },
      get href() { return `https://www.youtube.com/watch${search}`; },
    };
    const ccBtn = { isConnected: true, getAttribute: () => 'true' };
    const player = { isConnected: true, classList: { contains: () => false } };
    let closestCalls = 0;
    let ccQueries = 0;
    const video = {
      isConnected: true,
      paused: false,
      currentTime: 0.1,
      closest: () => { closestCalls++; return player; },
    };
    const frames = [];
    globalThis.document = {
      documentElement: { dataset: { ytscEnabled: 'true' } },
      querySelector: (sel) => {
        if (sel.includes('.ytp-subtitles-button')) { ccQueries++; return ccBtn; }
        if (sel === 'video.html5-main-video') return video;
        return null;
      },
      getElementById: () => null,
      addEventListener() {},
    };
    globalThis.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
    globalThis.cancelAnimationFrame = () => {};
    // Load main.js without auto-starting (window is not set yet on first require)
    require('../src/content/main.js');
    globalThis.window = globalThis;
    const { StableCaptionsController, TrackProvider } = globalThis.YTSC;

    const signals = [];
    const resolvers = [];
    const provider = Object.assign(new TrackProvider(), {
      getTracksWithSource: () => ({ tracks: [{ baseUrl: `https://yt/api/timedtext?v=${search.slice(3)}` }], source: 'test' }),
      pickBest: (tracks) => tracks[0],
      fetchJson3(_track, _fmt, opts) {
        signals.push(opts?.signal);
        return new Promise((resolve) => { resolvers.push(resolve); });
      },
    });
    const controller = new StableCaptionsController({
      provider,
      parser: { parseWords: () => [{ text: 'hi', startMs: 0, endMs: 5000 }] },
      chunker: { build: (w) => [{ text: 'hi', startMs: 0, endMs: 5000, words: w }] },
      disfluency: { clean: (w) => w },
      overlay: { mount() {}, render() {}, clear() {}, destroy() {} },
      pollMs: 1,
    });

    controller.reload();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, false);

    // Navigate to video B: video A's in-flight fetch must be aborted immediately
    search = '?v=B';
    controller.reload();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(signals[0].aborted, true, 'obsolete fetch aborted on navigation');
    assert.equal(signals.length, 2);
    assert.equal(signals[1].aborted, false);

    // Resolve video B and run 20 playback frames: ccButton & player must each be queried only once
    resolvers[1]({});
    await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 20 && frames.length; i++) {
      video.currentTime += 0.016;
      frames.shift()();
    }
    assert.equal(ccQueries, 1, 'connected CC button cached across all 20 playback frames');
    assert.equal(closestCalls, 1, 'connected player element cached across all 20 playback frames');
    controller.release('idle');
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});
