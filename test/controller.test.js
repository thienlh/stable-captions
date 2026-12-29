const test = require('node:test');
const assert = require('node:assert/strict');

// Loaded before `window` exists, so main.js does not auto-start.
require('../src/core/text-utils.js');
require('../src/content/track-provider.js');
require('../src/content/tap-cache.js');
require('../src/content/language-switcher.js');
require('../src/content/main.js');

const { StableCaptionsController, TrackProvider } = globalThis.YTSC;

// ---- A fake page: just enough of window/document/location for the controller ----

const page = {
  search: '?v=A',
  pathname: '/watch',
  ccButton: '.ytp-subtitles-button',
  ccPressed: 'true',
};
globalThis.location = {
  get search() { return page.search; },
  get pathname() { return page.pathname; },
  get href() { return `https://www.youtube.com${page.pathname}${page.search}`; },
};
globalThis.window = globalThis;
globalThis.document = {
  documentElement: { dataset: { ytscEnabled: 'true' } }, // the bridge has read the master switch
  querySelector(selector) {
    if (selector.split(', ').includes(page.ccButton)) {
      return { getAttribute: () => page.ccPressed };
    }
    return null; // no <video>: the frame loop has nothing to paint
  },
  getElementById: () => null,
  addEventListener() {},
};
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};

const watch = (id) => {
  page.search = `?v=${id}`;
  page.pathname = '/watch';
};

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

// Lets every pending promise callback run.
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

const payload = (label) => ({ words: [{ text: label, startMs: 0, endMs: 100 }] });

/**
 * A controller with fakes. `fetches` holds one deferred per fetchJson3 call (our
 * own track fetch), `refetches` one per fetchUrl call (a tap refetched as json3).
 */
function makeController({ tracksAfter = 0 } = {}) {
  const fetches = [];
  const refetches = [];
  let trackPolls = 0;
  const overlay = {
    calls: [],
    mount() { this.calls.push('mount'); },
    render(chunk) { this.calls.push(chunk ? `render:${chunk.text}` : 'render:null'); },
    clear() { this.calls.push('clear'); },
    destroy() { this.calls.push('destroy'); },
    armIntro() { this.calls.push('armIntro'); },
    setLift(steps, nudge) { this.lift = steps; this.lastNudge = nudge; },
    minLift: -2,
    getMinLift() { return this.minLift; },
  };
  // The real provider's language helpers, with the player and network faked.
  const provider = Object.assign(new TrackProvider(), {
    getTracksWithSource() {
      trackPolls++;
      if (trackPolls <= tracksAfter) return { tracks: [], source: 'none' };
      return { tracks: [{ baseUrl: `https://yt/api/timedtext?v=${page.search.slice(3)}` }], source: 'test' };
    },
    pickBest: (tracks) => tracks[0] || null,
    fetchJson3(track) {
      const d = deferred();
      fetches.push({ url: track.baseUrl, ...d });
      return d.promise;
    },
    fetchUrl(url) {
      const d = deferred();
      refetches.push({ url, ...d });
      return d.promise;
    },
  });
  const controller = new StableCaptionsController({
    provider,
    parser: { parseWords: (p) => p.words || [] },
    chunker: { build: (words) => words.map((w) => ({ ...w, words: [w] })) },
    disfluency: { clean: (words) => words },
    lookup: { atTime: (cues) => cues[0] || null },
    overlay,
    pollMs: 1,
  });
  return { controller, fetches, refetches, overlay };
}

const shown = (controller) => controller.cues.map((c) => c.text).join(' ');

test.beforeEach(() => {
  watch('A');
  page.ccButton = '.ytp-subtitles-button';
  page.ccPressed = 'true';
  delete globalThis.__ytscTimedtext;
});

// ---- Navigation races ----

test("a slow fetch for the previous video does not replace the new video's captions", async () => {
  const { controller, fetches } = makeController();
  controller.reload();
  await settle();
  watch('B');
  controller.reload();
  await settle();
  assert.equal(fetches.length, 2);

  fetches[1].resolve(payload('captions-B'));
  await settle();
  assert.equal(shown(controller), 'captions-B');

  fetches[0].resolve(payload('captions-A'));
  await settle();
  assert.equal(shown(controller), 'captions-B');
  assert.equal(controller.mode, 'timeline');
});

test("a failed fetch for the previous video does not drop the new video into live mode", async () => {
  const { controller, fetches } = makeController();
  controller.reload();
  await settle();
  watch('B');
  controller.reload();
  await settle();
  fetches[1].resolve(payload('captions-B'));
  await settle();

  fetches[0].reject(new Error('timedtext empty body'));
  await settle();
  assert.equal(shown(controller), 'captions-B');
  assert.equal(controller.mode, 'timeline');
  assert.equal(controller.live, null);
});

test('going A → B → A while the player is still booting loads A once', async () => {
  const { controller, fetches } = makeController({ tracksAfter: 4 });
  controller.reload();
  watch('B');
  controller.reload();
  watch('A');
  controller.reload();
  await settle();
  await settle();
  assert.equal(fetches.length, 1);
  assert.match(fetches[0].url, /v=A/);
});

// ---- The player's own caption download (tap) vs. our fetch ----

const tap = (lang) => ({
  url: `https://yt/api/timedtext?v=A&lang=${lang}&signed=1`,
  body: JSON.stringify(payload(`tapped-${lang}`)),
  videoId: 'A',
  lang,
});

test("the player's caption download wins over our fetch that finishes later", async () => {
  const { controller, fetches } = makeController();
  controller.reload();
  await settle();
  await controller.onTap(tap('de'));
  assert.equal(shown(controller), 'tapped-de');

  fetches[0].resolve(payload('best-track-en'));
  await settle();
  assert.equal(shown(controller), 'tapped-de', 'keeps the language the player picked');
});

