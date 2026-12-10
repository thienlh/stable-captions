const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../site/demo.js'), 'utf8');

class El {
  constructor() {
    this.dataset = {};
    this.style = { setProperty() {} };
    const classes = new Set();
    this.classList = {
      add: (...n) => n.forEach((c) => classes.add(c)),
      remove: (...n) => n.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
    };
    this.offsetWidth = 0;
    this.textContent = '';
    this.children = [];
    this.listeners = new Map();
  }
  appendChild(child) { this.children.push(child); return child; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(event) {
    for (const fn of this.listeners.get(event.type) || []) fn(event);
  }
  append() {}
  replaceChildren() {}
  querySelector() { return null; }
}

const PlayerState = { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3 };

/** Runs the tour on a fake clock. `tick(ms)` plays frames 100ms apart. */
function loadDemo({ ready = true, player = {} } = {}) {
  let now = 0;
  let pendingFrame = null;
  const listeners = new Map();
  const dispatch = (type, event) => listeners.get(type)?.(event);
  const screen = new El();
  const overlay = new El();
  const toast = new El();
  const iframe = { contentWindow: {} };
  let events;
  const sandbox = {
    performance: { now: () => now },
    requestAnimationFrame(fn) { pendingFrame = fn; return 1; },
    setTimeout: () => 0, // toasts and the clean-captions hold are not under test
    clearTimeout() {},
    ResizeObserver: class { observe() {} },
    Element: El,
    location: { origin: 'https://stable.monster' },
    document: {
      head: { appendChild() {} },
      createElement: () => new El(),
      createTextNode: () => new El(),
      querySelector: (s) => (s === '.screen' ? screen : null),
      querySelectorAll: () => [],
      getElementById: (id) => ({ player: iframe, 'ytsc-overlay': overlay, 'ytsc-toast': toast })[id] || null,
    },
    matchMedia: () => ({ matches: false }),
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
    YT: {
      PlayerState,
      Player: function Player(id, options) { events = options.events; return player; },
    },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(source, sandbox);
  sandbox.onYouTubeIframeAPIReady();
  const start = () => events.onReady({ target: player });
  if (ready) start();

  const tick = (ms) => {
    for (let t = 0; t < ms; t += 100) {
      now += 100;
      const frame = pendingFrame;
      pendingFrame = null;
      frame?.();
    }
  };
  const press = (key, { shiftKey = false, altKey = false, code = '' } = {}) => {
    const event = {
      key, code, shiftKey, altKey, ctrlKey: false, metaKey: false, repeat: false, target: null,
      preventDefault() {}, stopPropagation() {},
    };
    dispatch('keydown', event);
  };
  const announceExtension = (origin = 'https://www.youtube-nocookie.com', source = iframe.contentWindow) => {
    dispatch('message', { data: 'ytsc:player-present', origin, source });
  };
  return { screen, overlay, toast, tick, press, start, events, announceExtension };
}

test('an idle visitor sees the tour start over at the end of the loop', () => {
  const demo = loadDemo();
  demo.tick(85_000);
  assert.equal(demo.screen.dataset.ytscStyle, 'tiktok');
  assert.equal(demo.screen.dataset.ytscTiktokWindow, '50');
  demo.tick(8_000); // past the 92s loop
  assert.equal(demo.screen.dataset.ytscStyle, 'frosted');
  assert.equal(demo.screen.dataset.ytscTiktokWindow, 'off');
  assert.equal(demo.screen.dataset.ytscSize, 'medium');
});

test("a visitor's own changes are not wiped by the loop restart while they are trying keys", () => {
  const demo = loadDemo();
  demo.tick(90_000);
  demo.press('w'); // Short background 50% → 75%
  assert.equal(demo.screen.dataset.ytscTiktokWindow, '75');
  demo.tick(5_000); // the loop ends at 92s
  assert.equal(demo.screen.dataset.ytscStyle, 'tiktok', 'still what the visitor set');
  assert.equal(demo.screen.dataset.ytscTiktokWindow, '75');
  demo.press('+');
  assert.equal(demo.screen.dataset.ytscSize, 'xlarge'); // the tour had set Large
});

test('once the visitor stops, the tour restarts from its first step', () => {
  const demo = loadDemo();
  demo.tick(90_000);
  demo.press('w');
  demo.tick(25_000); // past the loop end, and idle for the 20s the tour waits
  assert.equal(demo.screen.dataset.ytscStyle, 'frosted');
  assert.equal(demo.screen.dataset.ytscTiktokWindow, 'off');
  // The restart happened at most a few seconds ago, so the tour is at its start:
  // captions came on, but the size step (9s in) has not fired, nor every missed step at once.
  assert.equal(demo.screen.dataset.ytscSize, 'medium');
  demo.tick(10_000);
  assert.equal(demo.screen.dataset.ytscSize, 'large', 'the tour runs again');
});

test('the clip starts playing again after a player call throws at the clip end', () => {
  let time = 200; // past the clip end
  let playerState = PlayerState.ENDED;
  let stateCalls = 0;
  const player = {
    getCurrentTime: () => time,
    getPlayerState() {
      stateCalls++;
      if (stateCalls === 1) throw new Error('player not ready');
      return playerState;
    },
    seekTo(seconds) { time = seconds; }, // the clock follows the seek, as on YouTube
    playVideo() { playerState = PlayerState.PLAYING; },
    getOptions: () => [],
  };
  const demo = loadDemo({ player });
  demo.tick(300);
  assert.ok(stateCalls >= 1, 'the failing call was made');
  assert.equal(time, 13, 'back at the clip start');
  assert.equal(playerState, PlayerState.PLAYING, 'and playing, not left stopped');
});

test('an installed extension owns CC from player startup, even with a slow embed', () => {
  let unloads = 0;
  const player = { getOptions: () => ['captions'], unloadModule() { unloads++; } };
  const demo = loadDemo({ ready: false, player });
  demo.tick(10_000);
  assert.equal(demo.overlay.classList.contains('ytsc-visible'), false);
  demo.announceExtension();
  demo.start();
  demo.events.onStateChange({ data: PlayerState.PLAYING });
  demo.events.onApiChange();
  demo.tick(50_000); // includes the clean-captions example
  demo.press('C', { shiftKey: true });
  assert.equal(demo.overlay.classList.contains('ytsc-visible'), false);
  assert.equal(demo.toast.classList.contains('ytsc-toast-visible'), false);
  assert.equal(unloads, 0, 'the tour leaves the player CC control alone');
});

test('only the demo iframe can retire an already visible tour', () => {
  const demo = loadDemo();
  demo.announceExtension('https://other.example');
  demo.announceExtension('https://www.youtube-nocookie.com', {});
  demo.tick(50_000);
  assert.equal(demo.overlay.classList.contains('ytsc-visible'), true);
  demo.announceExtension();
  assert.equal(demo.overlay.classList.contains('ytsc-visible'), false);
  assert.equal(demo.toast.classList.contains('ytsc-toast-visible'), false);
  demo.tick(95_000);
  demo.press('C', { shiftKey: true });
  assert.equal(demo.overlay.classList.contains('ytsc-visible'), false);
});

test('Short entrance animation in the site demo survives cue swaps until glow finishes, and does not replay', () => {
  const demo = loadDemo();
  const textEl = demo.overlay.children[0];
  assert.equal(textEl.className, 'ytsc-text');
  demo.tick(67_000); // tour switches to Short at 67s (80.0s into the clip)
  assert.equal(demo.screen.dataset.ytscStyle, 'tiktok');
  assert.equal(demo.overlay.classList.contains('ytsc-fresh'), true, 'switching into Short plays the intro');

  // Crossing the next cue boundary 233ms later keeps ytsc-fresh alive on the same .ytsc-text node.
  demo.tick(500);
  assert.equal(demo.overlay.children[0], textEl, 'same .ytsc-text node persists across cues');
  assert.equal(demo.overlay.classList.contains('ytsc-fresh'), true, 'in-flight intro survives next cue');

  // Once the glow ends, later cues stay steady without re-triggering.
  textEl.dispatchEvent({ type: 'animationend', target: textEl, animationName: 'ytsc-short-glow' });
  assert.equal(demo.overlay.classList.contains('ytsc-fresh'), false);
  demo.tick(5_000);
  assert.equal(demo.screen.dataset.ytscStyle, 'tiktok');
  assert.equal(demo.overlay.classList.contains('ytsc-fresh'), false, 'later cues in Short stay steady');

  // Switching away to Frosted and back to Short triggers the intro once again.
  demo.press('c', { altKey: true, code: 'KeyC' });
  assert.equal(demo.screen.dataset.ytscStyle, 'frosted');
  assert.equal(demo.overlay.classList.contains('ytsc-fresh'), false);
  demo.press('c', { altKey: true, code: 'KeyC' });
  assert.equal(demo.screen.dataset.ytscStyle, 'tiktok');
  assert.equal(demo.overlay.classList.contains('ytsc-fresh'), true);

  // Hiding captions with C and re-enabling them via Shift+C (clean-verbatim demo) arms the intro too.
  textEl.dispatchEvent({ type: 'animationend', target: textEl, animationName: 'ytsc-short-glow' });
  demo.press('c');
  assert.equal(demo.overlay.classList.contains('ytsc-visible'), false);
  demo.press('C', { shiftKey: true });
  assert.equal(demo.overlay.classList.contains('ytsc-visible'), true);
  assert.equal(demo.overlay.classList.contains('ytsc-fresh'), true, 'Shift+C from captions-off plays Short intro');
});

test('site/index.html disables Short entrance animations at matching specificity for reduced motion and forced colors', () => {
  const html = fs.readFileSync(path.join(__dirname, '../site/index.html'), 'utf8');
  assert.match(html, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.screen\[data-ytsc-style="tiktok"\] #ytsc-overlay\.ytsc-fresh,\s*\.screen\[data-ytsc-style="tiktok"\] #ytsc-overlay\.ytsc-fresh \.ytsc-text \{ animation: none; \}/);
  assert.match(html, /@media \(forced-colors: active\)[\s\S]*\.screen\[data-ytsc-style="tiktok"\] #ytsc-overlay\.ytsc-fresh \.ytsc-text \{ animation: none; \}/);
});
