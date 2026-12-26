const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/core/compact-timeline.js');
const fs = require('node:fs');
const path = require('node:path');

// A tiny DOM: parent links, isConnected, classList and the few calls overlay.js makes.
class FakeElement {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.parentNode = null;
    this.style = {
      props: {},
      setProperty(name, value) { this.props[name] = value; },
      removeProperty(name) { delete this.props[name]; },
    };
    this.attributes = {};
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
      contains: (name) => classes.has(name),
    };
    this.offsetWidth = 0;
    this.offsetHeight = 0;
    this.dataset = {};
    this.animations = [];
    this.listeners = new Map();
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(event) {
    for (const fn of this.listeners.get(event.type) || []) fn(event);
  }
  get isConnected() { return this === root || Boolean(this.parentNode?.isConnected); }
  set textContent(value) {
    this.children.forEach((c) => { c.parentNode = null; });
    this.children = [];
    this._text = value || undefined;
  }
  get textContent() { return this._text ?? this.children.map((c) => c.textContent).join(''); }
  appendChild(child) {
    child.remove?.();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  setAttribute(name, value) { this.attributes[name] = value; }
  animate(keyframes, options) {
    const anim = { keyframes, options, cancelled: false, cancel() { this.cancelled = true; } };
    this.animations.push(anim);
    return anim;
  }
}

const root = new FakeElement('html');
const player = root.appendChild(new FakeElement('div'));
globalThis.document = {
  documentElement: root,
  body: root,
  createElement: (tag) => new FakeElement(tag),
  createTextNode: (text) => Object.assign(new FakeElement('#text'), { _text: text }),
  querySelector: (selector) => (selector === '.html5-video-player' ? player : null),
};
globalThis.getComputedStyle = (el) => ({
  position: 'relative',
  getPropertyValue: (name) => el.style.props[name] || '',
});
let resizeCallback = null;
const observed = new Map();
globalThis.ResizeObserver = class {
  constructor(cb) { resizeCallback = cb; }
  observe(target, options) { observed.set(target, options); }
  disconnect() { observed.clear(); }
};

require('../src/content/overlay.js');
const { CaptionOverlay } = globalThis.YTSC;

const nativeHidden = () => root.children.some((c) => c.id === 'ytsc-hide-native');
const overlayShown = () => player.children.some((c) => c.id === 'ytsc-overlay');
const guideShown = () => player.children.some((c) => c.id === 'ytsc-guide');

test('destroy gives native captions back, and a later mount takes over again', () => {
  const overlay = new CaptionOverlay();
  overlay.mount();
  overlay.render({ text: 'hello', words: [{ text: 'hello', startMs: 0 }] }, 0);
  assert.ok(nativeHidden());
  assert.ok(overlayShown());
  assert.ok(guideShown());

  overlay.destroy();
  assert.ok(!nativeHidden(), 'native captions are visible again');
  assert.ok(!overlayShown());
  assert.ok(!guideShown());

  overlay.mount();
  overlay.render({ text: 'again', words: [{ text: 'again', startMs: 0 }] }, 0);
  assert.ok(nativeHidden());
  assert.ok(overlayShown());
  assert.ok(guideShown());
  assert.equal(overlay.el.textContent, 'again');
  overlay.destroy();
});

test('destroy before any mount is harmless', () => {
  const overlay = new CaptionOverlay();
  overlay.destroy();
  assert.equal(overlay.el, null);
});

test('a caption lift set before mount, or kept across a remount, still applies', () => {
  const overlay = new CaptionOverlay();
  overlay.setLift(3);
  overlay.mount();
  assert.equal(overlay.el.style.props['--ytsc-lift'], '3');

  overlay.destroy();
  overlay.mount();
  assert.equal(overlay.el.style.props['--ytsc-lift'], '3');

  overlay.setLift(0);
  assert.ok(!('--ytsc-lift' in overlay.el.style.props), 'default position leaves no override');
  overlay.destroy();
});

test('every style can reach the bottom inset at small and large player sizes', () => {
  const overlay = new CaptionOverlay();
  assert.equal(overlay.getMinLift(), 0, 'no movement before a player is mounted');
  overlay.mount();
  try {
    for (const [height, ratio, controls, expected] of [
      [720, 0.14, 0, -3], // Short, controls hidden
      [720, 0.14, 44, -3], // Showing controls must not add lower manual positions.
      [720, 0.08, 0, -2], // Frosted / Boring, controls hidden
      [720, 0.08, 44, -2], // Frosted / Boring, controls visible
      [203, 0.14, 0, -3],
      [203, 0.14, 44, -3],
      [203, 0.08, 0, -1],
      [203, 0.08, 44, -1],
      [200, 0.14, 0, -2], // Exact boundary despite floating-point ratio arithmetic.
    ]) {
      player.clientHeight = height;
      overlay.el.style.setProperty('--ytsc-bottom-ratio', String(ratio));
      overlay.el.style.setProperty('--ytsc-controls-offset', `${controls}px`);
      assert.equal(overlay.getMinLift(), expected, `${height}px, ratio ${ratio}, controls ${controls}px`);
    }
    player.clientHeight = 0;
    assert.equal(overlay.getMinLift(), 0, 'a hidden player does not produce an invalid range');
  } finally {
    delete player.clientHeight;
    overlay.destroy();
  }
});

test('emoji keep their full sequences and the surrounding word timing', () => {
  const overlay = new CaptionOverlay();
  const first = 'happy😊!';
  const sequences = ['☺️', '👩🏽‍💻', '👨‍👩‍👧‍👦', '🇻🇳', '1️⃣', '🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}'];
  const second = sequences.join('');
  const chunk = { words: [
    { text: first, startMs: 0 },
    { text: second, startMs: 1000 },
    { text: '123 plain text', startMs: 2000 },
  ] };
  overlay.render(chunk, 0);
  assert.equal(overlay.el.textContent, `${first} ${second} 123 plain text`);
  assert.equal(overlay.spans.length, 3, 'emoji do not become extra timed words');
  assert.deepEqual(overlay.spans[0].children.map((node) => node.textContent), ['happy', '😊', '!']);
  assert.deepEqual(overlay.spans[1].children.map((node) => node.textContent), sequences);
  assert.ok(overlay.spans[1].children.every((node) => node.className === 'ytsc-emoji'));
  assert.equal(overlay.spans[2].children.length, 0, 'ordinary text needs no extra spans');
  assert.ok(overlay.spans[0].classList.contains('ytsc-active'));
  overlay.render(chunk, 1000);
  assert.ok(!overlay.spans[0].classList.contains('ytsc-active'));
  assert.ok(overlay.spans[1].classList.contains('ytsc-active'));
  overlay.destroy();
});