test('the raw tap cache is bounded by entries and total characters', () => {
  const { controller } = makeController();
  for (let i = 0; i < 5; i++) {
    controller.rememberTap({ ...tap(`lang-${i}`), url: `https://yt/api/timedtext?v=A&signature=${i}`, body: 'x'.repeat(10) });
  }
  assert.equal(controller.taps.length, 4, 'keeps only the four newest entries');

  controller.tapCacheCharLimit = 25;
  controller.rememberTap({ ...tap('latest'), url: 'https://yt/api/timedtext?v=A&signature=latest', body: 'y'.repeat(10) });
  assert.equal(controller.taps.length, 2);
  assert.equal(controller.taps.reduce((sum, entry) => sum + entry.body.length, 0), 20);

  const oversized = { ...tap('huge'), url: 'https://yt/api/timedtext?v=A&signature=huge', body: 'z'.repeat(100) };
  globalThis.__ytscTimedtext = oversized;
  controller.rememberTap(oversized);
  assert.equal(controller.taps.length, 0, 'an over-budget body is not retained');
  assert.equal(globalThis.__ytscTimedtext, undefined, 'the global bridge does not retain it either');
});

// The player downloaded another format (not JSON), so the tap is refetched as json3.
const xmlTap = (lang) => ({ ...tap(lang), body: '<timedtext/>' });

test("the player's download still wins when its json3 refetch finishes after our fetch", async () => {
  const { controller, fetches, refetches } = makeController();
  controller.reload();
  await settle();
  const tapping = controller.onTap(xmlTap('de'));
  fetches[0].resolve(payload('best-track-en'));
  await settle();
  refetches[0].resolve(payload('tapped-de'));
  await tapping;
  assert.equal(shown(controller), 'tapped-de', 'keeps the language the player picked');
});

test('the newest caption download wins when two refetches overlap', async () => {
  for (const order of [[0, 1], [1, 0]]) {
    const { controller, fetches, refetches } = makeController();
    controller.reload();
    await settle();
    fetches[0].resolve(payload('best-track-en'));
    await settle();
    const taps = [controller.onTap(xmlTap('de')), controller.onTap(xmlTap('fr'))];
    const results = [payload('tapped-de'), payload('tapped-fr')];
    for (const i of order) {
      refetches[i].resolve(results[i]);
      await settle();
    }
    await Promise.all(taps);
    assert.equal(shown(controller), 'tapped-fr', `refetches finishing in order ${order}`);
  }
});

test('a tap refetch for a video the viewer has left is dropped', async () => {
  const { controller, fetches, refetches } = makeController();
  controller.reload();
  await settle();
  const tapping = controller.onTap(xmlTap('de'));
  watch('B');
  controller.reload();
  await settle();
  fetches[1].resolve(payload('captions-B'));
  await settle();
  refetches[0].resolve(payload('tapped-de'));
  await tapping;
  assert.equal(shown(controller), 'captions-B');
});

test('a fetch-only video does not retain the previous video\'s raw taps', async () => {
  const { controller, fetches } = makeController();
  controller.reload();
  await settle();
  const first = tap('de');
  globalThis.__ytscTimedtext = first;
  await controller.onTap(first);
  assert.equal(controller.taps.length, 1);

  watch('B');
  controller.reload();
  await settle();
  fetches[1].resolve(payload('captions-B'));
  await settle();
  assert.equal(shown(controller), 'captions-B');
  assert.equal(controller.taps.length, 0);
  assert.equal(globalThis.__ytscTimedtext, undefined);
});

test("our fetch failing after the player's download does not throw it away for live mode", async () => {
  const { controller, fetches } = makeController();
  controller.reload();
  await settle();
  await controller.onTap(tap('de'));

  fetches[0].reject(new Error('timedtext empty body'));
  await settle();
  assert.equal(shown(controller), 'tapped-de');
  assert.equal(controller.mode, 'timeline');
  assert.equal(controller.live, null);
});

test('a tapped video is not reloaded from scratch when the same video navigates again', async () => {
  const { controller, fetches } = makeController({ tracksAfter: 2 });
  const booting = controller.reload();
  await controller.onTap(tap('de')); // arrives before the player exposed its tracks
  await booting;
  await controller.reload();
  await settle();
  assert.equal(shown(controller), 'tapped-de');
  assert.equal(fetches.length, 0);
});

// ---- Native captions come back when we have nothing to show ----

test('a mini-player tap is not retained on a non-watch page', async () => {
  const { controller } = makeController();
  page.pathname = '/';
  page.search = '';
  const miniPlayerTap = tap('de');
  globalThis.__ytscTimedtext = miniPlayerTap;
  await controller.onTap(miniPlayerTap);
  assert.equal(controller.taps.length, 0);
  assert.equal(globalThis.__ytscTimedtext, undefined);
});

test('leaving the watch page (e.g. to the mini player) gives native captions back', async () => {
  const { controller, fetches, overlay } = makeController();
  controller.reload();
  await settle();
  fetches[0].resolve(payload('captions-A'));
  await settle();
  controller.rememberTap(tap('de'));
  globalThis.__ytscTimedtext = tap('de');
  page.pathname = '/';
  page.search = '';
  overlay.calls.length = 0;
  await controller.reload();
  assert.equal(controller.mode, 'idle');
  assert.equal(controller.taps.length, 0, 'leaving the video releases raw caption bodies');
  assert.equal(globalThis.__ytscTimedtext, undefined);
  assert.ok(overlay.calls.includes('destroy'), 'removes the overlay and the native-caption hider');
});

test('switching off in the popup gives native captions back, and switching on shows them again', async () => {
  const { controller, fetches, overlay } = makeController();
  try {
    await controller.onTap(tap('de'));
    globalThis.__ytscTimedtext = tap('de');
    assert.equal(shown(controller), 'tapped-de');

    document.documentElement.dataset.ytscEnabled = 'false';
    overlay.calls.length = 0;
    await controller.reload(); // what the <html> attribute observer does
    assert.equal(controller.mode, 'off');
    assert.equal(shown(controller), '');
    assert.ok(overlay.calls.includes('destroy'), 'removes the overlay and the native-caption hider');
    assert.equal(controller.taps.length, 1, "keeps this video's download");

    // A download while off (e.g. a language picked in YouTube's menu) is kept, not shown.
    await controller.onTap(tap('fr'));
    globalThis.__ytscTimedtext = tap('fr');
    assert.equal(controller.mode, 'off');
    assert.ok(!overlay.calls.includes('mount'));

    document.documentElement.dataset.ytscEnabled = 'true';
    await controller.reload();
    await settle();
    assert.equal(shown(controller), 'tapped-fr', "back on with the player's latest download");
    assert.equal(fetches.length, 0);
  } finally {
    document.documentElement.dataset.ytscEnabled = 'true';
  }
});

