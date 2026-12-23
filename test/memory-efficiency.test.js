const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

require('../src/core/text-utils.js');
require('../src/core/rolling-merger.js');
require('../src/core/compact-timeline.js');
require('../src/core/cue-lookup.js');
require('../src/core/json3-parser.js');
require('../src/core/disfluency.js');
require('../src/core/caption-normalizer.js');
require('../src/core/chunker.js');
require('../src/content/track-provider.js');
require('../src/content/tap-cache.js');
require('../src/content/language-switcher.js');
require('../src/content/live-source.js');

const {
  CompactWords,
  CompactCues,
  CueLookup,
  Json3Parser,
  CaptionChunker,
  TrackProvider,
  TapCache,
  LiveDomSource,
} = globalThis.YTSC;

test('CompactWords and CompactCues round-trip flags, Unicode, speaker turns, and preserve CueLookup identity', () => {
  const words = [
    { text: 'Xin', startMs: 100, endMs: 400, speakerStart: true, estimated: true, preserveLine: true, cueStart: true },
    { text: 'chào!', startMs: 400, endMs: 900, lineBreak: true, estimated: true, preserveLine: true },
    { text: '♪', startMs: 1500, endMs: 2200, standalone: true },
  ];
  const packedWords = CompactWords.from(words);
  assert.equal(packedWords.length, 3);
  assert.ok(packedWords.startMs instanceof Uint32Array, 'integer timestamps pack into Uint32Array');
  assert.deepEqual(packedWords.toArray(), words);

  const chunks = [
    { startMs: 100, endMs: 1400, text: '>> Xin chào!', words: words.slice(0, 2), index: 0, speakerTurn: 0 },
    { startMs: 1500, endMs: 2500, text: '♪', words: words.slice(2), index: 1, speakerTurn: 0 },
  ];
  const packedCues = CompactCues.from(chunks, words, packedWords);
  assert.equal(packedCues.length, 2);
  assert.equal(packedCues._words, packedWords, 'reuses source CompactWords when all words are unchanged');
  assert.deepEqual(packedCues.toArray(), chunks);
  assert.deepEqual(packedCues[0], chunks[0]);

  // Strict clean verbatim omits ">> " in materialized cue.text while preserving speakerStart and speakerTurn.
  const noMarkerChunks = [
    { startMs: 100, endMs: 1400, text: 'Xin chào!', words: words.slice(0, 2), index: 0, speakerTurn: 0 },
    { startMs: 1500, endMs: 2500, text: '♪', words: words.slice(2), index: 1, speakerTurn: 0 },
  ];
  const strictPacked = CompactCues.from(noMarkerChunks, words, packedWords, { speakerMarkers: false });
  assert.equal(strictPacked._words, packedWords);
  assert.deepEqual(strictPacked.toArray(), noMarkerChunks);
  assert.equal(strictPacked[0].words[0].speakerStart, true);

  const deltaRaw = [
    { text: 'um', startMs: 0, endMs: 100, speakerStart: true },
    { text: 'xin', startMs: 100, endMs: 400 },
    { text: 'chào!', startMs: 400, endMs: 900 },
    { text: 'bạn', startMs: 900, endMs: 1200 },
  ];
  const packedDeltaRaw = CompactWords.from(deltaRaw);
  const deltaStrictChunks = [{
    startMs: 100,
    endMs: 1700,
    text: 'Xin chào! bạn',
    words: [{ ...deltaRaw[1], text: 'Xin', speakerStart: true }, deltaRaw[2], deltaRaw[3]],
    index: 0,
    speakerTurn: 0,
  }];
  const deltaStrict = CompactCues.from(deltaStrictChunks, deltaRaw, packedDeltaRaw, { speakerMarkers: false });
  assert.ok(deltaStrict._wordMap instanceof Uint16Array);
  assert.deepEqual(deltaStrict.toArray(), deltaStrictChunks);

  const lookup = new CueLookup();
  const firstHit = lookup.atTime(packedCues, 250);
  const secondHit = lookup.atTime(packedCues, 600);
  assert.equal(firstHit, secondHit, 'consecutive frames in the same cue return the exact same object reference');
  assert.equal(lookup.atTime(packedCues, 1450), null, 'gap returns null');
  assert.equal(lookup.atTime(packedCues, 1800).text, '♪');
  assert.equal(lookup.atTime(packedCues, 300).text, '>> Xin chào!', 'backward seek finds earlier cue');

  // Non-integer timestamps fall back cleanly to Float64Array without losing precision.
  const frac = CompactWords.from([{ text: 'a', startMs: 12.5, endMs: 45.75 }]);
  assert.ok(frac.startMs instanceof Float64Array);
  assert.deepEqual(frac.toArray(), [{ text: 'a', startMs: 12.5, endMs: 45.75 }]);

  // Delta-sharing: when Clean Verbatim drops a filler and capitalizes one word,
  // unchanged words stay referenced via wordMap while only the modified word is stored in overrides.
  const raw = [
    { text: 'um', startMs: 0, endMs: 200 },
    { text: 'hello', startMs: 200, endMs: 500 },
    { text: 'calm', startMs: 500, endMs: 800 },
    { text: 'world.', startMs: 800, endMs: 1100 },
  ];
  const packedRaw = CompactWords.from(raw);
  const cleanedChunks = [{
    startMs: 200,
    endMs: 1600,
    text: 'Hello calm world.',
    words: [{ ...raw[1], text: 'Hello' }, raw[2], raw[3]],
    index: 0,
  }];
  const deltaCues = CompactCues.from(cleanedChunks, raw, packedRaw);
  assert.equal(deltaCues._words, packedRaw, 'shares raw CompactWords');
  assert.ok(deltaCues._wordMap instanceof Uint16Array, 'uses compact Uint16Array wordMap');
  assert.equal(deltaCues._overrides.length, 1, 'stores only the 1 modified word in overrides');
  assert.deepEqual(deltaCues.toArray(), cleanedChunks);

  // Resynchronization after >32 consecutive modified words (e.g. normalized shouting run):
  // all later unchanged words still share packedSourceWords instead of repacking the whole track.
  const longRaw = Array.from({ length: 600 }, (_, i) => ({
    text: i < 40 ? `SHOUT${i}` : `word${i}`,
    startMs: i * 300,
    endMs: i * 300 + 250,
  }));
  const packedLong = CompactWords.from(longRaw);
  const longEdited = longRaw.map((w, i) => (i < 40 ? { ...w, text: w.text.toLowerCase() } : w));
  const longChunks = [];
  for (let i = 0; i < longEdited.length; i += 5) {
    const slice = longEdited.slice(i, i + 5);
    longChunks.push({
      startMs: slice[0].startMs,
      endMs: slice.at(-1).endMs,
      text: slice.map((w) => w.text).join(' '),
      words: slice,
      index: longChunks.length,
    });
  }
  const longCues = CompactCues.from(longChunks, longRaw, packedLong);
  assert.equal(longCues._words, packedLong, 'resyncs after 40 consecutive edits and shares source buffer');
  assert.equal(longCues._overrides.length, 40, 'only the 40 modified words are stored in overrides');
  assert.deepEqual(longCues.toArray(), longChunks);
});