test('strict cleaning removes >> speaker markers across all styles while preserving speaker turns', () => {
  const { Json3Parser } = require('../src/core/json3-parser.js');
  const { Disfluency } = require('../src/core/disfluency.js');
  const { CaptionChunker } = require('../src/core/chunker.js');
  const payload = { events: [
    { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: '>> [laughter]', isSpeakerChange: 1 }] },
    { tStartMs: 1000, dDurationMs: 1000, segs: [{ utf8: '>> something', isSpeakerChange: 1 }] },
  ] };
  const words = new Json3Parser().parseWords(payload, { asr: true });
  const cleaned = new Disfluency().clean(words, { strict: true });
  const prevClean = root.dataset.ytscClean;
  const prevStrict = root.dataset.ytscCleanStrict;
  const prevStyle = root.dataset.ytscStyle;
  try {
    root.dataset.ytscClean = 'true';
    root.dataset.ytscCleanStrict = 'true';
    for (const style of ['frosted', 'tiktok', 'boring']) {
      root.dataset.ytscStyle = style;
      const overlay = new CaptionOverlay();
      try {
        const chunks = new CaptionChunker({ style }).build(cleaned, { speakerMarkers: false });
        assert.equal(chunks.length, 1);
        assert.equal(chunks[0].text, 'something');
        assert.equal(chunks[0].words[0].speakerStart, true, 'speaker boundary metadata stays for chunking and Glass lens');
        assert.equal(chunks[0].speakerTurn, 0);
        overlay.render(chunks[0], chunks[0].startMs);
        assert.equal(overlay.el.textContent, 'something');
        assert.equal(overlay.textEl.children.length, 1, 'no .ytsc-speaker span rendered in strict mode');
        assert.equal(overlay.spans.length, 1);
        assert.equal(overlay.spans[0].textContent, 'something');
        assert.ok(overlay.spans[0].classList.contains('ytsc-active'));
      } finally {
        overlay.destroy();
      }
    }

    // cleanStrict does nothing when clean verbatim is off: >> stays visible.
    root.dataset.ytscClean = 'false';
    const overlayOff = new CaptionOverlay();
    try {
      const chunks = new CaptionChunker().build(cleaned);
      overlayOff.render(chunks[0], chunks[0].startMs);
      assert.equal(overlayOff.el.textContent, '>> something');
      assert.equal(overlayOff.textEl.children[0].className, 'ytsc-speaker');
    } finally {
      overlayOff.destroy();
    }
  } finally {
    if (prevClean === undefined) delete root.dataset.ytscClean; else root.dataset.ytscClean = prevClean;
    if (prevStrict === undefined) delete root.dataset.ytscCleanStrict; else root.dataset.ytscCleanStrict = prevStrict;
    if (prevStyle === undefined) delete root.dataset.ytscStyle; else root.dataset.ytscStyle = prevStyle;
  }
});

test('toggling strict clean verbatim updates an active caption and preserves Glass lens speaker turns', () => {
  const prevMO = globalThis.MutationObserver;
  const prevClean = root.dataset.ytscClean;
  const prevStrict = root.dataset.ytscCleanStrict;
  let styleObserverCb = null;
  const observed = [];
  globalThis.MutationObserver = class {
    constructor(cb) { styleObserverCb = cb; }
    observe(target, opts) { observed.push([target, opts]); }
    disconnect() {}
  };
  const calls = [];
  class FakeGlass {
    static supported() { return true; }
    attach() {}
    setSpeaker(turn, isSwitch) { calls.push(['speaker', turn, isSwitch]); }
    kick() { calls.push(['kick']); }
    destroy() {}
  }
  globalThis.YTSC.LiquidGlass = FakeGlass;
  const overlay = new CaptionOverlay();
  try {
    root.dataset.ytscClean = 'true';
    root.dataset.ytscCleanStrict = 'false';
    const chunk = {
      text: '>> hello world',
      speakerTurn: 1,
      words: [
        { text: 'hello', startMs: 1000, speakerStart: true },
        { text: 'world', startMs: 1500 },
      ],
    };
    overlay.render(chunk, 1500);
    assert.ok(observed.some(([t, o]) => t === root && o.attributeFilter?.includes('data-ytsc-clean') && o.attributeFilter?.includes('data-ytsc-clean-strict')));
    assert.equal(overlay.el.textContent, '>> hello world');
    assert.ok(overlay.spans[1].classList.contains('ytsc-active'));
    assert.deepEqual(calls.find(([c]) => c === 'speaker'), ['speaker', 1, true]);

    // Turning strict on repaints without >>, keeps active word highlight, and does not replay setSpeaker.
    calls.length = 0;
    root.dataset.ytscCleanStrict = 'true';
    styleObserverCb([{ target: root, attributeName: 'data-ytsc-clean-strict' }]);
    assert.equal(overlay.el.textContent, 'hello world');
    assert.ok(overlay.spans[1].classList.contains('ytsc-active'), 'active word highlight survives strict repaint');
    assert.ok(!calls.some(([c]) => c === 'speaker'), 'strict repaint does not re-trigger speaker glint');

    // A brand-new speaker chunk painted under strict mode omits >> yet still updates Glass lens speaker light.
    calls.length = 0;
    overlay.render({
      text: 'next speaker',
      speakerTurn: 2,
      words: [
        { text: 'next', startMs: 2000, speakerStart: true },
        { text: 'speaker', startMs: 2300 },
      ],
    }, 2000);
    assert.equal(overlay.el.textContent, 'next speaker');
    assert.deepEqual(calls.find(([c]) => c === 'speaker'), ['speaker', 2, true]);

    // Turning clean verbatim off restores >> immediately on the visible chunk.
    root.dataset.ytscClean = 'false';
    styleObserverCb([{ target: root, attributeName: 'data-ytsc-clean' }]);
    assert.equal(overlay.el.textContent, '>> next speaker');
  } finally {
    overlay.destroy();
    delete globalThis.YTSC.LiquidGlass;
    globalThis.MutationObserver = prevMO;
    if (prevClean === undefined) delete root.dataset.ytscClean; else root.dataset.ytscClean = prevClean;
    if (prevStrict === undefined) delete root.dataset.ytscCleanStrict; else root.dataset.ytscCleanStrict = prevStrict;
  }
});

test('brief music notes and their speaker markers remain visible in normal cleaning', () => {
  const { Disfluency } = require('../src/core/disfluency.js');
  const { CaptionChunker } = require('../src/core/chunker.js');
  const words = [
    { text: '[Music]', startMs: 1000, endMs: 1083, speakerStart: true },
    { text: 'something', startMs: 1083, endMs: 1400, speakerStart: true },
  ];
  const chunks = new CaptionChunker().build(new Disfluency().clean(words));
  assert.deepEqual(chunks.map(c => c.text), ['>> ♪', '>> something']);
  const overlay = new CaptionOverlay();
  try {
    overlay.render(chunks[0], 1000);
    assert.equal(overlay.el.textContent, '>> ♪');
    overlay.render(chunks[1], 1083);
    assert.equal(overlay.el.textContent, '>> something');
  } finally {
    overlay.destroy();
  }
});