test('a video opened while switched off leaves native captions alone', async () => {
  const { controller, fetches, overlay } = makeController();
  document.documentElement.dataset.ytscEnabled = 'false';
  try {
    await controller.reload();
    await settle();
    assert.equal(controller.mode, 'off');
    assert.equal(fetches.length, 0, 'fetches nothing');
    assert.ok(!overlay.calls.includes('mount'));
  } finally {
    document.documentElement.dataset.ytscEnabled = 'true';
  }
});

test('switching back on shows the download that was showing, not the newest one', async () => {
  const { controller } = makeController();
  try {
    await controller.onTap(tap('de'));
    await controller.onTap(tap('fr'));
    globalThis.__ytscTimedtext = tap('fr');
    // Shift+L back to German, answered from the player's cache: no new download.
    await controller.loadFromTap(controller.taps.find((t) => t.lang === 'de'));
    assert.equal(shown(controller), 'tapped-de');

    document.documentElement.dataset.ytscEnabled = 'false';
    await controller.reload();
    document.documentElement.dataset.ytscEnabled = 'true';
    await controller.reload();
    assert.equal(shown(controller), 'tapped-de', 'matches what YouTube shows');
  } finally {
    document.documentElement.dataset.ytscEnabled = 'true';
  }
});

test('switching back on shows the kept download even before the player lists its tracks', async () => {
  const { controller } = makeController({ tracksAfter: 1000 });
  try {
    await controller.onTap(tap('de'));
    document.documentElement.dataset.ytscEnabled = 'false';
    await controller.reload();
    document.documentElement.dataset.ytscEnabled = 'true';
    await controller.reload();
    assert.equal(controller.mode, 'timeline');
    assert.equal(shown(controller), 'tapped-de');
  } finally {
    document.documentElement.dataset.ytscEnabled = 'true';
  }
});

test("navigating while switched off drops the previous video's downloads", async () => {
  const { controller } = makeController();
  try {
    await controller.onTap(tap('de'));
    globalThis.__ytscTimedtext = tap('de');
    document.documentElement.dataset.ytscEnabled = 'false';
    await controller.reload();
    assert.equal(controller.taps.length, 1, 'kept for this video');
    watch('B');
    await controller.reload();
    assert.equal(controller.taps.length, 0);
    assert.equal(globalThis.__ytscTimedtext, undefined);
  } finally {
    document.documentElement.dataset.ytscEnabled = 'true';
  }
});

test("a caption language picked in YouTube's menu while switched off is not learned", async () => {
  const { controller } = makeController();
  const reported = [];
  controller.reportManualLanguage = (language) => reported.push(language);
  let armed = false;
  controller.captionMenuLabel = () => { armed = true; return 'French'; };
  try {
    document.documentElement.dataset.ytscEnabled = 'false';
    await controller.reload();
    controller.onCaptionMenuEvent({ isTrusted: true, type: 'click', target: {} });
    assert.equal(armed, false, 'the menu click is not even looked at');
    controller.captionChoiceAt = Date.now(); // even if armed before switching off
    controller.notePlayerTrackChoice({ languageCode: 'fr' });
    assert.deepEqual(reported, []);
  } finally {
    document.documentElement.dataset.ytscEnabled = 'true';
  }
});

test('nothing starts until the master switch is read from storage', async () => {
  const { controller, fetches, overlay } = makeController();
  try {
    delete document.documentElement.dataset.ytscEnabled; // the bridge is still reading
    await controller.reload();
    await controller.onTap(tap('de'));
    await settle();
    assert.equal(fetches.length, 0);
    assert.ok(!overlay.calls.includes('mount'), 'native captions are never replaced');

    document.documentElement.dataset.ytscEnabled = 'true'; // read: on
    await controller.reload();
    assert.equal(shown(controller), 'tapped-de', 'then shows the download kept meanwhile');
  } finally {
    document.documentElement.dataset.ytscEnabled = 'true';
  }
});

test('a video without caption tracks gives native captions back', async () => {
  const { controller, overlay } = makeController();
  controller.provider.pickBest = () => null;
  await controller.reload();
  assert.equal(controller.mode, 'none');
  assert.ok(overlay.calls.includes('destroy'));
});

test('live mode without its source module gives native captions back', async () => {
  const { controller, fetches, overlay } = makeController();
  const { LiveDomSource } = globalThis.YTSC;
  delete globalThis.YTSC.LiveDomSource;
  try {
    controller.reload();
    await settle();
    fetches[0].reject(new Error('timedtext empty body'));
    await settle();
    assert.equal(controller.mode, 'none');
    assert.ok(overlay.calls.includes('destroy'));
    assert.ok(!overlay.calls.includes('mount'));
  } finally {
    if (LiveDomSource) globalThis.YTSC.LiveDomSource = LiveDomSource;
  }
});

// ---- Live mode follows the CC toggle ----

test('captions follow the compact CC button used in the demo embed', () => {
  const { controller } = makeController();
  page.ccButton = '.ytmClosedCaptioningButtonButton';
  page.ccPressed = 'false';
  assert.equal(controller.captionsEnabled(), false);
  page.ccPressed = 'true';
  assert.equal(controller.captionsEnabled(), true);
});

test('live mode drops isolated Heat on an auto-caption track and keeps it on a manual track', async () => {
  const { Disfluency } = require('../src/core/disfluency.js');
  const { LiveDomSource, LiveChunker } = globalThis.YTSC;
  const dataset = document.documentElement.dataset;
  const prevClean = dataset.ytscClean;
  let source = null;
  globalThis.YTSC.LiveChunker = class { setStyle() {} };
  globalThis.YTSC.LiveDomSource = class {
    constructor({ onChunk }) { this.onChunk = onChunk; source = this; }
    start() {}
    stop() {}
    observe() {}
  };

  const run = async (track, expected) => {
    const { controller, fetches, overlay } = makeController();
    controller.disfluency = new Disfluency();
    controller.provider.getTracksWithSource = () => ({ tracks: [track], source: 'test' });
    controller.provider.pickBest = (tracks) => tracks[0] || null;
    dataset.ytscClean = 'true';
    controller.reload();
    await settle();
    fetches[0].reject(new Error('timedtext empty body'));
    await settle();
    assert.equal(controller.mode, 'live');
    assert.equal(controller.pendingSelection, null);
    source.onChunk({ text: 'Heat.', words: [{ text: 'Heat.', startMs: 0, endMs: 400 }] });
    assert.equal(overlay.calls.at(-1), expected);
    controller.stop();
  };

  try {
    await run(
      { baseUrl: 'https://yt/api/timedtext?v=A&lang=en&kind=asr', languageCode: 'en', kind: 'asr' },
      'render:null'
    );
    await run(
      { baseUrl: 'https://yt/api/timedtext?v=A&lang=en', languageCode: 'en' },
      'render:Heat.'
    );
  } finally {
    globalThis.YTSC.LiveDomSource = LiveDomSource;
    globalThis.YTSC.LiveChunker = LiveChunker;
    if (prevClean === undefined) delete dataset.ytscClean;
    else dataset.ytscClean = prevClean;
  }
});