test('CueLookup.reset drops _lastCues so released timelines are not pinned in memory', () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  try {
    globalThis.document = { documentElement: { dataset: { ytscEnabled: 'true' } }, querySelector: () => null };
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    require('../src/content/main.js');
    globalThis.window = globalThis;
    const { StableCaptionsController } = globalThis.YTSC;

    const controller = new StableCaptionsController({
      provider: {},
      overlay: { mount() {}, render() {}, clear() {}, destroy() {}, resetSpeaker() {} },
    });
    controller.noteLoadedCaption = () => {};
    controller.attachVideo = () => {};
    controller.cleanEnabled = () => false;

    const payload = {
      events: [{ tStartMs: 0, dDurationMs: 1000, wWinId: 1, segs: [{ utf8: 'Hello' }, { utf8: ' world', tOffsetMs: 300 }] }],
    };
    controller.useTimeline(payload, 'https://www.youtube.com/api/timedtext?v=A&lang=en&kind=asr', 'test', 'tap', 'A');
    assert.ok(controller.words instanceof CompactWords);
    assert.ok(controller.cues instanceof CompactCues);
    assert.equal(controller.lookup.atTime(controller.cues, 200).text, 'Hello world');
    assert.equal(controller.lookup._lastCues, controller.cues);

    controller.release('idle');
    assert.equal(controller.lookup._lastCues, null, 'release clears CueLookup._lastCues');
    assert.equal(controller.lookup._lastIndex, -1);
    assert.deepEqual(controller.cues, []);
    assert.deepEqual(controller.words, []);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test('TapCache.compact releases raw JSON3 body and global bridge while preserving instant reload', () => {
  globalThis.window = globalThis.window || {};
  const cache = new TapCache();
  const entry = { url: 'https://yt/api/timedtext?v=A&lang=en', body: '{"events":[...]}', videoId: 'A', lang: 'en' };
  globalThis.window.__ytscTimedtext = entry;
  cache.remember(entry);

  const packed = CompactWords.from([{ text: 'hi', startMs: 0, endMs: 500 }]);
  cache.compact(entry, packed);

  assert.equal(cache.entries.length, 1);
  assert.equal(cache.entries[0].body, '', 'raw JSON3 body dropped from TapCache');
  assert.equal(cache.entries[0].words, packed, 'compact words retained for Shift+L / off->on');
  assert.equal(globalThis.window.__ytscTimedtext.body, '', 'raw JSON3 body dropped from window.__ytscTimedtext');
  assert.equal(globalThis.window.__ytscTimedtext.words, packed);
  delete globalThis.window.__ytscTimedtext;
});

test('LiquidGlass releases GPU context on style/level switch, tab hide, and deletes compiled shaders after linking', () => {
  const { LiquidGlass } = require('../src/content/liquid-glass.js');
  const prevDoc = globalThis.document;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  const prevMO = globalThis.MutationObserver;
  const prevMM = globalThis.matchMedia;
  const prevCS = globalThis.getComputedStyle;
  try {
    let loseCalls = 0;
    let deletedShaders = 0;
    let detachedShaders = 0;
    let visibilityHandler = null;
    const gl = new Proxy({
      getShaderParameter: () => true,
      getProgramParameter: () => true,
      getAttribLocation: () => 0,
      getUniformLocation: (_p, name) => name,
      createProgram: () => ({}),
      createShader: () => ({}),
      detachShader: () => { detachedShaders++; },
      deleteShader: () => { deletedShaders++; },
      getExtension: (n) => (n === 'WEBGL_lose_context' ? { loseContext: () => { loseCalls++; } } : null),
    }, { get: (t, k) => (k in t ? t[k] : typeof k === 'string' && /^[A-Z_0-9]+$/.test(k) ? k : () => {}) });

    const classList = (...init) => {
      const s = new Set(init);
      return { add: (c) => s.add(c), remove: (c) => s.delete(c), contains: (c) => s.has(c), toggle: (c, on) => (on ? s.add(c) : s.delete(c)) };
    };
    const rect = (x, y, w, h) => () => ({ left: x, top: y, width: w, height: h, right: x + w, bottom: y + h });
    const video = {
      isConnected: true, videoWidth: 1920, videoHeight: 1080, readyState: 4, paused: true, ended: false, currentTime: 1,
      getBoundingClientRect: rect(0, 0, 1280, 720), addEventListener() {}, removeEventListener() {},
      requestVideoFrameCallback: () => 1, cancelVideoFrameCallback() {},
    };
    const overlayEl = { isConnected: true, classList: classList('ytsc-visible'), getBoundingClientRect: rect(400, 600, 480, 50) };
    const player = {
      isConnected: true, classList: classList(), getBoundingClientRect: rect(0, 0, 1280, 720),
      contains: (n) => n === video, insertBefore() {},
      querySelector: (sel) => (sel === '.ytp-hdr-quality-badge' ? null : video),
    };
    const html = { dataset: { ytscStyle: 'frosted', ytscFrostedWindow: 'lens', ytscEnabled: 'true' } };
    const frames = [];
    const doc = {
      hidden: false,
      documentElement: html,
      addEventListener: (type, fn) => { if (type === 'visibilitychange') visibilityHandler = fn; },
      removeEventListener: (type, fn) => { if (type === 'visibilitychange' && visibilityHandler === fn) visibilityHandler = null; },
      createElement: () => ({
        setAttribute() {}, addEventListener() {}, classList: classList(), style: {}, remove() {},
        getContext: () => gl,
      }),
    };
    globalThis.document = doc;
    globalThis.getComputedStyle = () => ({ fontSize: '24px' });
    globalThis.MutationObserver = class { observe() {} disconnect() {} };
    globalThis.requestAnimationFrame = (fn) => frames.push(fn);
    globalThis.cancelAnimationFrame = () => {};
    globalThis.matchMedia = () => ({ matches: false });

    const glass = new LiquidGlass();
    glass.attach(player, overlayEl);
    frames.shift()(1000);
    assert.equal(detachedShaders, 2, 'vs and fs detached after linking');
    assert.equal(deletedShaders, 2, 'vs and fs deleted after linking');
    assert.equal(glass.on, true);

    // Switching away from Glass lens immediately frees the WebGL2 context.
    html.dataset.ytscFrostedWindow = 'medium';
    glass.kick();
    frames.shift()(1016);
    assert.equal(loseCalls, 1, 'WebGL context released when leaving Glass lens');
    assert.equal(glass.gl, null);
    assert.equal(glass.canvas, null);

    // Switching back re-creates cleanly.
    html.dataset.ytscFrostedWindow = 'lens';
    glass.kick();
    frames.shift()(1032);
    assert.equal(glass.on, true);
    assert.ok(glass.gl);

    // Backgrounding the tab frees the WebGL2 context; returning restores it.
    doc.hidden = true;
    visibilityHandler();
    assert.equal(loseCalls, 2, 'WebGL context released when tab is hidden');
    assert.equal(glass.gl, null);

    doc.hidden = false;
    visibilityHandler();
    frames.shift()(1048);
    assert.equal(glass.on, true);
    assert.ok(glass.gl);

    glass.destroy();
    assert.equal(loseCalls, 3);
    assert.equal(visibilityHandler, null, 'visibilitychange listener removed on destroy');
  } finally {
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
    globalThis.MutationObserver = prevMO;
    globalThis.matchMedia = prevMM;
    globalThis.getComputedStyle = prevCS;
  }
});

test('TrackProvider.getTracksFromEmbeddedJson skips external scripts and does not re-scan unchanged scripts', () => {
  const prevDoc = globalThis.document;
  try {
    let reads = 0;
    const externalScript = {
      src: 'https://www.youtube.com/base.js',
      get textContent() { reads++; return ''; },
    };
    const inlineNoTracks = {
      src: '',
      get textContent() { reads++; return 'var ytInitialData = {"big": "blob"};'; },
    };
    const scripts = [externalScript, inlineNoTracks];
    globalThis.document = { querySelectorAll: () => scripts };

    const provider = new TrackProvider();
    assert.deepEqual(provider.getTracksFromEmbeddedJson(), []);
    assert.equal(reads, 1, 'external script skipped; inline script scanned once');

    // Simulate reload() polling 39 more times on an uncaptioned video.
    for (let i = 0; i < 39; i++) assert.deepEqual(provider.getTracksFromEmbeddedJson(), []);
    assert.equal(reads, 1, 'already-scanned inline scripts are not re-read on subsequent polls');

    // A newly inserted script containing captionTracks is still discovered.
    scripts.push({ src: '', textContent: '{"captionTracks":[{"baseUrl":"https://yt/api/timedtext?v=X"}]}' });
    assert.equal(provider.getTracksFromEmbeddedJson().length, 1);

    // An empty inline script populated after its first scan is not permanently skipped.
    const lateEmpty = { src: '', textContent: '' };
    scripts.length = 0;
    scripts.push(lateEmpty);
    assert.deepEqual(provider.getTracksFromEmbeddedJson(), []);
    lateEmpty.textContent = '{"captionTracks":[{"baseUrl":"https://yt/api/timedtext?v=LATE"}]}';
    assert.equal(provider.getTracksFromEmbeddedJson()[0].baseUrl, 'https://yt/api/timedtext?v=LATE');

    // A DOM-like script with childNodes whose text node changes invalidates its cached miss.
    let domReads = 0;
    const textNodeA = { length: 20, data: 'var ytInitial = 123;' };
    const domScript = {
      src: '',
      childNodes: [textNodeA],
      get firstChild() { return this.childNodes[0] || null; },
      get lastChild() { return this.childNodes.at(-1) || null; },
      get textContent() { domReads++; return this.childNodes.map((n) => n.data).join(''); },
    };
    scripts.length = 0;
    scripts.push(domScript);
    assert.deepEqual(provider.getTracksFromEmbeddedJson(), []);
    assert.deepEqual(provider.getTracksFromEmbeddedJson(), []);
    assert.equal(domReads, 1, 'unchanged DOM script is only read once');

    const textNodeB = { length: 67, data: '{"captionTracks":[{"baseUrl":"https://yt/api/timedtext?v=UPDATED"}]}' };
    domScript.childNodes = [textNodeB];
    assert.equal(provider.getTracksFromEmbeddedJson()[0].baseUrl, 'https://yt/api/timedtext?v=UPDATED');
    assert.equal(domReads, 2, 'mutated DOM script invalidates the cached miss');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('LiveDomSource observes ancestor chain up to player and reattaches after wrapper swaps', () => {
  const prevDoc = globalThis.document;
  const prevMO = globalThis.MutationObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  try {
    const observed = [];
    let observerCb = null;
    const player = { isConnected: true, parentNode: null };
    const wrapper1 = { isConnected: true, parentNode: player };
    let text1 = 'first caption chunk.';
    const container1 = {
      isConnected: true,
      parentNode: wrapper1,
      contains: () => false,
      querySelectorAll: () => [{ textContent: text1 }],
      textContent: text1,
    };
    let activeContainer = container1;
    let rafQueue = [];

    globalThis.document = {
      body: player,
      querySelector: (sel) => (sel === '.ytp-caption-window-container' ? activeContainer : player),
    };
    globalThis.MutationObserver = class {
      constructor(cb) { observerCb = cb; }
      observe(target, opts) { observed.push({ target, opts }); }
      disconnect() { observed.length = 0; }
    };
    globalThis.requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length; };
    globalThis.cancelAnimationFrame = () => { rafQueue = []; };

    const chunks = [];
    const source = new LiveDomSource({ onChunk: (c) => chunks.push(c.text) });
    source.start();
    assert.equal(chunks.length, 1);
    assert.equal(observed[0].target, container1, 'observes caption container directly');
    assert.equal(observed[0].opts.characterData, true);
    assert.equal(observed[1].target, wrapper1, 'observes immediate wrapper shallowly');
    assert.equal(observed[1].opts.subtree, undefined);
    assert.equal(observed[2].target, player, 'walks up to player shallowly');
    assert.equal(observed[2].opts.subtree, undefined);

    // Simulate player replacing wrapper1 (containing container1) with wrapper2 -> container2.
    container1.isConnected = false;
    wrapper1.isConnected = false;
    const wrapper2 = { isConnected: true, parentNode: player };
    const container2 = {
      isConnected: true,
      parentNode: wrapper2,
      contains: () => false,
      querySelectorAll: () => [{ textContent: 'second caption chunk.' }],
      textContent: 'second caption chunk.',
    };
    activeContainer = container2;

    // Mutation fires on player (wrapper1's parent), which is in the observed ancestor list.
    assert.ok(observed.some((o) => o.target === player), 'player is observed for wrapper replacement');
    observerCb([{ target: player }]);
    assert.equal(rafQueue.length, 1, 'wrapper swap wakes reader');
    rafQueue.shift()();
    assert.equal(chunks.length, 2, 'delivers caption from replacement container');
    assert.equal(observed[0].target, container2, 'reattaches observer onto replacement container');
    source.stop();
  } finally {
    globalThis.document = prevDoc;
    globalThis.MutationObserver = prevMO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test('timedtext-tap skips cloning and decoding timedtext responses on non-video pages', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/content/timedtext-tap.js'), 'utf8');
  let cloned = 0;
  const events = [];
  const window = {
    fetch() {
      return Promise.resolve({
        clone: () => { cloned++; return { text: async () => '{"events":[]}' }; },
      });
    },
    dispatchEvent(e) { events.push(e.detail); },
  };
  const context = vm.createContext({
    window,
    location: { href: 'https://www.youtube.com/' },
    XMLHttpRequest: class { open() {} send() {} addEventListener() {} },
    Request: class {},
    CustomEvent: class { constructor(t, i) { this.type = t; this.detail = i.detail; } },
    URL,
  });
  vm.runInContext(source, context);
  await window.fetch('https://www.youtube.com/api/timedtext?v=hover&lang=en');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(cloned, 0, 'homepage hover-preview timedtext is not cloned or decoded');
  assert.equal(events.length, 0);
});

test('memory-jsc-driver reports zero extra word objects for shared CompactCues and tolerates missing compact-timeline.js', () => {
  const driverPath = path.join(__dirname, '../scripts/memory-jsc-driver.js');
  const driverSrc = fs.readFileSync(driverPath, 'utf8');
  const root = path.join(__dirname, '..');
  const fixture = JSON.stringify({
    events: [{
      tStartMs: 0,
      dDurationMs: 2000,
      wWinId: 1,
      segs: [
        { utf8: 'Hello', tOffsetMs: 0 },
        { utf8: ' calm', tOffsetMs: 300 },
        { utf8: ' world', tOffsetMs: 600 },
      ],
    }],
  });

  const runDriver = (skipCompact) => {
    const lines = [];
    const sandbox = {
      arguments: [root, 'fixture.json3', 'timeline-no-clean', '1'],
      load: (file) => {
        if (skipCompact && file.endsWith('compact-timeline.js')) throw new Error('ENOENT');
        vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
      },
      readFile: () => fixture,
      print: (line) => lines.push(line),
      gc: () => {},
      URL,
      Set,
      Map,
      WeakSet,
      WeakMap,
      Uint8Array,
      Uint16Array,
      Uint32Array,
      Int32Array,
      Float64Array,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(driverSrc, sandbox, { filename: driverPath });
    return JSON.parse(lines.at(-1));
  };

  const compactReport = runDriver(false);
  assert.equal(compactReport.words, 3);
  assert.equal(compactReport.sharedWords, 3, 'shared CompactCues buffer reports all words shared');
  assert.equal(compactReport.additionalWordObjects, 0, 'no extra word objects reported when uncleaned');

  // Pre-change baseline without compact-timeline.js must still run without ENOENT.
  const baselineReport = runDriver(true);
  assert.equal(baselineReport.words, 3);
  assert.equal(baselineReport.additionalWordObjects, 0);
});