test('a music tag on a second authored line becomes a note without an empty first line', () => {
  const { Json3Parser } = require('../src/core/json3-parser.js');
  const { Disfluency } = require('../src/core/disfluency.js');
  const { CaptionChunker } = require('../src/core/chunker.js');
  const words = new Json3Parser().parseWords({ events: [
    { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'Hello\n[Music]' }] },
    { tStartMs: 3000, dDurationMs: 1000, segs: [{ utf8: 'Bye' }] },
  ] });
  assert.equal(words.find(w => w.text === '[Music]').lineBreak, true);
  const note = new CaptionChunker().build(new Disfluency().clean(words)).find(c => c.text === '♪');
  assert.equal(note.words[0].lineBreak, undefined);
  const overlay = new CaptionOverlay();
  try {
    overlay.render(note, note.startMs);
    assert.equal(overlay.el.children.length, 1);
    assert.equal(overlay.el.children[0].className, 'ytsc-text');
    assert.equal(overlay.el.children[0].children[0].tagName, 'span');
    assert.equal(overlay.el.textContent, '♪');
  } finally {
    overlay.destroy();
  }
  assert.equal(words.find(w => w.text === '[Music]').lineBreak, true, 'source words stay unchanged');
});

test('overlay ignores a leading lineBreak but preserves interior line breaks', () => {
  const overlay = new CaptionOverlay();
  try {
    overlay.render({ words: [
      { text: 'First', startMs: 0, lineBreak: true },
      { text: 'Second', startMs: 1000, lineBreak: true },
    ] }, 0);
    assert.equal(overlay.el.children.length, 1);
    assert.equal(overlay.el.children[0].className, 'ytsc-text');
    assert.deepEqual(overlay.el.children[0].children.map(c => c.tagName), ['span', 'br', 'span']);
  } finally {
    overlay.destroy();
  }
});

test('resting-position guide tracks caption size, radius, lift and top clamping', () => {
  const overlay = new CaptionOverlay();
  player.clientHeight = 500;
  try {
    overlay.setLift(2);
    overlay.mount();
    assert.ok(guideShown(), 'guide is mounted inside the player');
    assert.equal(overlay.guide.attributes['aria-hidden'], 'true');
    assert.equal(overlay.guide.style.props['--ytsc-lift'], '2', 'pre-mount lift applies to guide');
    assert.equal(overlay.guide.style.props['--ytsc-player-h'], '500px');
    assert.ok(observed.has(player) && observed.has(overlay.el), 'watches both player and caption size');
    assert.deepEqual(observed.get(overlay.el), { box: 'border-box' }, 'watches border box so padding changes resize the guide');
    assert.equal(overlay.guide.attributes['data-ytsc-guide'], 'off', 'off before any caption renders');

    overlay.el.offsetWidth = 220;
    overlay.el.offsetHeight = 44;
    overlay.el.style.setProperty('--ytsc-bottom-ratio', '0.08');
    overlay.el.style.setProperty('border-radius', '12px');
    overlay.render({ text: 'hello world', words: [{ text: 'hello', startMs: 0 }, { text: 'world', startMs: 500 }] }, 0);
    assert.equal(overlay.guide.attributes['data-ytsc-guide'], 'ready');
    assert.equal(overlay.guide.style.props.width, '220px');
    assert.equal(overlay.guide.style.props.height, '44px');
    assert.equal(overlay.guide.style.props['border-radius'], '12px');
    assert.equal(overlay.guideSvg.attributes.viewBox, '0 0 220 44');
    assert.equal(overlay.guideRect.attributes.rx, '10.5');
    assert.equal(Number(overlay.guideRect.attributes.pathLength) % 8, 0, 'marching dot spacing closes seamlessly');

    // Bottom clamp: controls still push captions up by 44px, so the guide stays ready and plays a one-shot hop.
    overlay.setLift(-2, { delta: -1, clamped: false });
    assert.equal(overlay.guide.style.props['--ytsc-lift'], '-2');
    assert.equal(overlay.guide.attributes['data-ytsc-guide'], 'ready');
    assert.equal(overlay.guideInner.animations.length, 1);
    assert.equal(overlay.guideInner.animations[0].options.duration, 300);
    assert.equal(overlay.guideSvg.animations.length, 1);

    // Hitting the lowest edge cancels the prior nudge and plays a shorter bonk.
    const firstHop = overlay.guideInner.animations[0];
    overlay.setLift(-2, { delta: -1, clamped: true });
    assert.equal(firstHop.cancelled, true);
    assert.equal(overlay.guideInner.animations.length, 2);
    assert.equal(overlay.guideInner.animations[1].options.duration, 260);
    assert.match(overlay.guideInner.animations[1].keyframes[1].transform, /translateY\(4px\)/);

    // Keyboard nudges while controls are hidden or in Boring style do not start animations.
    player.classList.add('ytp-autohide');
    overlay.setLift(-1, { delta: 1, clamped: false });
    assert.equal(overlay.guideInner.animations.length, 2, 'no nudge while controls are hidden');
    player.classList.remove('ytp-autohide');

    root.dataset.ytscStyle = 'boring';
    overlay.setLift(0, { delta: 1, clamped: false });
    assert.equal(overlay.guideInner.animations.length, 2, 'no nudge in Boring style');
    delete root.dataset.ytscStyle;

    // Pinned to the top edge in Short style (2-line tall caption): state becomes pinned and active nudges cancel.
    overlay.el.offsetHeight = 80;
    overlay.el.style.setProperty('--ytsc-bottom-ratio', '0.14');
    overlay.el.style.setProperty('border-radius', '0px');
    overlay.setLift(14, { delta: 1, clamped: true });
    assert.equal(overlay.guide.attributes['data-ytsc-guide'], 'pinned', 'pinned when controls do not lift the caption');
    assert.equal(overlay.guideInner.animations.at(-1).cancelled, true, 'leaving ready cancels any active nudge');
    assert.ok(!('border-radius' in overlay.guide.style.props), 'zero radius falls back to CSS default');
    assert.equal(overlay.guideRect.attributes.rx, '6.5', 'uses fallback radius inside SVG frame');

    // Lowering one step leaves room for controls to lift the caption again.
    overlay.setLift(13, { delta: -1, clamped: false });
    assert.equal(overlay.guide.attributes['data-ytsc-guide'], 'ready');
    assert.equal(overlay.guideInner.animations.length, 3);

    // ResizeObserver updates both player height and guide dimensions (e.g. font size or window change).
    player.clientHeight = 720;
    overlay.el.offsetWidth = 310;
    overlay.el.offsetHeight = 60;
    resizeCallback([{ target: player }, { target: overlay.el }]);
    assert.equal(overlay.el.style.props['--ytsc-player-h'], '720px');
    assert.equal(overlay.guide.style.props['--ytsc-player-h'], '720px');
    assert.equal(overlay.guide.style.props.width, '310px');
    assert.equal(overlay.guide.style.props.height, '60px');
    assert.equal(overlay.guideSvg.attributes.viewBox, '0 0 310 60');

    // Default lift clears the inline override on both elements.
    overlay.setLift(0);
    assert.ok(!('--ytsc-lift' in overlay.guide.style.props));

    // Clearing or destroying hides and removes the guide and cancels any running nudge.
    const latestNudge = overlay.guideInner.animations.at(-1);
    overlay.render(null);
    assert.equal(overlay.guide.attributes['data-ytsc-guide'], 'off');
    assert.equal(latestNudge.cancelled, true);

    overlay.destroy();
    assert.ok(!guideShown(), 'destroy removes the guide from the player');
    assert.equal(overlay.guide, null);
  } finally {
    delete root.dataset.ytscStyle;
    player.classList.remove('ytp-autohide');
    delete player.clientHeight;
    overlay.destroy();
  }
});