test('turning CC off in live mode clears the shown caption right away', async () => {
  let source = null;
  globalThis.YTSC.LiveChunker = class { setStyle() {} };
  globalThis.YTSC.LiveDomSource = class {
    constructor({ onChunk }) { this.onChunk = onChunk; source = this; }
    start() {}
    stop() {}
    observe() {}
  };
  const { controller, fetches, overlay } = makeController();
  controller.reload();
  await settle();
  fetches[0].reject(new Error('timedtext empty body'));
  await settle();
  assert.equal(controller.mode, 'live');

  source.onChunk({ text: 'hello there', words: [{ text: 'hello' }, { text: 'there' }] });
  assert.equal(overlay.calls.at(-1), 'render:hello there');

  page.ccPressed = 'false';
  controller.renderNow(); // what the aria-pressed observer calls
  assert.equal(overlay.calls.at(-1), 'render:null');
  controller.stop();
});

// ---- Caption position (Shift+K/J) is per video and never stored ----

const shifted = (key, mods = {}) => {
  const e = { key, shiftKey: true, altKey: false, ctrlKey: false, metaKey: false, target: null, ...mods };
  e.defaultPrevented = false;
  e.preventDefault = () => { e.defaultPrevented = true; };
  e.stopImmediatePropagation = () => {};
  return e;
};

test('Shift+K/J moves the captions for this video, within range', async () => {
  const { controller, fetches, overlay } = makeController();
  const toasts = [];
  controller.showToast = (text) => toasts.push(text);
  controller.reload();
  await settle();
  fetches[0].resolve(payload('captions-A'));
  await settle();

  controller.onPositionKey(shifted('K'));
  controller.onPositionKey(shifted('K', { repeat: true }));
  assert.equal(overlay.lift, 2);
  assert.equal(toasts.at(-1), 'Caption position: up 2');

  for (let i = 0; i < 30; i++) controller.onPositionKey(shifted('K'));
  assert.equal(overlay.lift, controller.liftRange.max);
  for (let i = 0; i < 30; i++) controller.onPositionKey(shifted('J'));
  assert.equal(overlay.lift, controller.liftRange.min);

  // YouTube's play/pause key, typed plainly and with Caps Lock on.
  for (const plain of [shifted('k', { shiftKey: false }), shifted('K', { shiftKey: false })]) {
    controller.onPositionKey(plain);
    assert.equal(plain.defaultPrevented, false);
  }
  assert.equal(overlay.lift, controller.liftRange.min);
  controller.stop();
});

test('downward movement reaches the overlay boundary and reverses without extra key presses', () => {
  const { controller, overlay } = makeController();
  const toasts = [];
  controller.showToast = (text) => toasts.push(text);
  overlay.minLift = -3; // Short in a 720px player.

  controller.moveCaptions(-1);
  assert.equal(toasts.at(-1), 'Caption position: down 1');
  controller.moveCaptions(-1);
  assert.equal(overlay.lift, -2, 'can move below the former one-step limit');
  assert.equal(toasts.at(-1), 'Caption position: down 2');
  controller.moveCaptions(-1);
  assert.equal(overlay.lift, -3);
  assert.deepEqual(overlay.lastNudge, { delta: -1, clamped: false });
  assert.equal(toasts.at(-1), 'Caption position: lowest');

  for (let i = 0; i < 5; i++) controller.moveCaptions(-1);
  assert.equal(overlay.lift, -3, 'extra presses at the edge do not accumulate');
  assert.deepEqual(overlay.lastNudge, { delta: -1, clamped: true });
  controller.moveCaptions(1);
  assert.equal(overlay.lift, -2);
  assert.deepEqual(overlay.lastNudge, { delta: 1, clamped: false });
});

test('the downward range follows layout changes without leaving invisible steps below the edge', () => {
  const { controller, overlay } = makeController();
  controller.showToast = () => {};
  overlay.minLift = -3; // Short.
  for (let i = 0; i < 3; i++) controller.moveCaptions(-1);
  assert.equal(overlay.lift, -3);

  overlay.minLift = -2; // Switch to Frosted in a large player.
  controller.moveCaptions(1);
  assert.equal(overlay.lift, -1, 'one upward press moves away from the new lower boundary');

  overlay.minLift = -3;
  controller.moveCaptions(-1);
  controller.moveCaptions(-1);
  assert.equal(overlay.lift, -3, 'an expanded range is available immediately');
});

test('the caption position resets on the next video and leaves storage alone', async () => {
  const { controller, fetches, overlay } = makeController();
  controller.showToast = () => {};
  controller.reload();
  await settle();
  fetches[0].resolve(payload('captions-A'));
  await settle();
  controller.onPositionKey(shifted('K'));
  controller.onPositionKey(shifted('K'));
  assert.equal(overlay.lift, 2);

  watch('B');
  controller.reload();
  await settle();
  assert.equal(overlay.lift, 0);
  fetches[1].resolve(payload('captions-B'));
  await settle();
  controller.onPositionKey(shifted('K'));
  assert.equal(overlay.lift, 1, 'counts from the default, not from video A');
  controller.stop();
});

test('Shift+K does nothing while captions are off', async () => {
  const { controller, fetches, overlay } = makeController();
  controller.showToast = () => {};
  controller.reload();
  await settle();
  fetches[0].resolve(payload('captions-A'));
  await settle();
  page.ccPressed = 'false';
  const e = shifted('K');
  controller.onPositionKey(e);
  assert.equal(e.defaultPrevented, false);
  assert.equal(overlay.lift, undefined);
  controller.stop();
});

