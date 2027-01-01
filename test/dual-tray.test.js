const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

globalThis.cancelAnimationFrame ||= () => {};
globalThis.requestAnimationFrame ||= () => 0;

require('../src/core/text-utils.js');
require('../src/core/rolling-merger.js');
require('../src/core/json3-parser.js');
require('../src/core/compact-timeline.js');
require('../src/core/cue-lookup.js');
require('../src/core/chunker.js');
require('../src/core/secondary-timeline.js');
require('../src/core/disfluency.js');
require('../src/core/caption-normalizer.js');
require('../src/core/settings.js');
require('../src/content/track-provider.js');
require('../src/content/tap-cache.js');
require('../src/content/language-switcher.js');
require('../src/content/main.js');

const {
  SecondaryTimeline,
  CueLookup,
  CompactCues,
  Json3Parser,
  CaptionChunker,
  Disfluency,
  CaptionNormalizer,
  Settings,
  TrackProvider,
  StableCaptionsController,
} = globalThis.YTSC;

// ---------- SecondaryTimeline ----------

test('SecondaryTimeline groups words into calm sentences and matches by maximum overlap', () => {
  const tl = new SecondaryTimeline();
  const words = [
    { text: 'Hầu', startMs: 0, endMs: 250 },
    { text: 'hết', startMs: 250, endMs: 500 },
    { text: 'mọi', startMs: 500, endMs: 750 },
    { text: 'người', startMs: 750, endMs: 1100 },
    { text: 'nghĩ', startMs: 1100, endMs: 1450 },
    { text: 'vậy.', startMs: 1450, endMs: 1900 },
    { text: 'Nhưng', startMs: 2100, endMs: 2400 },
    { text: 'sự', startMs: 2400, endMs: 2700 },
    { text: 'thật', startMs: 2700, endMs: 3100 },
    { text: 'khác.', startMs: 3100, endMs: 3600 },
  ];
  const segments = tl.build(words);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].text, 'Hầu hết mọi người nghĩ vậy.');
  assert.equal(segments[1].text, 'Nhưng sự thật khác.');

  // Primary chunk covering 1200..1850 should match sentence 0 even if timeMs is at the hold tail (2050).
  const chunk = {
    startMs: 1200,
    endMs: 2100,
    words: [{ text: 'think', startMs: 1200, endMs: 1550 }, { text: 'so.', startMs: 1550, endMs: 1850 }],
  };
  assert.equal(tl.match(segments, chunk, 2050)?.text, 'Hầu hết mọi người nghĩ vậy.');
  // Second sentence chunk matches sentence 1.
  const chunk2 = {
    startMs: 2150,
    endMs: 3500,
    words: [{ text: 'But', startMs: 2150, endMs: 2600 }, { text: 'no.', startMs: 2600, endMs: 3400 }],
  };
  assert.equal(tl.match(segments, chunk2, 2400)?.text, 'Nhưng sự thật khác.');
});

test('SecondaryTimeline splits long unpunctuated runs at commas or internal pauses', () => {
  const tl = new SecondaryTimeline({ maxChars: 36 });
  const words = [
    { text: 'when', startMs: 0, endMs: 200 },
    { text: 'captions', startMs: 200, endMs: 500 },
    { text: 'scroll', startMs: 500, endMs: 800 },
    { text: 'fast,', startMs: 800, endMs: 1100 },
    { text: 'your', startMs: 1150, endMs: 1350 },
    { text: 'eyes', startMs: 1350, endMs: 1600 },
    { text: 'never', startMs: 1600, endMs: 1900 },
    { text: 'get', startMs: 1900, endMs: 2100 },
    { text: 'rest', startMs: 2100, endMs: 2400 },
  ];
  const segments = tl.build(words);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].text, 'when captions scroll fast,');
  assert.equal(segments[1].text, 'your eyes never get rest');
});