test('styles.css shows a dotted resting-position guide only while YouTube controls are visible', () => {
  const css = fs.readFileSync(path.join(__dirname, '../src/content/styles.css'), 'utf8');
  const base = css.match(/#ytsc-guide \{([^}]*)\}/);
  assert.ok(base, '#ytsc-guide base rule');
  assert.match(base[1], /pointer-events:\s*none/);
  assert.doesNotMatch(base[1], /--ytsc-controls-offset/, 'sits at the controls-hidden resting position');
  assert.match(css, /\.ytsc-guide-border \{[^}]*stroke-dasharray:/);
  assert.match(css, /\.ytsc-guide-border \{[^}]*stroke-linecap:\s*round/);
  assert.match(css, /\.html5-video-player:not\(\.ytp-autohide\) #ytsc-guide\[data-ytsc-guide="ready"\] \{[^}]*opacity:\s*1/);
  assert.match(css, /\.html5-video-player\.playing-mode:not\(\.ytp-autohide\) #ytsc-guide\[data-ytsc-guide="ready"\] \.ytsc-guide-inner::before \{[^}]*ytsc-guide-drift/);
  assert.match(css, /\.html5-video-player\.playing-mode:not\(\.ytp-autohide\) #ytsc-guide\[data-ytsc-guide="ready"\] \.ytsc-guide-border \{[^}]*ytsc-guide-march/);
  assert.match(css, /html\[data-ytsc-style="tiktok"\] #ytsc-guide \{[^}]*--ytsc-bottom-ratio:\s*0\.14/);
  assert.match(css, /html\[data-ytsc-style="boring"\] #ytsc-guide \{[^}]*transition:\s*none/);
  assert.match(css, /html\[data-ytsc-style="boring"\] #ytsc-guide \.ytsc-guide-inner::before/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
});

test('styles.css uses a fade and white-halo glow entrance for Short captions', () => {
  const css = fs.readFileSync(path.join(__dirname, '../src/content/styles.css'), 'utf8');
  assert.match(css, /#ytsc-overlay \.ytsc-text \{[^}]*display:\s*block/);
  assert.match(css, /html\[data-ytsc-style="tiktok"\] #ytsc-overlay\.ytsc-fresh \{[^}]*animation:\s*ytsc-short-fade\b/);
  assert.match(css, /html\[data-ytsc-style="tiktok"\] #ytsc-overlay\.ytsc-fresh \.ytsc-text \{[^}]*animation:\s*ytsc-short-glow\b/);
  assert.match(css, /@keyframes ytsc-short-fade \{[\s\S]*?opacity:\s*0[\s\S]*?opacity:\s*1/);
  const glow = css.match(/@keyframes ytsc-short-glow \{([\s\S]*?)\n\}/);
  assert.ok(glow, 'ytsc-short-glow keyframes');
  assert.match(glow[1], /0%, 36% \{[\s\S]*?contrast\([\s\S]*?brightness\([\s\S]*?drop-shadow\(/);
  assert.match(glow[1], /100% \{[\s\S]*?contrast\(1\)[\s\S]*?brightness\(1\)[\s\S]*?drop-shadow\(0 0 0 rgba\(255, 255, 255, 0\)\)/);
  assert.doesNotMatch(css, /@keyframes ytsc-pop/, 'old scale pop keyframes removed');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*html\[data-ytsc-style="tiktok"\] #ytsc-overlay\.ytsc-fresh,\s*html\[data-ytsc-style="tiktok"\] #ytsc-overlay\.ytsc-fresh \.ytsc-text \{[^}]*animation:\s*none/);
  assert.match(css, /@media \(forced-colors: active\)[\s\S]*html\[data-ytsc-style="tiktok"\] #ytsc-overlay\.ytsc-fresh \.ytsc-text \{[^}]*animation:\s*none/);
});

test('Short entrance animation plays only on first show or when switching into Short, and survives mid-flight chunk swaps', () => {
  const overlay = new CaptionOverlay();
  const c1 = { text: 'first', words: [{ text: 'first', startMs: 0 }] };
  const c2 = { text: 'second', words: [{ text: 'second', startMs: 1000 }] };
  const c3 = { text: 'third', words: [{ text: 'third', startMs: 2000 }] };
  const finishGlow = () => overlay.textEl.dispatchEvent({
    type: 'animationend', target: overlay.textEl, animationName: 'ytsc-short-glow',
  });
  try {
    // First showing while Short is already selected plays the entrance once.
    root.dataset.ytscStyle = 'tiktok';
    overlay.render(c1, 0);
    const firstTextEl = overlay.textEl;
    assert.equal(overlay.el.classList.contains('ytsc-fresh'), true, 'first caption in Short plays intro');

    // A new sentence arriving mid-animation reuses .ytsc-text and keeps ytsc-fresh
    // so the glow continues uninterrupted instead of disappearing or restarting.
    overlay.render(c2, 1000);
    assert.equal(overlay.textEl, firstTextEl, 'reuses the same .ytsc-text node across chunks');
    assert.equal(overlay.el.classList.contains('ytsc-fresh'), true, 'in-flight intro continues across next sentence');

    // Unrelated bubbling animations (e.g. festive snow puff) do not cancel the intro.
    overlay.textEl.dispatchEvent({ type: 'animationend', target: overlay.spans[0], animationName: 'ytsc-snow-puff' });
    assert.equal(overlay.el.classList.contains('ytsc-fresh'), true);

    // Once the glow finishes, ytsc-fresh clears and later chunks or pauses do not replay it.
    finishGlow();
    assert.equal(overlay.el.classList.contains('ytsc-fresh'), false, 'animationend clears ytsc-fresh');
    overlay.render(c3, 2000);
    assert.equal(overlay.el.classList.contains('ytsc-fresh'), false, 'chunk after finished intro stays steady');
    overlay.render(null);
    overlay.render(c1, 0);
    assert.equal(overlay.el.classList.contains('ytsc-fresh'), false, 'caption after a pause does not replay intro');

    // Leaving Short clears any intro; switching back while visible triggers it immediately.
    root.dataset.ytscStyle = 'frosted';
    overlay.clearIntro();
    assert.equal(overlay.el.classList.contains('ytsc-fresh'), false);

    root.dataset.ytscStyle = 'tiktok';
    overlay.armIntro();
    overlay.flushIntro();
    assert.equal(overlay.el.classList.contains('ytsc-fresh'), true, 'switching to Short while visible triggers intro');
    finishGlow();
    overlay.render(c2, 1000);
    assert.equal(overlay.el.classList.contains('ytsc-fresh'), false, 'next chunk after finished switch intro stays steady');

    // Switching to Short while hidden arms the intro for the next caption that appears.
    overlay.render(null);
    overlay.armIntro();
    overlay.flushIntro();
    assert.equal(overlay.el.classList.contains('ytsc-fresh'), false, 'hidden overlay stays unarmed until text paints');
    overlay.render(c2, 1000);
    assert.equal(overlay.el.classList.contains('ytsc-fresh'), true, 'first caption after switching while hidden plays intro');

    // Destroying and remounting (e.g. extension toggled off/on) re-arms first show.
    overlay.destroy();
    overlay.render(c3, 2000);
    assert.equal(overlay.el.classList.contains('ytsc-fresh'), true, 'first caption after destroy plays intro again');
  } finally {
    delete root.dataset.ytscStyle;
    overlay.destroy();
  }
});

test('showToast owns a single #ytsc-toast element, resets its timer, and cleans up on destroy', async () => {
  const overlay = new CaptionOverlay();
  overlay.mount();
  overlay.showToast('First', 20);
  assert.equal(overlay.toast.id, 'ytsc-toast');
  assert.equal(overlay.toast.textContent, 'First');
  assert.equal(overlay.toast.classList.contains('ytsc-toast-visible'), true);

  overlay.showToast('Second', 25);
  assert.equal(player.children.filter((c) => c.id === 'ytsc-toast').length, 1);
  assert.equal(overlay.toast.textContent, 'Second');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(overlay.toast.classList.contains('ytsc-toast-visible'), false);

  overlay.showToast('Before destroy', 5000);
  overlay.destroy();
  assert.equal(overlay.toast, null);
  assert.equal(player.children.some((c) => c.id === 'ytsc-toast'), false);
});

test('mount re-homes an existing toast into a rebuilt player so the detached player is not retained', () => {
  const overlay = new CaptionOverlay();
  const origQuery = document.querySelector;
  let activePlayer = player;
  document.querySelector = (selector) => (selector === '.html5-video-player' ? activePlayer : null);
  try {
    overlay.mount();
    overlay.showToast('Style: Short', 20);
    assert.equal(overlay.toast.parentNode, player);

    // YouTube replaces the player element; the old player is detached.
    const nextPlayer = root.appendChild(new FakeElement('div'));
    player.remove();
    activePlayer = nextPlayer;

    overlay.mount();
    assert.equal(overlay.el.parentNode, nextPlayer);
    assert.equal(overlay.guide.parentNode, nextPlayer);
    assert.equal(overlay.toast.parentNode, nextPlayer, 'toast moves to the new player instead of retaining the old one');
    assert.equal(player.children.includes(overlay.toast), false);
  } finally {
    overlay.destroy();
    if (!player.isConnected) root.appendChild(player);
    document.querySelector = origQuery;
  }
});

test('liquid glass, when the build has it, sits under the overlay and follows it', () => {
  const calls = [];
  class FakeGlass {
    static supported() { return true; }
    attach(p, el) { calls.push(['attach', p === player, el.id]); }
    setSpeaker(turn, isSwitch) { calls.push(['speaker', turn, isSwitch]); }
    resetSpeaker() { calls.push(['resetSpeaker']); }
    kick() { calls.push(['kick']); }
    destroy() { calls.push(['destroy']); }
  }
  globalThis.YTSC.LiquidGlass = FakeGlass;
  try {
    const overlay = new CaptionOverlay();
    overlay.mount();
    assert.deepEqual(calls.shift(), ['attach', true, 'ytsc-overlay']);
    overlay.render({ text: 'hi', words: [{ text: 'hi', startMs: 0 }] }, 0);
    assert.ok(calls.some(([c]) => c === 'kick'), 'a new caption redraws the glass');
    assert.deepEqual(calls.find(([c]) => c === 'speaker'), ['speaker', null, false]);
    calls.length = 0;
    overlay.render({
      text: '>> hello',
      speakerTurn: 1,
      words: [{ text: 'hello', startMs: 1000, speakerStart: true }],
    }, 1000);
    assert.equal(overlay.textEl.children[0].className, 'ytsc-speaker', '>> is wrapped so Glass lens CSS can hide it');
    assert.equal(overlay.textEl.children[0].textContent, '>> ');
    assert.deepEqual(calls.find(([c]) => c === 'speaker'), ['speaker', 1, true]);
    calls.length = 0;
    overlay.setLift(2);
    assert.ok(calls.some(([c]) => c === 'kick'), 'so does moving it');
    calls.length = 0;
    overlay.render(null);
    assert.ok(calls.some(([c]) => c === 'kick'), 'and taking it down (the glass shrinks away)');
    assert.ok(!calls.some(([c]) => c === 'resetSpeaker'), 'ordinary caption gaps keep speaker history');
    calls.length = 0;
    overlay.resetSpeaker();
    assert.deepEqual(calls, [['resetSpeaker']], 'resetSpeaker forwards to the glass on video/track changes');
    overlay.destroy();
    assert.deepEqual(calls.at(-1), ['destroy']);
    assert.equal(overlay.glass, null);
  } finally {
    delete globalThis.YTSC.LiquidGlass;
  }
});

test('without liquid glass (Chrome, Firefox) the overlay keeps its CSS panel', () => {
  const overlay = new CaptionOverlay();
  overlay.mount();
  overlay.render({ text: 'hi', words: [{ text: 'hi', startMs: 0 }] }, 0);
  assert.equal(overlay.glass, null);
  assert.equal(root.dataset.ytscGlass, 'off: unavailable', 'marks glass off so CSS Clear fallback applies');
  overlay.destroy();
  delete root.dataset.ytscGlass;
});

test('multi-line balanced captions shrink the overlay box to the widest rendered line', () => {
  const prevCreateRange = document.createRange;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevMO = globalThis.MutationObserver;
  const prevFonts = document.fonts;

  let styleObserverCb = null;
  let styleObserverDisconnected = false;
  const observedTargets = [];
  const fontListeners = new Set();
  globalThis.MutationObserver = class {
    constructor(cb) { styleObserverCb = cb; }
    observe(target, opts) { observedTargets.push([target, opts]); }
    disconnect() { styleObserverDisconnected = true; }
  };
  document.fonts = {
    addEventListener(type, fn) { if (type === 'loadingdone') fontListeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'loadingdone') fontListeners.delete(fn); },
  };

  let boxSizing = 'content-box';
  let padX = 37.4; // e.g. 0.85em * 2 at 22px font
  let naturalContentW = 614;
  let naturalH = 75.7;
  let minSafeContentW = 460;
  let rectsByNode = new Map();

  globalThis.getComputedStyle = (el) => ({
    position: 'relative',
    boxSizing,
    getPropertyValue: (name) => el.style.props[name] || '',
  });
  document.createRange = () => {
    let target = null;
    return {
      selectNodeContents(node) { target = node; },
      getClientRects() { return rectsByNode.get(target) || []; },
    };
  };

  const overlay = new CaptionOverlay();
  const attachLayout = () => {
    overlay.el.getBoundingClientRect = () => {
      const inline = parseFloat(overlay.el.style.props.width);
      const contentW = Number.isFinite(inline)
        ? (boxSizing === 'border-box' ? inline - padX : inline)
        : naturalContentW;
      const wrappedExtraLine = contentW < minSafeContentW;
      return {
        width: contentW + padX,
        height: wrappedExtraLine ? naturalH + 28 : naturalH,
      };
    };
    overlay.textEl.getBoundingClientRect = () => {
      const inline = parseFloat(overlay.el.style.props.width);
      const contentW = Number.isFinite(inline)
        ? (boxSizing === 'border-box' ? inline - padX : inline)
        : naturalContentW;
      return { width: contentW, height: naturalH - 18 };
    };
  };

  try {
    overlay.mount();
    attachLayout();

    // 2-line balanced Japanese caption inside a 614px max-width box: widest line is 459.38px.
    const jaChunk = {
      text: 'いつかやろうと思って後回しにしているものたちの、ちょっとした休憩場所になっています',
      words: [{ text: 'いつかやろうと思って後回しにしているものたちの、ちょっとした休憩場所になっています', startMs: 0 }],
    };
    overlay.render(jaChunk, 0);
    // Re-attach rects after spans exist and trigger refit via styleObserver (and verify _paint path too).
    rectsByNode = new Map([[overlay.spans[0], [
      { top: 100, bottom: 126, left: 100, right: 559.38, width: 459.38, height: 26 },
      { top: 129, bottom: 155, left: 110, right: 548.47, width: 438.47, height: 26 },
    ]]]);
    styleObserverCb();
    assert.equal(overlay.el.style.props.width, '461px', 'content-box width shrinks to ceil(459.38) + 1');

    // border-box includes horizontal padding in inline width.
    boxSizing = 'border-box';
    styleObserverCb();
    assert.equal(overlay.el.style.props.width, `${461 + padX}px`, 'border-box accounts for horizontal padding');
    boxSizing = 'content-box';

    // Re-wrapping guard: if +1px adds a line, tries +4px slack; if still too tall, reverts to natural width.
    minSafeContentW = 463;
    styleObserverCb();
    assert.equal(overlay.el.style.props.width, '464px', 'falls back to +4px slack when +1px wraps');
    minSafeContentW = 500;
    styleObserverCb();
    assert.equal('width' in overlay.el.style.props, false, 'reverts cleanly if shrinking would add a line');
    minSafeContentW = 460;

    // Multi-word line grouping: words on the same visual line combine left..right, and hidden speaker markers are ignored.
    const multiWord = {
      text: '>> Sometimes two balanced lines',
      words: [
        { text: 'Sometimes', startMs: 0, speakerStart: true },
        { text: 'two', startMs: 200 },
        { text: 'balanced', startMs: 400 },
        { text: 'lines', startMs: 600 },
      ],
    };
    overlay.render(multiWord, 0);
    rectsByNode = new Map([
      // Speaker marker hidden (e.g. Glass lens): empty client rects.
      [overlay.textEl.children[0], []],
      [overlay.spans[0], [{ top: 100, bottom: 126, left: 200, right: 320, width: 120, height: 26 }]],
      [overlay.spans[1], [{ top: 100, bottom: 126, left: 328, right: 372, width: 44, height: 26 }]],
      [overlay.spans[2], [{ top: 129, bottom: 155, left: 210, right: 315, width: 105, height: 26 }]],
      [overlay.spans[3], [{ top: 129, bottom: 155, left: 323, right: 380, width: 57, height: 26 }]],
    ]);
    minSafeContentW = 170;
    // Font loading triggers refit too.
    assert.equal(fontListeners.size, 1);
    for (const fn of fontListeners) fn();
    assert.equal(overlay.el.style.props.width, '173px', 'measures span union across words on line 1 (372 - 200 = 172)');

    // Player resize re-fits the width to new layout bounds.
    rectsByNode.set(overlay.spans[1], [{ top: 100, bottom: 126, left: 328, right: 410, width: 82, height: 26 }]);
    player.clientHeight = 720;
    resizeCallback([{ target: player }]);
    assert.equal(overlay.el.style.props.width, '211px', 'player resize recalculates fitted width');

    // Single-line caption leaves inline width cleared.
    rectsByNode = new Map([
      [overlay.spans[0], [{ top: 100, bottom: 126, left: 200, right: 320, width: 120, height: 26 }]],
      [overlay.spans[1], [{ top: 100, bottom: 126, left: 328, right: 372, width: 44, height: 26 }]],
      [overlay.spans[2], [{ top: 100, bottom: 126, left: 380, right: 485, width: 105, height: 26 }]],
      [overlay.spans[3], [{ top: 100, bottom: 126, left: 493, right: 550, width: 57, height: 26 }]],
    ]);
    styleObserverCb();
    assert.equal('width' in overlay.el.style.props, false, 'single-line caption keeps CSS max-content width');

    // Clearing removes any inline width; destroy disconnects observers and font listener.
    rectsByNode.set(overlay.spans[2], [{ top: 129, bottom: 155, left: 210, right: 315, width: 105, height: 26 }]);
    rectsByNode.set(overlay.spans[3], [{ top: 129, bottom: 155, left: 323, right: 380, width: 57, height: 26 }]);
    styleObserverCb([{ target: root, attributeName: 'data-ytsc-size' }]);
    assert.ok('width' in overlay.el.style.props);

    // Status-only data-ytsc-glass mutations refit without kicking glass; toggling ytsc-liquid refits for the >> marker.
    let glassKicks = 0;
    overlay.glass = { kick: () => { glassKicks += 1; }, destroy() {} };
    assert.ok(observedTargets.some(([t, o]) => t === overlay.el && o.attributeFilter?.includes('class')), 'observes overlay class for ytsc-liquid');
    overlay.el.classList.add('ytsc-liquid');
    styleObserverCb([{ target: overlay.el, attributeName: 'class' }]);
    assert.equal(overlay.el.style.props.width, '173px');
    assert.equal(glassKicks, 0, 'ytsc-liquid toggle does not re-kick glass');

    // Leaving Glass lens: data-ytsc-frosted-window fires before ytsc-liquid is removed, then ytsc-liquid comes off and >> reappears.
    styleObserverCb([{ target: root, attributeName: 'data-ytsc-frosted-window' }]);
    assert.equal(glassKicks, 1, 'non-glass html attribute change kicks glass');
    rectsByNode.set(overlay.textEl.children[0], [{ top: 100, bottom: 126, left: 164, right: 200, width: 36, height: 26 }]);
    overlay.el.classList.remove('ytsc-liquid');
    styleObserverCb([{ target: overlay.el, attributeName: 'class' }]);
    assert.equal(overlay.el.style.props.width, '209px', 'refits once ytsc-liquid is removed and >> speaker marker reappears (372 - 164 = 208)');
    assert.equal(glassKicks, 1, 'removing ytsc-liquid does not re-kick glass');

    // data-ytsc-glass mutation alone never kicks glass (prevents rAF loop under forced-colors / reduced-transparency).
    styleObserverCb([{ target: root, attributeName: 'data-ytsc-glass' }]);
    assert.equal(glassKicks, 1, 'data-ytsc-glass mutation skips glass.kick()');

    // Unrelated class changes on overlay.el (e.g. ytsc-fresh) do not refit or kick glass.
    rectsByNode.set(overlay.spans[1], [{ top: 100, bottom: 126, left: 328, right: 450, width: 122, height: 26 }]);
    overlay.el.classList.add('ytsc-fresh');
    styleObserverCb([{ target: overlay.el, attributeName: 'class' }]);
    assert.equal(overlay.el.style.props.width, '209px', 'non-liquid class toggle is ignored');
    assert.equal(glassKicks, 1);

    overlay.render(null);
    assert.equal('width' in overlay.el.style.props, false, 'clear removes fitted width');

    overlay.destroy();
    assert.equal(styleObserverDisconnected, true, 'destroy disconnects style MutationObserver');
    assert.equal(fontListeners.size, 0, 'destroy removes font loading listener');
  } finally {
    delete player.clientHeight;
    overlay.destroy();
    if (prevCreateRange === undefined) delete document.createRange;
    else document.createRange = prevCreateRange;
    globalThis.getComputedStyle = prevGetComputedStyle;
    if (prevMO === undefined) delete globalThis.MutationObserver;
    else globalThis.MutationObserver = prevMO;
    if (prevFonts === undefined) delete document.fonts;
    else document.fonts = prevFonts;
  }
});

/** A mounted overlay with a 360×68 glass pill resting 40px above the bottom of an 880×500 player. */
function withTray(run, { scrubBarTop = 62 } = {}) {
  const overlay = new CaptionOverlay();
  player.clientHeight = 500;
  player.clientWidth = 880;
  player.getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500 });
  player.querySelector = (selector) => (selector === '.ytp-progress-bar-container' && scrubBarTop
    ? { getBoundingClientRect: () => ({ top: 500 - scrubBarTop, height: 6 }) }
    : null);
  try {
    overlay.mount();
    overlay.el.offsetWidth = 360;
    overlay.el.offsetHeight = 68;
    overlay.el.style.setProperty('--ytsc-bottom-ratio', '0.08');
    overlay.el.style.setProperty('border-radius', '999px');
    overlay.trayText.offsetWidth = 200;
    overlay.traySlot.offsetHeight = 29; // one line of text with its padding
    run(overlay, {
      px: (node, name) => parseFloat(node.style.props[name]),
      // Heights above the player's bottom, following the translate rules in styles.css.
      captionBottom: () => 40 + Math.max(
        player.classList.contains('ytp-autohide') ? 0 : 44,
        parseFloat(overlay.el.style.props['--ytsc-tray-lift']) || 0
      ),
      trayBottom: () => 40 + parseFloat(overlay.guide.style.props['--ytsc-tray-rise']),
    });
  } finally {
    player.classList.remove('ytp-autohide');
    for (const key of ['clientHeight', 'clientWidth', 'getBoundingClientRect', 'querySelector']) delete player[key];
    overlay.destroy();
  }
}

const trayChunk = { text: 'But you can also play this', words: [{ text: 'But', startMs: 0 }, { text: 'also', startMs: 400 }] };
const vi = (peeking = false) => ({ text: 'Nhưng bạn cũng có thể chơi trò này', lang: 'vi', peeking });

test('peeking tray hugs the translation under the caption, clear of the scrub bar', () => {
  withTray((overlay, { px, captionBottom, trayBottom }) => {
    player.classList.remove('ytp-autohide');
    overlay.render(trayChunk, 0, vi());
    assert.equal(overlay.guide.classList.contains('ytsc-has-tray'), true);
    assert.equal(overlay.trayText.textContent, 'Nhưng bạn cũng có thể chơi trò này');
    assert.equal(overlay.trayText.attributes.lang, 'vi');
    assert.equal(overlay.guide.attributes['data-ytsc-guide'], 'ready');
    assert.equal(overlay.guide.style.props.width, '360px', 'keeps the caption silhouette when the text fits inside it');
    assert.equal(trayBottom(), 40, 'ends where the caption lands once the controls hide');
    assert.equal(captionBottom() - 29, 70, '8px of air between the text and the scrub bar');
    assert.equal(px(overlay.guide, '--ytsc-tray-lip'), captionBottom() - trayBottom(), 'reaches up to the caption');
    assert.equal(overlay.guide.style.props.height, '95px', 'and on to behind the middle of the pill');
    assert.equal(overlay.guideSvg.attributes.viewBox, '0 0 360 95');

    // Two lines: the caption makes the room, the end stays.
    overlay.traySlot.offsetHeight = 45;
    overlay.render(trayChunk, 200, { text: 'Một câu dịch dài hơn một chút để xuống hai dòng nhỏ gọn', lang: 'vi', peeking: false });
    assert.equal(trayBottom(), 40);
    assert.equal(captionBottom(), 115);

    // Resuming playback drops the caption at once and leaves the tray's text for the fade-out.
    player.classList.add('ytp-autohide');
    overlay.render(trayChunk, 400, null);
    assert.ok(!('--ytsc-tray-lift' in overlay.el.style.props));
    assert.equal(overlay.guide.classList.contains('ytsc-has-tray'), true, 'keeps text during autohide fade-out');
    assert.equal(overlay.guide.style.props['--ytsc-tray-lip'], '0px', 'the text goes down with the caption');

    // Shift+L held with the controls hidden: no scrub bar, so only the lip's height is needed.
    overlay.traySlot.offsetHeight = 29;
    overlay.render(trayChunk, 400, vi(true));
    assert.equal(overlay.guide.classList.contains('ytsc-peeking'), true);
    assert.equal(overlay.el.classList.contains('ytsc-peeking'), true);
    assert.equal(px(overlay.el, '--ytsc-tray-lift'), 29);
    assert.equal(trayBottom(), 40, 'opens at the resting position');
    const { height } = overlay.guide.style.props;

    // Moving the mouse while peeking brings the scrub bar in under the same text.
    player.classList.remove('ytp-autohide');
    overlay.render(trayChunk, 400, vi(true));
    assert.equal(captionBottom() - 29, 70);
    assert.equal(trayBottom(), 40);
    assert.equal(overlay.guide.style.props.height, height, 'only the caption and its text slide');

    overlay.render(null);
    assert.equal(overlay.guide.classList.contains('ytsc-has-tray'), false);
    assert.equal(overlay.guide.classList.contains('ytsc-peeking'), false);
    assert.equal(overlay.trayText.textContent, '');
    assert.ok(!('--ytsc-tray-lift' in overlay.el.style.props));
    assert.ok(!('--ytsc-tray-rise' in overlay.guide.style.props));
  });
});

test('peeking tray leaves the caption at its usual height when the scrub bar is out of the way', () => {
  withTray((overlay, { captionBottom, trayBottom }) => {
    overlay.render(trayChunk, 0, vi());
    assert.equal(captionBottom(), 84, 'no lift beyond the 44px controls offset');
    assert.equal(trayBottom(), 40, 'the tray comes up to the caption instead');
  }, { scrubBarTop: 0 });
});

test('peeking tray steps out around text wider than a short caption', () => {
  withTray((overlay, { px, trayBottom }) => {
    overlay.el.offsetWidth = 90;
    overlay.render({ text: 'Right.', words: [{ text: 'Right.', startMs: 0 }] }, 0, vi());
    const width = px(overlay.guide, 'width');
    assert.ok(width > 200 && width < 300, `fits its 200px text rather than a fixed width (${width}px)`);
    assert.equal(trayBottom(), 40, 'still ends where the caption lands');
    assert.equal(overlay.guide.style.props.height, '95px', 'in one piece');

    // A few pixels wider than the caption would look like a mistake: make it a clear step.
    overlay.el.offsetWidth = width - 4;
    overlay.render(trayChunk, 0, vi());
    assert.equal(px(overlay.guide, 'width'), width - 4 + 28);
  });
});

test('peeking tray text stays smaller than the caption at every caption size', () => {
  withTray((overlay, { px }) => {
    for (const [caption, cap] of [[45, 36], [21.6, 17.28], [14, 13.02], [10, 9.3]]) {
      overlay.el.style.setProperty('font-size', `${caption}px`);
      overlay.render({ ...trayChunk }, 0, vi());
      assert.equal(px(overlay.guide, '--ytsc-tray-font-cap'), cap);
    }
  });
});

test('peeking tray wraps to the caption width before growing wider than it', () => {
  withTray((overlay, { px }) => {
    // Text that wraps into 16px lines at any width, e.g. 400px of it on one line.
    let text = 400;
    const limit = () => parseFloat(overlay.guide.style.props['--ytsc-tray-max']);
    const lines = () => Number(overlay.guide.style.props['--ytsc-tray-lines']);
    Object.defineProperties(overlay.trayText, {
      offsetWidth: { get: () => Math.min(text, limit()) },
      clientHeight: { get: () => 16 * lines() },
      scrollHeight: { get: () => 16 * Math.ceil(text / limit()) },
    });
    const whole = () => overlay.trayText.scrollHeight <= overlay.trayText.clientHeight;
    overlay.render(trayChunk, 0, vi());
    assert.equal(overlay.guide.style.props.width, '360px', 'sides stay in line with the caption');
    assert.equal(lines(), 2);

    // A little too long for two such lines: a third one, not a tray twice as wide.
    text = 800;
    overlay.render({ ...trayChunk }, 0, vi());
    assert.equal(overlay.guide.style.props.width, '360px');
    assert.equal(lines(), 3);
    assert.ok(whole());

    // A one-word caption can't hold it: as narrow as the lines allow, instead of truncating.
    overlay.el.offsetWidth = 90;
    const narrowest = (count) => {
      overlay.render({ ...trayChunk }, 0, vi());
      assert.equal(lines(), count);
      assert.ok(whole(), 'nothing is cut off');
      const least = text / count;
      assert.ok(limit() >= least && limit() <= least + 24, `narrowest ${count} lines (${limit()}px)`);
    };
    text = 400;
    narrowest(2);
    // Two lines of this would stick out far on both sides: three shorter ones.
    text = 800;
    narrowest(3);
  });
});

test('peeking tray joins captions without a frosted panel in their own way', () => {
  withTray((overlay) => {
    overlay.render(trayChunk, 0, vi());
    assert.equal(overlay.guide.style.props['--ytsc-tray-caption-w'], '360px', 'what Boring cuts out behind its caption');
    assert.equal(overlay.guide.style.props['--ytsc-tray-caption-h'], `${overlay.el.offsetHeight}px`, 'the contact shadow has the caption\'s own shape');
    assert.match(overlay.guide.style.props['--ytsc-tray-caption-r'], /^\d+(\.\d+)?px$/);

    overlay.guide.style.setProperty('--ytsc-tray-join', 'cradle');
    overlay.render({ ...trayChunk }, 0, vi());
    assert.equal(overlay.guide.style.props.width, '388px', 'Short: the sides pass beside the letters');
  });
  const css = fs.readFileSync(path.join(__dirname, '../src/content/styles.css'), 'utf8');
  assert.match(css, /html\[data-ytsc-style="boring"\] #ytsc-guide\.ytsc-has-tray \.ytsc-guide-svg \{[^}]*mask:[^}]*--ytsc-tray-side/);
  assert.match(css, /\[data-ytsc-tiktok-window="off"\]\) #ytsc-guide \{\s*--ytsc-tray-join:\s*cradle/);
  assert.doesNotMatch(css, /#ytsc-guide\.ytsc-has-tray \.ytsc-guide-inner::before[^{]*\{[^}]*background/, 'a translation keeps the guide\'s own light dotted surface');
  assert.match(css, /#ytsc-guide \.ytsc-tray-slot \{[^}]*z-index:\s*1/, 'the text stays above the caption\'s contact shadow');
});

test('controls returning after a closed peek show the empty guide, not the old translation', () => {
  withTray((overlay, { px }) => {
    player.classList.add('ytp-autohide');
    overlay.render(trayChunk, 0, vi(true));
    overlay.render(trayChunk, 0);
    assert.equal(overlay.guide.classList.contains('ytsc-has-tray'), true, 'keeps its text for the fade');

    player.classList.remove('ytp-autohide');
    overlay.render(trayChunk, 0);
    assert.equal(overlay.guide.classList.contains('ytsc-has-tray'), false);
    assert.equal(overlay.guide.attributes['data-ytsc-guide'], 'ready');
    assert.equal(px(overlay.guide, 'height'), 68, 'back to the caption\'s own outline');
  });
});

test('the tray always ends where the caption lands, whatever the text and player size', () => {
  for (const scrubBarTop of [0, 62]) {
    withTray((overlay, { px, captionBottom, trayBottom }) => {
      for (const width of [90, 360]) for (const textH of [20, 29, 60]) {
        overlay.el.offsetWidth = width;
        overlay.traySlot.offsetHeight = textH;
        player.classList.remove('ytp-autohide');
        overlay.render({ ...trayChunk }, 0, vi());
        const label = `${width}px caption, ${textH}px text, bar ${scrubBarTop}`;
        assert.equal(trayBottom(), 40, label);
        assert.ok(captionBottom() - textH >= 40, `${label}: the text fits above the end`);

        player.classList.add('ytp-autohide'); // paused: the tray stays open without the controls
        overlay.render(overlay.chunk, 0, vi(true));
        assert.equal(trayBottom(), 40, label);
        assert.equal(captionBottom(), 40 + textH, label);
      }
    }, { scrubBarTop });
  }
});

test('a whole sentence gets the wider box, only while it is on screen', () => {
  withTray((overlay) => {
    const wide = () => overlay.el.classList.contains('ytsc-sentence');
    overlay.render({ ...trayChunk, sentence: true }, 0, { text: 'Một câu', lang: 'vi', peeking: false });
    assert.equal(wide(), true);
    overlay.render(trayChunk, 0, null);
    assert.equal(wide(), false);
    overlay.render({ ...trayChunk, sentence: true }, 0, null);
    overlay.render(null);
    assert.equal(wide(), false);
  });
});

test('unspaced words are painted without spaces, each still highlighted on its own', () => {
  const overlay = new globalThis.YTSC.CaptionOverlay();
  const words = [
    { text: '今日', startMs: 0, endMs: 300 },
    { text: 'は', startMs: 300, endMs: 500, glue: true },
    { text: '晴れ。', startMs: 500, endMs: 900, glue: true },
  ];
  const cue = globalThis.YTSC.CompactCues.from([{ text: '今日は晴れ。', words, startMs: 0, endMs: 900 }]).cueAt(0);
  assert.equal(cue.text, '今日は晴れ。');
  overlay.render(cue, 350);
  assert.equal(overlay.textEl.textContent, '今日は晴れ。');
  assert.deepEqual(overlay.spans.map((s) => s.classList.contains('ytsc-active')), [false, true, false]);
  overlay.destroy?.();
});