// ---- Ads play in the same <video>, on their own clock ----

test('no caption is shown while an ad plays, and captions return after it', async () => {
  const { controller, fetches, overlay } = makeController();
  controller.reload();
  await settle();
  fetches[0].resolve(payload('hello'));
  await settle();

  const classes = new Set(['html5-video-player', 'ad-showing']);
  const player = { classList: { contains: (name) => classes.has(name) } };
  controller.video = { isConnected: true, paused: true, currentTime: 12, closest: () => player };
  controller.renderNow();
  assert.equal(overlay.calls.at(-1), 'render:null');

  classes.delete('ad-showing');
  controller.renderNow();
  assert.equal(overlay.calls.at(-1), 'render:hello');
  controller.stop();
});

test('the parser and chunker are told whether the loaded track is auto-generated or auto-translated', () => {
  const { controller } = makeController();
  const parsed = [];
  const chunked = [];
  controller.parser = { parseWords: (p, options) => { parsed.push(options); return p.words || []; } };
  const origBuild = controller.chunker.build.bind(controller.chunker);
  controller.chunker.build = (words, options) => { chunked.push(options); return origBuild(words, options); };
  controller.useTimeline(payload('asr'), 'https://yt/api/timedtext?v=A&lang=en&kind=asr', 'test', 'tap');
  controller.useTimeline(payload('manual'), 'https://yt/api/timedtext?v=A&lang=en', 'test', 'tap');
  controller.useTimeline(payload('trans'), 'https://yt/api/timedtext?v=A&lang=vi&kind=asr&tlang=en', 'test', 'tap');
  controller.rechunk();
  assert.deepEqual(parsed, [
    { asr: true, translated: false },
    { asr: false, translated: false },
    { asr: true, translated: true },
  ]);
  assert.deepEqual(chunked, [
    { language: 'en', translated: false },
    { language: 'en', translated: false },
    { language: 'en', translated: true },
    { language: 'en', translated: true },
  ]);
});

test('restart detection uses the displayed caption language on load and on rechunk', () => {
  const { controller } = makeController();
  const languages = [];
  controller.cleanEnabled = () => true;
  controller.disfluency.clean = (words, { language }) => {
    languages.push(language);
    return words;
  };
  controller.useTimeline(payload('A'), 'https://yt/api/timedtext?v=A&lang=en', 'test', 'tap');
  controller.useTimeline(payload('A'), 'https://yt/api/timedtext?v=A&lang=en&tlang=vi', 'test', 'tap');
  controller.rechunk();
  assert.deepEqual(languages, ['en', 'vi', 'vi']);
});

test('auto-caption cleaning passes the auto flag for ASR and auto-translated tracks', () => {
  const { controller } = makeController();
  const autos = [];
  controller.cleanEnabled = () => true;
  controller.disfluency.clean = (words, { auto }) => {
    autos.push(auto);
    return words;
  };
  controller.useTimeline(payload('A'), 'https://yt/api/timedtext?v=A&lang=en', 'test', 'tap');
  controller.useTimeline(payload('A'), 'https://yt/api/timedtext?v=A&lang=en&kind=asr', 'test', 'tap');
  controller.useTimeline(payload('A'), 'https://yt/api/timedtext?v=A&lang=ja&tlang=en', 'test', 'tap');
  assert.deepEqual(autos, [false, true, true]);
});

test('caption normalization runs only when clean verbatim is on and the track is ASR or auto-translated', () => {
  const { controller } = makeController();
  const calls = [];
  let cleanOn = true;
  controller.cleanEnabled = () => cleanOn;
  controller.normalizer = {
    normalize(words, opts) {
      calls.push(opts);
      return words;
    },
  };

  // Manual track: untouched even when Clean verbatim is on.
  controller.useTimeline(payload('MANUAL'), 'https://yt/api/timedtext?v=A&lang=en', 'test', 'tap');
  assert.deepEqual(calls, []);

  // Auto-generated ASR track: normalized with translated=false.
  controller.useTimeline(payload('ASR'), 'https://yt/api/timedtext?v=A&lang=en&kind=asr', 'test', 'tap');
  assert.deepEqual(calls, [{ language: 'en', translated: false }]);

  // Auto-translated manual track: normalized with translated=true and target language.
  controller.useTimeline(payload('TRANS'), 'https://yt/api/timedtext?v=A&lang=ja&tlang=en', 'test', 'tap');
  assert.deepEqual(calls, [
    { language: 'en', translated: false },
    { language: 'en', translated: true },
  ]);

  // Rechunk with Clean verbatim off skips normalization.
  cleanOn = false;
  controller.rechunk();
  assert.equal(calls.length, 2);

  // Rechunk with Clean verbatim back on re-runs normalization.
  cleanOn = true;
  controller.rechunk();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], { language: 'en', translated: true });
});

test('cleaning that leaves no cues takes the caption on screen down', () => {
  const { controller, overlay } = makeController();
  const { dataset } = document.documentElement;
  dataset.ytscClean = 'true';
  try {
    controller.disfluency = { clean: () => [] }; // a "[Music]"-only track
    controller.words = [{ text: '[Music]', startMs: 0, endMs: 1000 }];
    controller.cues = [{ text: '[Music]', startMs: 0, endMs: 1000 }];
    overlay.calls.length = 0;
    controller.rechunk();
    assert.deepEqual(controller.cues, []);
    assert.deepEqual(overlay.calls, ['render:null']);
  } finally {
    delete dataset.ytscClean;
  }
});