test('a sentence too long for the tray is cut into even parts, at a comma where there is one', () => {
  const tl = new SecondaryTimeline();
  const partsOf = (text) => tl.build(spoken(text)).map((s) => s.text);
  assert.deepEqual(partsOf('Your eyes need calm captions, not words that keep on moving.').length, 1);
  assert.deepEqual(partsOf('When text scrolls word by word across the bottom, your eyes never get a moment to rest.'),
    ['When text scrolls word by word across the bottom,', 'your eyes never get a moment to rest.']);
  // One word too many never ends up alone, nor does a part end in "the".
  assert.deepEqual(partsOf('The speed limit on the Autobahn is constantly debated in Germany today.'),
    ['The speed limit on the Autobahn', 'is constantly debated in Germany today.']);

  const long = "elements within the wall but here they've gone for a nice minimal drain right in the center and this shower has a rainfall head";
  const parts = partsOf(long);
  assert.equal(parts.join(' '), long);
  assert.ok(parts.every((p) => p.length <= 64 && !/ (a|the|and)$/.test(p)), parts.join(' | '));

  // Full-width characters take twice the room, and a single long word stays whole.
  assert.equal(partsOf(`${'字'.repeat(20)} ${'字'.repeat(20)}`).length, 2);
  assert.deepEqual(partsOf(`one ${'x'.repeat(80)}`), ['one', 'x'.repeat(80)]);

  // Abbreviations like "Dr. Oz" never split a secondary sentence segment, while "5 ms." / "Main St." still break.
  assert.deepEqual(partsOf('I watched Dr. Oz talk about sleep habits yesterday.'), [
    'I watched Dr. Oz talk about sleep habits yesterday.',
  ]);
  assert.deepEqual(partsOf('It took 5 ms. Then it ran.'), ['It took 5 ms.', 'Then it ran.']);
  assert.deepEqual(partsOf('Meet me on Main St. Then go.'), ['Meet me on Main St.', 'Then go.']);
  const longWithTitle = 'Yesterday afternoon everyone tuned in to watch the live interview with Dr. Oz on national television.';
  const titleParts = partsOf(longWithTitle);
  assert.ok(titleParts.some((p) => p.includes('Dr. Oz')), titleParts.join(' | '));
});

// ---------- CueLookup.recentBefore ----------

test('CueLookup.recentBefore returns a recently ended cue within the grace window for plain and compact cues', () => {
  const plain = [
    { startMs: 1000, endMs: 2000, text: 'first', words: [{ text: 'first', startMs: 1000, endMs: 2000 }] },
    { startMs: 4500, endMs: 5500, text: 'second', words: [{ text: 'second', startMs: 4500, endMs: 5500 }] },
  ];
  const compact = CompactCues.from(plain);
  const lookup = new CueLookup();

  for (const list of [plain, compact]) {
    assert.equal(lookup.recentBefore(list, 800, 1500), null, 'before first cue');
    assert.equal(lookup.recentBefore(list, 1500, 1500), null, 'inside active cue');
    assert.equal(lookup.recentBefore(list, 2600, 1500)?.text, 'first', 'within 1.5s after cue end');
    assert.equal(lookup.recentBefore(list, 3500, 1500)?.text, 'first', 'at exact grace boundary');
    assert.equal(lookup.recentBefore(list, 3600, 1500), null, 'past grace window');
    assert.equal(lookup.recentBefore(list, 6000, 1500)?.text, 'second', 'after final cue');
  }
});

// ---------- TrackProvider.secondaryUrl ----------