test('a fully cleaned live chunk clears the previous caption immediately', () => {
  const { controller, overlay } = makeController();
  const { LiveDomSource, LiveChunker } = globalThis.YTSC;
  const dataset = document.documentElement.dataset;
  const oldClean = dataset.ytscClean;
  let emit;
  globalThis.YTSC.LiveDomSource = class {
    constructor({ onChunk }) { emit = onChunk; }
    start() {}
    stop() {}
  };
  globalThis.YTSC.LiveChunker = class {};
  try {
    dataset.ytscClean = 'true';
    controller.disfluency = { clean: words => words.filter(w => w.text !== 'um') };
    controller.startLiveMode();
    emit({ words: [{ text: 'hello', speakerStart: true }] });
    assert.equal(overlay.calls.at(-1), 'render:hello');
    emit({ words: [{ text: 'um' }] });
    assert.equal(overlay.calls.at(-1), 'render:null');
    emit({ words: [{ text: 'something', speakerStart: true }] });
    assert.equal(overlay.calls.at(-1), 'render:something');
  } finally {
    controller.stop();
    globalThis.YTSC.LiveDomSource = LiveDomSource;
    globalThis.YTSC.LiveChunker = LiveChunker;
    if (oldClean === undefined) delete dataset.ytscClean;
    else dataset.ytscClean = oldClean;
  }
});

test('clean verbatim removes >> in timeline mode across all styles and restores them when off', () => {
  const { Json3Parser } = require('../src/core/json3-parser.js');
  const { Disfluency } = require('../src/core/disfluency.js');
  const { CaptionChunker } = require('../src/core/chunker.js');
  const { controller } = makeController();
  controller.parser = new Json3Parser();
  controller.disfluency = new Disfluency();
  controller.chunker = new CaptionChunker();
  const dataset = document.documentElement.dataset;
  const prevClean = dataset.ytscClean;
  const prevStyle = dataset.ytscStyle;
  const payload = {
    events: [
      { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: '>> First speaker.', isSpeakerChange: 1 }] },
      { tStartMs: 1000, dDurationMs: 1000, segs: [{ utf8: '>> [Laughter]', isSpeakerChange: 1 }] },
      { tStartMs: 2000, dDurationMs: 1000, segs: [{ utf8: '>> Second speaker.', isSpeakerChange: 1 }] },
    ],
  };
  try {
    dataset.ytscClean = 'true';
    for (const style of ['frosted', 'tiktok', 'boring']) {
      dataset.ytscStyle = style;
      controller.followStyle();
      controller.useTimeline(payload, 'https://yt/api/timedtext?v=A&lang=en&kind=asr', 'test', 'tap', 'A');
      assert.deepEqual(controller.cues.map((c) => c.text), ['First speaker.', 'Second speaker.'], `${style} strips >> and sound tags`);
      assert.deepEqual(controller.cues.map((c) => c.speakerTurn), [0, 1], `${style} keeps speaker turns`);
    }

    // Turning clean verbatim off restores >> and sound tags on rechunk.
    dataset.ytscClean = 'false';
    controller.rechunk();
    assert.deepEqual(controller.cues.map((c) => c.text), ['>> First speaker.', '>> [Laughter]', '>> Second speaker.']);
  } finally {
    controller.stop();
    if (prevClean === undefined) delete dataset.ytscClean; else dataset.ytscClean = prevClean;
    if (prevStyle === undefined) delete dataset.ytscStyle; else dataset.ytscStyle = prevStyle;
  }
});

test('clean live mode passes speakerMarkers: false to LiveChunker and refreshes its rules on clean changes', () => {
  const { LiveChunker } = require('../src/core/chunker.js');
  const { Disfluency } = require('../src/core/disfluency.js');
  const { controller, overlay } = makeController();
  controller.disfluency = new Disfluency();
  const { LiveDomSource, LiveChunker: origLiveChunker } = globalThis.YTSC;
  const dataset = document.documentElement.dataset;
  const prevClean = dataset.ytscClean;
  let activeSource;
  globalThis.YTSC.LiveChunker = LiveChunker;
  globalThis.YTSC.LiveDomSource = class {
    constructor({ chunker, onChunk }) {
      this.chunker = chunker;
      this.onChunk = onChunk;
      activeSource = this;
    }
    start() {}
    stop() {}
    push(words, nowMs = 0) {
      for (const chunk of this.chunker.push(words, nowMs)) this.onChunk(chunk);
    }
  };
  try {
    // Clean on from startup: 28-char turn stays one chunk instead of splitting at 30 chars.
    dataset.ytscClean = 'true';
    controller.startLiveMode();
    overlay.calls.length = 0;
    activeSource.push(['>>', 'Welcome', 'back', 'everyone', 'today.']);
    assert.deepEqual(overlay.calls, ['render:Welcome back everyone today.']);

    // Toggling clean on mid-utterance updates LiveChunker rules while keeping pending words.
    dataset.ytscClean = 'false';
    controller.rechunk();
    overlay.calls.length = 0;
    activeSource.push(['>>', 'Welcome', 'back', 'everyone']);
    assert.deepEqual(overlay.calls, []);
    dataset.ytscClean = 'true';
    controller.rechunk();
    activeSource.push(['today.']);
    assert.deepEqual(overlay.calls, ['render:Welcome back everyone today.']);

    // Turning clean off restores >> counting and rendering.
    dataset.ytscClean = 'false';
    controller.rechunk();
    overlay.calls.length = 0;
    activeSource.push(['>>', 'Welcome', 'back', 'everyone', 'today.']);
    assert.deepEqual(overlay.calls, ['render:>> Welcome back everyone', 'render:today.']);
  } finally {
    controller.stop();
    globalThis.YTSC.LiveDomSource = LiveDomSource;
    globalThis.YTSC.LiveChunker = origLiveChunker;
    if (prevClean === undefined) delete dataset.ytscClean; else dataset.ytscClean = prevClean;
  }
});

test('controller preserves dropped sound-tag boundaries into normalization in timeline and live modes', () => {
  const { Json3Parser } = require('../src/core/json3-parser.js');
  const { Disfluency } = require('../src/core/disfluency.js');
  const { CaptionNormalizer } = require('../src/core/caption-normalizer.js');
  const { CaptionChunker } = require('../src/core/chunker.js');
  const { controller, overlay } = makeController();
  controller.parser = new Json3Parser();
  controller.disfluency = new Disfluency();
  controller.normalizer = new CaptionNormalizer();
  controller.chunker = new CaptionChunker();
  const { LiveDomSource, LiveChunker } = globalThis.YTSC;
  const dataset = document.documentElement.dataset;
  const prevClean = dataset.ytscClean;
  let emit;
  globalThis.YTSC.LiveChunker = class { setStyle() {} };
  globalThis.YTSC.LiveDomSource = class {
    constructor({ onChunk }) { emit = onChunk; }
    start() {}
    stop() {}
  };
  try {
    dataset.ytscClean = 'true';
    const payload = {
      events: [
        {
          tStartMs: 0,
          dDurationMs: 1000,
          segs: [
            { utf8: 'please', tOffsetMs: 0 },
            { utf8: ' welcome', tOffsetMs: 300 },
            { utf8: ' everybody', tOffsetMs: 600 },
          ],
        },
        { tStartMs: 1200, dDurationMs: 3300, segs: [{ utf8: '[Applause]', tOffsetMs: 0 }] },
        {
          tStartMs: 4500,
          dDurationMs: 1000,
          segs: [
            { utf8: 'hello', tOffsetMs: 0 },
            { utf8: ' there', tOffsetMs: 300 },
          ],
        },
      ],
    };
    controller.useTimeline(payload, 'https://yt/api/timedtext?v=A&lang=en&kind=asr', 'test', 'tap', 'A');
    assert.deepEqual(controller.cues.map((c) => c.text), ['Please welcome everybody', 'Hello there']);

    // Live mode carries a dropped tag chunk across to the next chunk for both
    // paused-tag capitalization and adjacent isolated-Heat removal.
    controller.provider.getTracksWithSource = () => ({
      tracks: [{ baseUrl: 'https://yt/api/timedtext?v=A&lang=en&kind=asr', languageCode: 'en', kind: 'asr' }],
      source: 'test',
    });
    controller.provider.pickBest = (tracks) => tracks[0] || null;
    controller.activeCaptionLanguage = 'en';
    controller.startLiveMode();
    overlay.calls.length = 0;
    emit({ words: [{ text: 'please', startMs: 0, endMs: 300 }, { text: 'everybody', startMs: 300, endMs: 1000 }] });
    emit({ words: [{ text: '[Applause]', startMs: 1200, endMs: 4500 }] });
    emit({ words: [{ text: 'hello', startMs: 4500, endMs: 4800 }, { text: 'there', startMs: 4800, endMs: 5100 }] });
    emit({ words: [{ text: '[Music]', startMs: 5200, endMs: 5400 }] });
    emit({ words: [{ text: 'Heat.', startMs: 5450, endMs: 5650 }] });
    assert.deepEqual(overlay.calls, [
      'render:Please everybody',
      'render:null',
      'render:Hello there',
      'render:null',
      'render:null',
    ]);
  } finally {
    controller.stop();
    globalThis.YTSC.LiveDomSource = LiveDomSource;
    globalThis.YTSC.LiveChunker = LiveChunker;
    if (prevClean === undefined) delete dataset.ytscClean; else dataset.ytscClean = prevClean;
  }
});

// ---- Races found by the TLA+ model (docs/tla), one test per counterexample ----

/** Live mode with a do-nothing source, and a player whose setOption only records. */
function withLiveAndPlayer(controller, run) {
  const { LiveDomSource, LiveChunker } = globalThis.YTSC;
  globalThis.YTSC.LiveDomSource = class { start() {} stop() {} observe() {} };
  globalThis.YTSC.LiveChunker = class { setStyle() {} };
  controller.provider.getPlayer = () => ({ setOption() {} });
  return Promise.resolve(run()).finally(() => {
    controller.settlePending(false); // clears the switch's timers
    controller.stop();
    globalThis.YTSC.LiveDomSource = LiveDomSource;
    globalThis.YTSC.LiveChunker = LiveChunker;
  });
}

/** What Shift+L asks the player for. */
const selection = (lang) => ({
  track: { languageCode: lang, baseUrl: `https://yt/api/timedtext?v=A&lang=${lang}&signed=1` },
  translationLanguage: null,
});

test('our fetch finishing during a Shift+L switch does not replace its live captions', async () => {
  const { controller, fetches } = makeController();
  await withLiveAndPlayer(controller, async () => {
    controller.reload();
    await settle(); // our fetch is in flight
    await controller.onTap(tap('en'));
    controller.switchPlayerCaptions(selection('de'));
    assert.equal(controller.mode, 'live');

    fetches[0].resolve(payload('best-track-en'));
    await settle();
    assert.equal(controller.mode, 'live', 'German is on its way: English must not show meanwhile');
    assert.equal(shown(controller), '');
  });
});

test('a reload still polling for tracks leaves a Shift+L switch alone', async () => {
  const { controller, fetches } = makeController({ tracksAfter: 2 });
  await withLiveAndPlayer(controller, async () => {
    const booting = controller.reload();
    globalThis.__ytscTimedtext = tap('en');
    await controller.onTap(tap('en')); // arrives before the player lists its tracks
    controller.switchPlayerCaptions(selection('de'));
    await booting;
    assert.equal(controller.mode, 'live', 'the download of the language left is not reloaded');
    assert.equal(shown(controller), '');
    assert.equal(fetches.length, 0);
    assert.ok(controller.pendingSelection, 'the switch is still waiting for German');
  });
});

test('a same-video reload does not drop the language the viewer just picked', async () => {
  const { controller, fetches, refetches } = makeController();
  controller.reload();
  await settle();
  fetches[0].resolve(payload('best-track-en'));
  await settle();

  const tapping = controller.onTap(xmlTap('de')); // picked in YouTube's menu, refetched as json3
  await controller.reload(); // yt-navigate-finish again for this video
  await settle();
  refetches[0].resolve(payload('tapped-de'));
  await tapping;
  assert.equal(shown(controller), 'tapped-de');
});

test('switching off and on while a new language downloads shows the new language', async () => {
  const { controller, refetches } = makeController();
  try {
    await controller.onTap(tap('en'));
    const tapping = controller.onTap(xmlTap('de')); // picked in YouTube's menu, refetched as json3

    document.documentElement.dataset.ytscEnabled = 'false';
    await controller.reload();
    refetches[0].resolve(payload('tapped-de'));
    await tapping;
    assert.equal(controller.mode, 'off');

    document.documentElement.dataset.ytscEnabled = 'true';
    const resuming = controller.reload();
    await settle();
    assert.equal(refetches.length, 2, 'back on with the German download, not the English one');
    refetches[1].resolve(payload('tapped-de'));
    await resuming;
    assert.equal(shown(controller), 'tapped-de');
  } finally {
    document.documentElement.dataset.ytscEnabled = 'true';
  }
});