test('TrackProvider.secondaryUrl preserves signed tap params for same-source translations and copies pot onto other tracks', () => {
  const enTrack = { languageCode: 'en', kind: 'asr', baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en&kind=asr&expire=1' };
  const viTrack = { languageCode: 'vi', baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=vi&expire=1' };
  const signedEn = 'https://www.youtube.com/api/timedtext?v=abc&lang=en&kind=asr&expire=1&pot=SIGNED_POT&c=WEB&fmt=srv3';

  // Auto-translate from signed EN tap -> keeps pot + c, sets tlang=vi and fmt=json3.
  const autoVi = new URL(TrackProvider.secondaryUrl({ track: enTrack, translationLanguage: 'vi' }, signedEn));
  assert.equal(autoVi.searchParams.get('pot'), 'SIGNED_POT');
  assert.equal(autoVi.searchParams.get('c'), 'WEB');
  assert.equal(autoVi.searchParams.get('tlang'), 'vi');
  assert.equal(autoVi.searchParams.get('fmt'), 'json3');

  // Reverse (signed EN+tlang=vi tap -> original EN): strips tlang while keeping pot.
  const signedVi = `${signedEn}&tlang=vi`;
  const origEn = new URL(TrackProvider.secondaryUrl({ track: enTrack, translationLanguage: null }, signedVi));
  assert.equal(origEn.searchParams.get('pot'), 'SIGNED_POT');
  assert.equal(origEn.searchParams.get('tlang'), null);
  assert.equal(origEn.searchParams.get('fmt'), 'json3');

  // Separate manual VI track -> uses VI baseUrl and copies pot + c from signed EN tap.
  const manualVi = new URL(TrackProvider.secondaryUrl({ track: viTrack, translationLanguage: null }, signedEn));
  assert.equal(manualVi.searchParams.get('lang'), 'vi');
  assert.equal(manualVi.searchParams.get('kind'), null);
  assert.equal(manualVi.searchParams.get('pot'), 'SIGNED_POT');
  assert.equal(manualVi.searchParams.get('c'), 'WEB');
  assert.equal(manualVi.searchParams.get('fmt'), 'json3');
});

// ---------- Settings & Manifest ----------

test('dualTray is on by default and secondary-timeline.js is registered in manifest.json', () => {
  assert.equal(Settings.DEFAULTS.dualTray, true);
  const manifest = require('../manifest.json');
  const mainScripts = manifest.content_scripts.filter((cs) => cs.world === 'MAIN' && cs.js.includes('src/content/main.js'));
  assert.ok(mainScripts.length >= 2);
  for (const cs of mainScripts) {
    const idx = cs.js.indexOf('src/core/secondary-timeline.js');
    const mainIdx = cs.js.indexOf('src/content/main.js');
    assert.ok(idx >= 0 && idx < mainIdx, 'secondary-timeline.js loads before main.js');
  }
});

test('styles.css keeps peeking tray text always small and independent of primary --ytsc-size', () => {
  const css = fs.readFileSync(path.join(__dirname, '../src/content/styles.css'), 'utf8');
  const slotRule = css.match(/#ytsc-guide \.ytsc-tray-slot \{([^}]*)\}/);
  assert.ok(slotRule, '#ytsc-guide .ytsc-tray-slot rule');
  assert.match(slotRule[1], /font-size:\s*min\(clamp\(14px,\s*calc\(var\(--ytsc-player-h,\s*500px\)\s*\*\s*0\.023\),\s*28px\),\s*var\(--ytsc-tray-font-cap,\s*28px\)\)/);
  assert.doesNotMatch(slotRule[1], /--ytsc-size/, 'tray size never scales up with primary caption size');
  assert.match(css, /#ytsc-guide\.ytsc-peeking\[data-ytsc-guide="ready"\] \{[^}]*opacity:\s*1/);
});

// ---------- Controller lazy fetch, pause/grace tray & Shift+L tap-vs-hold ----------

function makeJson3(sentence, startMs = 0, stepMs = 300) {
  const words = sentence.split(' ');
  return {
    events: [
      { tStartMs: 0, dDurationMs: 999999, wWinId: 0 },
      {
        tStartMs: startMs,
        dDurationMs: words.length * stepMs + 500,
        wWinId: 1,
        segs: words.map((w, i) => (i ? { utf8: ` ${w}`, tOffsetMs: i * stepMs } : { utf8: w })),
      },
    ],
  };
}

function makeController({ tracks, translationLanguages = [{ languageCode: 'vi' }], fetchImpl, browserLang = 'vi-VN' } = {}) {
  const EN = { languageCode: 'en', kind: 'asr', baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en&kind=asr' };
  const trackList = tracks || [EN];
  const provider = new TrackProvider();
  provider.getTracksWithSource = () => ({ tracks: trackList, translationLanguages, defaultTrack: trackList[0], source: 'test' });
  provider.getPlayer = () => ({ setOption() {} });
  const fetched = [];
  provider.fetchUrl = async (url) => {
    fetched.push(url);
    return fetchImpl ? fetchImpl(url) : makeJson3('Xin chào thế giới.');
  };

  const rendered = [];
  const overlay = {
    mount() {},
    clear() {},
    destroy() {},
    resetSpeaker() {},
    showToast() {},
    render(chunk, timeMs, tray) { rendered.push({ chunk, timeMs, tray }); },
  };

  const video = { currentTime: 0.2, paused: false, isConnected: true };
  let controlsShown = false;
  const controller = new StableCaptionsController({
    provider,
    parser: new Json3Parser(),
    chunker: new CaptionChunker(),
    disfluency: new Disfluency(),
    normalizer: new CaptionNormalizer(),
    lookup: new CueLookup(),
    secondaryTimeline: new SecondaryTimeline(),
    overlay,
  });
  controller.currentVideoId = () => 'abc';
  controller.browserLanguage = () => browserLang;
  controller.captionsEnabled = () => true;
  controller.adShowing = () => false;
  controller.controlsVisible = () => controlsShown;
  controller.attachVideo = () => { controller.video = video; controller.renderNow(); };
  controller.renderNow = () => {
    const timeMs = video.currentTime * 1000;
    const show = controller.captionsEnabled() && !controller.adShowing();
    let cue = show ? controller.lookup.atTime(controller.cues, timeMs) : null;
    let highlightMs = timeMs;
    if (!cue && show && video.paused && controller.pauseGraceMs > 0) {
      const recent = controller.lookup.recentBefore(controller.cues, timeMs, controller.pauseGraceMs);
      if (recent) {
        cue = recent;
        highlightMs = recent.words.at(-1).startMs;
      }
    }
    const tray = cue ? controller.resolveSecondaryTray(cue, highlightMs) : null;
    if (tray) overlay.render(cue, highlightMs, tray);
    else overlay.render(cue, highlightMs);
  };

  const signedEnUrl = `${EN.baseUrl}&pot=LIVE_POT&fmt=json3`;
  controller.useTimeline(makeJson3('Hello world today.'), signedEnUrl, 'tap lang=en', 'tap', 'abc');
  controller.videoId = 'abc';

  return {
    controller,
    video,
    fetched,
    rendered,
    setControlsShown: (v) => { controlsShown = v; },
    EN,
  };
}

test('secondary track is lazy-fetched only on pause/controls/peek and cached afterwards', async () => {
  const { controller, video, fetched, rendered, setControlsShown } = makeController();

  // Normal playback with controls hidden -> zero secondary fetches, no tray.
  assert.equal(fetched.length, 0);
  assert.equal(rendered.at(-1).tray, undefined);

  // Pause (controls appear) -> triggers lazy fetch with signed pot param.
  video.paused = true;
  setControlsShown(true);
  controller.renderNow();
  assert.equal(fetched.length, 1);
  const url = new URL(fetched[0]);
  assert.equal(url.searchParams.get('tlang'), 'vi');
  assert.equal(url.searchParams.get('pot'), 'LIVE_POT');

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(rendered.at(-1).tray?.text, 'Xin chào thế giới.');
  assert.equal(rendered.at(-1).tray?.lang, 'vi');
  assert.equal(rendered.at(-1).tray?.peeking, false);

  // Resume then pause again -> served from cache with zero additional fetches.
  video.paused = false;
  setControlsShown(false);
  controller.renderNow();
  assert.equal(rendered.at(-1).tray, undefined);

  video.paused = true;
  setControlsShown(true);
  controller.renderNow();
  assert.equal(fetched.length, 1, 'cached secondary track does not refetch');
  assert.equal(rendered.at(-1).tray?.text, 'Xin chào thế giới.');
});

test('translation stays open for the whole pause, also after YouTube hides its controls', async () => {
  const { controller, video, rendered, setControlsShown } = makeController();
  video.paused = true;
  setControlsShown(true);
  controller.renderNow();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(rendered.at(-1).tray?.peeking, false, 'the controls hold it open');

  setControlsShown(false);
  controller.renderNow();
  assert.equal(rendered.at(-1).tray?.text, 'Xin chào thế giới.');
  assert.equal(rendered.at(-1).tray?.peeking, true, 'held open without the controls');

  // Playing on closes it, and the setting still turns it off.
  video.paused = false;
  controller.renderNow();
  assert.equal(rendered.at(-1).tray, undefined);
  video.paused = true;
  controller.dualTrayEnabled = () => false;
  controller.renderNow();
  assert.equal(rendered.at(-1).tray, undefined);
});

test('pausing during the grace window after a chunk holds that chunk and its tray translation', async () => {
  const { controller, video, rendered, setControlsShown } = makeController();
  video.paused = true;
  setControlsShown(true);
  controller.renderNow();
  await new Promise((r) => setTimeout(r, 10));

  // Primary cue ends around 1400ms (0..900ms + 500ms hold). Pause at 2100ms (700ms after end).
  const endMs = controller.cues.cueAt(0).endMs;
  video.currentTime = (endMs + 700) / 1000;
  controller.renderNow();
  assert.equal(rendered.at(-1).chunk?.text, 'Hello world today.');
  assert.equal(rendered.at(-1).tray?.text, 'Xin chào thế giới.');

  // Pause well past 1500ms grace window -> hides caption and tray.
  video.currentTime = (endMs + 2200) / 1000;
  controller.renderNow();
  assert.equal(rendered.at(-1).chunk, null);
});

test('unified Shift+L taps to switch language and holds to peek tray without switching', async () => {
  const { controller, rendered } = makeController();
  controller.peekHoldMs = 15;
  let toggled = 0;
  controller.toggleCaptionLanguage = async () => { toggled++; };

  const keyEvent = (type, extra = {}) => ({
    type,
    code: 'KeyL',
    key: 'L',
    shiftKey: true,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    repeat: false,
    target: null,
    prevented: false,
    stopped: false,
    preventDefault() { this.prevented = true; },
    stopImmediatePropagation() { this.stopped = true; },
    ...extra,
  });

  // 1. Quick tap (< peekHoldMs) -> toggles language, does not enter peek.
  const down1 = keyEvent('keydown');
  controller.onLanguageKey(down1);
  assert.equal(down1.prevented, true);
  assert.equal(down1.stopped, true);
  controller.onLanguageKeyUp(keyEvent('keyup'));
  assert.equal(toggled, 1);
  assert.equal(controller.peeking, false);

  // 2. Hold (>= peekHoldMs) -> enters peek, swallows repeat events, releases without toggling.
  controller.onLanguageKey(keyEvent('keydown'));
  const repeat = keyEvent('keydown', { repeat: true });
  controller.onLanguageKey(repeat);
  assert.equal(repeat.prevented, true, 'swallows repeat so YouTube L seek never leaks');
  assert.equal(repeat.stopped, true);

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(controller.peeking, true);
  assert.equal(rendered.at(-1).tray?.peeking, true);
  assert.equal(rendered.at(-1).tray?.text, 'Xin chào thế giới.');

  controller.onLanguageKeyUp(keyEvent('keyup'));
  assert.equal(controller.peeking, false);
  assert.equal(toggled, 1, 'holding does not toggle language on release');
  assert.equal(rendered.at(-1).tray, undefined);
});

test('turning dualTray off suppresses pause/controls tray while keeping explicit Shift+L hold-to-peek', async () => {
  const { controller, video, fetched, rendered, setControlsShown } = makeController();
  controller.dualTrayEnabled = () => false;

  // Pause with dualTray off -> no secondary fetch and no tray.
  video.paused = true;
  setControlsShown(true);
  controller.renderNow();
  assert.equal(fetched.length, 0);
  assert.equal(rendered.at(-1).tray, undefined);

  // Explicit hold-to-peek still works on demand.
  video.paused = false;
  setControlsShown(false);
  controller.startPeeking();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetched.length, 1);
  assert.equal(rendered.at(-1).tray?.text, 'Xin chào thế giới.');
  assert.equal(rendered.at(-1).tray?.peeking, true);
  controller.stopPeeking();
});

test('failed secondary fetch caches the miss per video and stays quietly single-line', async () => {
  const { controller, video, fetched, rendered, setControlsShown } = makeController({
    fetchImpl: async () => { throw new Error('empty body'); },
  });
  video.paused = true;
  setControlsShown(true);
  controller.renderNow();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetched.length, 1);
  assert.equal(rendered.at(-1).tray, undefined);

  // Pausing again does not hammer YouTube with retries.
  controller.renderNow();
  assert.equal(fetched.length, 1);
});

test('same-language videos never fetch a secondary track', () => {
  const { controller, video, fetched, setControlsShown } = makeController({ browserLang: 'en-US' });
  video.paused = true;
  setControlsShown(true);
  controller.renderNow();
  assert.equal(fetched.length, 0);
});

// ---------- Navigation, retries & same-language guards ----------

const settle = () => new Promise((r) => setTimeout(r, 10));
const track = (videoId, languageCode, kind) => ({
  languageCode,
  ...(kind ? { kind } : {}),
  baseUrl: `https://www.youtube.com/api/timedtext?v=${videoId}&lang=${languageCode}${kind ? `&kind=${kind}` : ''}`,
});
const listing = (...tracks) => () => ({
  tracks, translationLanguages: [{ languageCode: 'vi' }], defaultTrack: tracks[0] || null, source: 'test',
});
const makeTap = (videoId, query, sentence) => ({
  url: `https://www.youtube.com/api/timedtext?v=${videoId}&${query}&pot=P&fmt=json3`,
  body: JSON.stringify(makeJson3(sentence)),
  videoId,
  lang: 'en',
  at: Date.now(),
});
const requestedVideos = (fetched) => fetched.map((url) => new URL(url).searchParams.get('v'));

/** Pauses with the controls showing on a controller that is switched on. */
function makePaused(options) {
  const setup = makeController(options);
  setup.controller.switchedOn = () => true;
  setup.controller.power = () => 'on';
  setup.controller.pollMs = 1;
  setup.video.paused = true;
  setup.setControlsShown(true);
  setup.tray = () => setup.rendered.at(-1).tray?.text;
  setup.install = (entry) => {
    setup.controller.rememberTap(entry);
    return setup.controller.loadFromTap(entry);
  };
  return setup;
}

test('a tap that installs the next video never shows the previous video\'s translation', async () => {
  let count = 0;
  const { controller, fetched, rendered, tray, install } = makePaused({
    fetchImpl: async () => makeJson3(`Bản dịch ${++count}.`),
  });
  controller.renderNow();
  await settle();
  assert.equal(tray(), 'Bản dịch 1.');

  controller.currentVideoId = () => 'next';
  controller.provider.getTracksWithSource = listing(track('next', 'en', 'asr'));
  const seen = rendered.length;
  await install(makeTap('next', 'lang=en&kind=asr', 'Second video words.'));
  await controller.reload(); // yt-navigate-finish, after the tap
  await settle();
  assert.ok(rendered.slice(seen).every((r) => r.tray?.text !== 'Bản dịch 1.'));
  assert.equal(tray(), 'Bản dịch 2.');
  assert.deepEqual(requestedVideos(fetched), ['abc', 'next']);
});

test('tracks still listed for the previous video are never requested, and planning retries', async () => {
  const { controller, fetched, tray, install } = makePaused();
  controller.currentVideoId = () => 'next'; // the provider still lists abc's tracks
  await install(makeTap('next', 'lang=en&kind=asr', 'Second video words.'));
  await settle();
  assert.deepEqual(fetched, []);

  controller.provider.getTracksWithSource = listing(track('next', 'en', 'asr'));
  await controller.reload();
  await settle();
  assert.deepEqual(requestedVideos(fetched), ['next']);
  assert.equal(tray(), 'Xin chào thế giới.');
});

test('the previous video\'s captions still on screen do not plan the next video\'s translation', async () => {
  const { controller, fetched } = makePaused();
  controller.currentVideoId = () => 'next';
  controller.provider.getTracksWithSource = listing(track('next', 'en', 'asr'));
  controller.renderNow();
  await settle();
  assert.deepEqual(fetched, []);
});

test('tracks listed only after the captions loaded still bring a translation', async () => {
  for (const arrive of ['reload', 'startPeeking', 'renderNow']) {
    const { controller, fetched, tray, install } = makePaused();
    let lookups = 0;
    controller.currentVideoId = () => 'next';
    controller.provider.getTracksWithSource = () => { lookups++; return listing()(); };
    await install(makeTap('next', 'lang=en&kind=asr', 'Second video words.'));
    const before = lookups;
    for (let i = 0; i < 20; i++) controller.renderNow();
    assert.equal(lookups, before, 'does not search for tracks on every frame');
    assert.deepEqual(fetched, []);

    controller.provider.getTracksWithSource = listing(track('next', 'en', 'asr'));
    if (arrive === 'renderNow') controller._secondaryRetryAt = 0; // the retry delay has passed
    await controller[arrive]();
    await settle();
    assert.equal(fetched.length, 1, arrive);
    assert.equal(tray(), 'Xin chào thế giới.', arrive);
  }
});

test('words the player downloaded itself replace an earlier failed translation', async () => {
  const { controller, fetched, tray, install } = makePaused({
    fetchImpl: async () => { throw new Error('empty body'); },
  });
  controller.renderNow();
  await settle();
  assert.equal(tray(), undefined);
  const english = makeTap('abc', 'lang=en&kind=asr', 'Hello world today.');
  await install(english);
  await settle();
  assert.equal(fetched.length, 1, 'a new download alone does not repeat the failed request');

  // Shift+L to Vietnamese and back.
  await install(makeTap('abc', 'lang=en&kind=asr&tlang=vi', 'Xin chào từ trình phát.'));
  await controller.loadFromTap(english);
  assert.equal(tray(), 'Xin chào từ trình phát.');
});

test('another track of the language on screen is not a translation, another script is', async () => {
  const same = makePaused({ tracks: [track('abc', 'en'), track('abc', 'en', 'asr')], browserLang: 'en-US' });
  const toasts = [];
  same.controller.showToast = (text) => toasts.push(text);
  same.controller.renderNow();
  same.controller.startPeeking();
  await settle();
  assert.deepEqual(same.fetched, []);
  assert.deepEqual(toasts, ['Already in English']);

  const scripts = makePaused({
    tracks: [track('abc', 'zh-Hans'), track('abc', 'zh-Hant')], browserLang: 'zh-Hant',
  });
  scripts.fetched.length = 0;
  await scripts.install(makeTap('abc', 'lang=zh-Hans', 'Hello world today.'));
  await settle();
  assert.deepEqual(scripts.fetched.map((url) => new URL(url).searchParams.get('lang')), ['zh-Hant']);
});

// ---------- The caption shows the whole sentence the tray translates ----------

/** One word every 300ms from `startMs`, each as long as that. */
const spoken = (text, startMs = 0) => text.split(' ')
  .map((word, i) => ({ text: word, startMs: startMs + i * 300, endMs: startMs + (i + 1) * 300 }));
const segmentOver = (startMs, endMs, text = 'Bản dịch.') => ({ startMs, endMs, text });
const cueText = (cues, { from, to }) => cues.slice(from, to + 1).map((c) => c.text).join(' ');

test('cueRange finds every cue of the translated sentence, from any of them, and joinCues joins them', () => {
  const tl = new SecondaryTimeline();
  const first = 'When text scrolls word by word, your eyes never rest.';
  const words = [...spoken(first), ...spoken('Your eyes need calm captions instead.', 5400)];
  const cues = new CaptionChunker().build(words);
  const segments = [segmentOver(0, 5000), segmentOver(5400, 7700)];
  const own = cues.filter((c) => c.startMs < 5000).length;
  assert.ok(own >= 2);
  for (let i = 0; i < own; i++) {
    assert.deepEqual(tl.cueRange(segments, segments[0], cues, i), { from: 0, to: own - 1 });
  }
  assert.deepEqual(tl.cueRange(segments, segments[1], cues, own), { from: own, to: cues.length - 1 });
  assert.equal(tl.cueRange(segments, segments[1], cues, 0), null, 'a cue of another sentence');

  const joined = tl.joinCues(cues, 0, own - 1);
  assert.equal(joined.text, first);
  assert.equal(joined.words.map((w) => w.text).join(' '), first);
  assert.equal(joined.startMs, cues[0].startMs);
  assert.equal(joined.endMs, cues[own - 1].endMs);

  const compact = CompactCues.from(cues);
  const onScreen = compact.cueAt(1);
  assert.deepEqual(tl.cueRange(segments, segments[0], compact, 1), { from: 0, to: own - 1 });
  assert.equal(tl.joinCues(compact, 0, own - 1).text, first);
  assert.equal(compact.cueAt(1), onScreen, 'the cue on screen keeps its identity');
});

test('cueRange cuts a run too long for the caption into even parts, the same from every cue', () => {
  const tl = new SecondaryTimeline();
  const words = spoken(Array.from({ length: 48 }, (_, i) => `word${i}`).join(' '));
  const cues = new CaptionChunker().build(words);
  const segments = [segmentOver(0, 48 * 300)];
  const parts = new Map();
  cues.forEach((cue, i) => {
    const range = tl.cueRange(segments, segments[0], cues, i);
    assert.ok(range.from <= i && i <= range.to);
    parts.set(`${range.from}-${range.to}`, cueText(cues, range));
  });
  const texts = [...parts.values()];
  assert.equal(texts.length, 6);
  assert.equal(texts.join(' '), words.map((w) => w.text).join(' '), 'no overlap, nothing lost');
  const lengths = texts.map((t) => t.length);
  assert.ok(Math.max(...lengths) - Math.min(...lengths) <= 30, lengths.join());

  assert.ok(Math.max(...lengths) <= 60, lengths.join());

  // Full-width characters take twice the room.
  const wide = Array.from({ length: 4 }, (_, i) => ({ text: '字'.repeat(14), startMs: i * 1000, endMs: i * 1000 + 900, words: [] }));
  const long = [segmentOver(0, 4000)];
  assert.deepEqual(tl.cueRange(long, long[0], wide, 0), { from: 0, to: 1 });
  assert.deepEqual(tl.cueRange(long, long[0], wide, 3), { from: 2, to: 3 });
});

test('a sentence never takes in another speaker or a music note', () => {
  const tl = new SecondaryTimeline();
  const cue = (text, startMs, flags = {}) => ({
    text, startMs, endMs: startMs + 1000, words: [{ text, startMs, endMs: startMs + 1000, ...flags }],
  });
  const cues = [cue('a', 0), cue('b', 1000), cue('c', 2000, { speakerStart: true }), cue('d', 3000),
    cue('♪', 4000, { standalone: true }), cue('e', 5000)];
  const segments = [segmentOver(0, 6000)];
  const ranges = cues.map((_, i) => tl.cueRange(segments, segments[0], cues, i));
  assert.deepEqual(ranges.map(({ from, to }) => [from, to]), [[0, 1], [0, 1], [2, 3], [2, 3], [4, 4], [5, 5]]);
});

test('joining manual captions drops their line breaks, except before a second speaker', () => {
  const tl = new SecondaryTimeline();
  const words = (...list) => list.map(([text, flags], i) => ({ text, startMs: i, endMs: i + 1, ...flags }));
  const cues = [
    { startMs: 0, endMs: 9, text: 'one two', words: words(['one', { cueStart: true }], ['two', { lineBreak: true }]) },
    { startMs: 9, endMs: 19, text: '- Hi. - Hello.', words: words(['- Hi.', { cueStart: true }], ['- Hello.', { lineBreak: true }]) },
  ];
  const joined = tl.joinCues(cues, 0, 1);
  assert.deepEqual(joined.words.map((w) => Boolean(w.lineBreak)), [false, false, true, true]);
  assert.equal(cues[0].words[1].lineBreak, true, 'leaves the timeline alone');
});

/** Runs the controller's own renderNow over two sentences, the first with a pause inside. */
function makeSentences() {
  const english = [
    ...spoken('When text scrolls word by word'),
    ...spoken('here, your eyes never rest.', 3400),
    ...spoken('Wait.', 9000),
  ];
  const events = (words) => ({
    events: [{
      tStartMs: 0, dDurationMs: 11000,
      segs: words.map((w, i) => ({ utf8: `${i ? ' ' : ''}${w.text}`, tOffsetMs: w.startMs })),
    }],
  });
  const vietnamese = [
    ...'Khi chữ cứ chạy từng từ một ở dưới, mắt chẳng bao giờ nghỉ.'.split(' ')
      .map((text, i) => ({ text, startMs: i * 380 })),
    { text: 'Khoan.', startMs: 9000 },
  ];
  const setup = makeController({ fetchImpl: async () => events(vietnamese) });
  const { controller, video, rendered } = setup;
  delete controller.renderNow;
  controller.switchedOn = () => true;
  controller.useTimeline(events(english), `${setup.EN.baseUrl}&pot=P&fmt=json3`, 'tap', 'tap', 'abc');
  setup.at = (ms) => {
    video.currentTime = ms / 1000;
    controller.renderNow();
    return rendered.at(-1).chunk;
  };
  return setup;
}

test('with the tray open the caption holds the whole sentence still until the next one', async () => {
  const { controller, setControlsShown, at } = makeSentences();
  const sentence = 'When text scrolls word by word here, your eyes never rest.';

  const short = at(400);
  assert.equal(short.text, 'When text scrolls word by word');
  setControlsShown(true);
  assert.equal(at(400), short, 'nothing changes before the translation is there');
  await settle();

  const whole = at(400);
  assert.equal(whole.text, sentence);
  assert.equal(whole.sentence, true);
  assert.equal(controller.lookup.atTime(controller.cues, 3300), null, 'a silence between two cues');
  for (let ms = 0; ms < 6300; ms += 50) assert.equal(at(ms), whole, `${ms}ms`);

  assert.equal(at(9100).text, 'Wait.');
  assert.equal(at(9100).sentence, undefined);
  assert.equal(at(8000), null, 'the silence after a sentence still clears it');

  // Closed again, also in the silence: back to the short caption.
  assert.equal(at(400).text, whole.text);
  setControlsShown(false);
  assert.equal(at(400).text, short.text);
  assert.equal(at(3300), null);
});

test('changing caption settings rebuilds the sentence on screen', async () => {
  const { controller, setControlsShown, at } = makeSentences();
  setControlsShown(true);
  at(400);
  await settle();
  const before = at(400);
  controller.rechunk();
  const after = at(400);
  assert.notEqual(after, before);
  assert.equal(after.text, before.text);
  controller.stop();
  assert.equal(controller._sentence, null);
});

test('no part of a sentence is wider than the caption, except a single cue that is', () => {
  const tl = new SecondaryTimeline();
  const partsOf = (...widths) => {
    const cues = widths.map((n, i) => ({ text: 'x'.repeat(n), startMs: i * 1000, endMs: i * 1000 + 900, words: [] }));
    const segments = [segmentOver(0, widths.length * 1000)];
    const ranges = cues.map((_, i) => tl.cueRange(segments, segments[0], cues, i));
    return [...new Set(ranges.map(({ from, to }) => `${from}-${to}`))];
  };
  assert.deepEqual(partsOf(35, 35, 35), ['0-0', '1-1', '2-2']);
  assert.deepEqual(partsOf(30, 29), ['0-1'], 'exactly 60 with the space between');
  assert.deepEqual(partsOf(30, 30), ['0-0', '1-1']);
  assert.deepEqual(partsOf(18, 18, 18, 18), ['0-1', '2-3'], 'even, not 3 + 1');
  assert.deepEqual(partsOf(20, 70, 20), ['0-0', '1-1', '2-2']);
});

test('a silence stops holding the sentence when its translation is no longer the one shown', async () => {
  const { controller, setControlsShown, at } = makeSentences();
  setControlsShown(true);
  at(400);
  await settle();
  assert.equal(at(400).sentence, true);
  assert.equal(at(3300).sentence, true);
  controller.learnedCaptionLanguage = () => 'en'; // the language on screen: no translation any more
  controller.invalidateSecondaryPlan();
  assert.equal(at(3300), null);
});

test('a long silence inside one translation takes the caption down', async () => {
  const { controller, video, setControlsShown, at } = makeSentences();
  controller.cues = [
    { startMs: 0, endMs: 1500, text: 'One', index: 0, words: [{ text: 'One', startMs: 0, endMs: 1000 }] },
    { startMs: 8500, endMs: 9500, text: 'two.', index: 1, words: [{ text: 'two.', startMs: 8500, endMs: 9000 }] },
  ];
  setControlsShown(true);
  at(400);
  await settle();
  const [entry] = controller.secondaryCache.values();
  entry.segments = [segmentOver(0, 9500)];
  assert.equal(at(400).text, 'One two.');
  assert.equal(at(2500).text, 'One two.');
  for (const paused of [false, true]) {
    video.paused = paused;
    assert.equal(at(5000), null);
  }
  assert.equal(at(8600).text, 'One two.');
});

test('translation parts of an unspaced sentence stay within the limit', () => {
  const words = ['A', '猫', '狗', '鸟', '鱼'].map((text, i) => ({ text, startMs: i * 300, endMs: (i + 1) * 300, ...(i ? { glue: true } : {}) }));
  const tl = new SecondaryTimeline({ maxChars: 4 });
  const parts = tl.build(words).map((s) => s.text);
  assert.equal(parts.join(''), 'A猫狗鸟鱼');
  for (const part of parts) assert.ok(tl._columns(part) <= 4, parts.join(' | '));
});

test('cueRange counts no space between glued cues', () => {
  const cue = (text, i, glue) => ({
    text, startMs: i * 1000, endMs: (i + 1) * 1000,
    words: [{ text, startMs: i * 1000, endMs: (i + 1) * 1000, ...(glue ? { glue } : {}) }],
  });
  const tl = new SecondaryTimeline();
  const segments = [{ startMs: 0, endMs: 2000, text: 'one translation' }];
  const a = 'あ'.repeat(15);
  const glued = [cue(a, 0), cue(a, 1, true)];
  assert.deepEqual(tl.cueRange(segments, segments[0], glued, 0), { from: 0, to: 1 });
  assert.equal(tl.joinCues(glued, 0, 1).text, a + a);
  // With a space between them they are one column too wide.
  assert.deepEqual(tl.cueRange(segments, segments[0], [cue(a, 0), cue(a, 1)], 0), { from: 0, to: 0 });
});