// `order` numbers the player's requests as timedtext-tap.js does, when they start.
const ordered = (entry, order) => ({ ...entry, order });

test('going back to the language showing cancels the download of the one left', async () => {
  const { controller, refetches } = makeController();
  await controller.onTap(ordered(tap('en'), 1));
  const tapping = controller.onTap(ordered(xmlTap('de'), 2)); // German picked, refetched as json3
  await controller.onTap(ordered(tap('en'), 3)); // English picked again: the same download as showing
  refetches[0].resolve(payload('tapped-de'));
  await tapping;
  assert.equal(shown(controller), 'tapped-en');
});

test('a slow response to an older request does not undo the language picked since', async () => {
  const { controller, refetches } = makeController();
  await controller.onTap(ordered(tap('en'), 1));
  // English is requested again (CC toggled), then German is picked. German arrives first.
  const tapping = controller.onTap(ordered(xmlTap('de'), 3));
  await controller.onTap(ordered(tap('en'), 2)); // the older English request finishes late
  refetches[0].resolve(payload('tapped-de'));
  await tapping;
  assert.equal(shown(controller), 'tapped-de');

  // Switching off and on also shows German, not the late English response.
  try {
    document.documentElement.dataset.ytscEnabled = 'false';
    await controller.reload();
    document.documentElement.dataset.ytscEnabled = 'true';
    const resuming = controller.reload();
    await settle();
    refetches.at(-1).resolve(payload('tapped-de'));
    await resuming;
    assert.equal(shown(controller), 'tapped-de');
  } finally {
    document.documentElement.dataset.ytscEnabled = 'true';
  }
});

test('a download from an earlier visit to a video does not land on a later visit', async () => {
  const { controller, fetches, refetches } = makeController();
  controller.reload();
  await settle();
  const tapping = controller.onTap(xmlTap('de')); // refetched as json3, still in flight
  watch('B');
  controller.reload();
  await settle();
  fetches[1].resolve(payload('captions-B'));
  await settle();
  watch('A');
  controller.reload();
  await settle();
  fetches[2].resolve(payload('captions-A-again'));
  await settle();

  refetches[0].resolve(payload('tapped-de'));
  await tapping;
  assert.equal(shown(controller), 'captions-A-again');
});

test('a Shift+L the player rejects does not change what switching back on shows', async () => {
  const { controller } = makeController();
  try {
    await controller.onTap(ordered(tap('de'), 1));
    await controller.onTap(ordered(tap('en'), 2));
    // Shift+L back to German, answered from the player's cache.
    await controller.loadFromTap(controller.taps.find((t) => t.lang === 'de'));
    assert.equal(shown(controller), 'tapped-de');

    controller.provider.getPlayer = () => ({ setOption() { throw new Error('player busy'); } });
    assert.equal(controller.switchPlayerCaptions(selection('en')), null);
    assert.equal(shown(controller), 'tapped-de');

    document.documentElement.dataset.ytscEnabled = 'false';
    await controller.reload();
    document.documentElement.dataset.ytscEnabled = 'true';
    await controller.reload();
    assert.equal(shown(controller), 'tapped-de', 'what was showing, as before the failed switch');
  } finally {
    document.documentElement.dataset.ytscEnabled = 'true';
  }
});

test('observeCcButton scopes aria-pressed to the player, handles replaced CC buttons, and disconnects on release', () => {
  const { controller } = makeController();
  const observed = [];
  let disconnected = 0;
  let callback = null;
  let rendered = 0;
  const fakePlayer = { id: 'player' };
  const origQuery = document.querySelector;
  const origObserver = globalThis.MutationObserver;
  document.querySelector = (selector) => (selector === '.html5-video-player' ? fakePlayer : origQuery(selector));
  globalThis.MutationObserver = class {
    constructor(cb) { callback = cb; }
    observe(target, options) { observed.push({ target, options }); }
    disconnect() { disconnected++; }
  };
  controller.renderNow = () => { rendered++; };
  try {
    controller.observeCcButton();
    assert.equal(observed.length, 1);
    assert.equal(observed[0].target, fakePlayer, 'scoped to the player, not documentElement');
    assert.deepEqual(observed[0].options, { attributes: true, subtree: true, attributeFilter: ['aria-pressed'] });

    // Unrelated player buttons (e.g. autoplay, mute) do not repaint captions.
    callback([{ target: { matches: () => false } }]);
    assert.equal(rendered, 0);

    // A newly inserted or replaced CC button inside the player repaints immediately while paused.
    callback([{ target: { matches: (sel) => sel.includes('.ytp-subtitles-button') } }]);
    assert.equal(rendered, 1);

    controller.release('idle');
    assert.equal(controller.ccTarget, null);
    assert.ok(disconnected >= 2);
  } finally {
    document.querySelector = origQuery;
    globalThis.MutationObserver = origObserver;
  }
});

test('watch-to-watch tap arriving before reload re-arms the Short intro before painting the new video', async () => {
  const { controller, overlay } = makeController();
  const fakeVideo = { isConnected: true, currentTime: 0, paused: true };
  const origQuery = document.querySelector;
  const tapFor = (videoId, lang, label, order) => ({
    url: `https://yt/api/timedtext?v=${videoId}&lang=${lang}&signed=1`,
    body: JSON.stringify(payload(label)),
    videoId,
    lang,
    order,
  });
  document.querySelector = (s) => (s === 'video.html5-main-video' ? fakeVideo : origQuery(s));
  try {
    await controller.onTap(tapFor('A', 'en', 'video one', 1));
    overlay.calls.length = 0;

    // Same-video language switch does not re-arm the intro.
    await controller.onTap(tapFor('A', 'es', 'video uno', 2));
    assert.ok(!overlay.calls.includes('armIntro'), 'same-video tap does not re-arm intro');
    overlay.calls.length = 0;

    // Watch-to-watch navigation where the new video tap lands before reload() runs load().
    watch('B');
    await controller.onTap(tapFor('B', 'en', 'video two', 3));
    const armIdx = overlay.calls.indexOf('armIntro');
    const renderIdx = overlay.calls.indexOf('render:video two');
    assert.ok(armIdx >= 0, 'new-video tap arms Short intro');
    assert.ok(renderIdx > armIdx, 'intro is armed before the new video paints its first cue');
  } finally {
    document.querySelector = origQuery;
  }
});
