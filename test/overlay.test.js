const test = require('node:test');
const assert = require('node:assert/strict');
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

test('strict cleaning renders one speaker marker after removing empty laughter turns', () => {
  const { Json3Parser } = require('../src/core/json3-parser.js');
  const { Disfluency } = require('../src/core/disfluency.js');
  const { CaptionChunker } = require('../src/core/chunker.js');
  const payload = { events: [
    { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: '>> [laughter]', isSpeakerChange: 1 }] },
    { tStartMs: 1000, dDurationMs: 1000, segs: [{ utf8: '>> something', isSpeakerChange: 1 }] },
  ] };
  const words = new Json3Parser().parseWords(payload, { asr: true });
  const cleaned = new Disfluency().clean(words, { strict: true });
  for (const style of ['frosted', 'tiktok', 'boring']) {
    const overlay = new CaptionOverlay();
    try {
      const chunks = new CaptionChunker({ style }).build(cleaned);
      assert.equal(chunks.length, 1);
      assert.equal(chunks[0].text, '>> something');
      overlay.render(chunks[0], chunks[0].startMs);
      assert.equal(overlay.el.textContent, '>> something');
      assert.equal(overlay.spans.length, 1, 'a marker does not become an extra timed word');
      assert.equal(overlay.spans[0].textContent, 'something');
      assert.ok(overlay.spans[0].classList.contains('ytsc-active'));
    } finally {
      overlay.destroy();
    }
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
  overlay.destroy();
});

test('CJK captions omit inter-word spaces, wrap 2-digit numbers for tate-chu-yoko, and track spoken words', () => {
  const overlay = new CaptionOverlay();
  try {
    overlay.mount();
    overlay.render({
      text: 'もう 23時 2026年 雨が 止む',
      speakerTurn: 1,
      words: [
        { text: 'もう', startMs: 0, speakerStart: true },
        { text: '23時', startMs: 300 },
        { text: '2026年', startMs: 600 },
        { text: '雨が', startMs: 900 },
        { text: '止む', startMs: 1200 },
      ],
    }, 650);
    assert.equal(overlay.el.dataset.ytscCjk, 'true');
    assert.equal(overlay.el.dataset.ytscSpeaker, '1');
    assert.equal(overlay.el.dataset.ytscSpeakerStart, 'true');
    assert.equal(overlay.el.textContent, '>> もう23時2026年雨が止む', 'no spaces inserted between adjacent CJK tokens');
    // 23 wraps in .ytsc-tcy; 2026 stays plain text.
    const tcySpans = overlay.spans[1].children.filter((c) => c.className === 'ytsc-tcy');
    assert.equal(tcySpans.length, 1);
    assert.equal(tcySpans[0].textContent, '23');
    assert.equal(overlay.spans[2].children.filter((c) => c.className === 'ytsc-tcy').length, 0);
    // Highlight at 650ms marks 0 and 1 as spoken, 2 as active, 3 and 4 as upcoming.
    assert.equal(overlay.spans[0].classList.contains('ytsc-spoken'), true);
    assert.equal(overlay.spans[1].classList.contains('ytsc-spoken'), true);
    assert.equal(overlay.spans[2].classList.contains('ytsc-active'), true);
    assert.equal(overlay.spans[2].classList.contains('ytsc-spoken'), false);
    assert.equal(overlay.spans[3].classList.contains('ytsc-spoken'), false);

    // Non-CJK captions clear data-ytsc-cjk and keep normal word spaces.
    overlay.render({
      text: 'YouTube AI 23',
      words: [{ text: 'YouTube', startMs: 0 }, { text: 'AI', startMs: 300 }, { text: '23', startMs: 600 }],
    }, 0);
    assert.equal(overlay.el.dataset.ytscCjk, undefined);
    assert.equal(overlay.el.textContent, 'YouTube AI 23');
    assert.equal(overlay.spans[2].children.length, 0, 'non-CJK digits do not get tcy spans');
  } finally {
    overlay.destroy();
  }
});

test('vertical Shodō pins the bottom resting-position guide and computes downward lift from center', () => {
  const overlay = new CaptionOverlay();
  player.clientHeight = 500;
  try {
    root.dataset.ytscStyle = 'shodo';
    root.dataset.ytscShodoDirection = 'vertical';
    overlay.mount();
    overlay.el.offsetWidth = 56;
    overlay.el.offsetHeight = 200;
    overlay.render({ text: '静かな夜', words: [{ text: '静かな', startMs: 0 }, { text: '夜', startMs: 400 }] }, 0);
    assert.equal(overlay.guideState, 'pinned', 'vertical CJK Shodō suppresses the bottom horizontal guide');
    // Centered at 250px with 100px half-height and 8px inset -> 142px room / 25px step -> -6 steps.
    assert.equal(overlay.getMinLift(), -6);
    overlay.el.offsetHeight = 400;
    // 250 - 200 - 8 = 42px room / 25px step -> -2 steps.
    assert.equal(overlay.getMinLift(), -2);
    overlay.el.offsetHeight = 490;
    assert.equal(overlay.getMinLift(), 0);
  } finally {
    delete root.dataset.ytscStyle;
    delete root.dataset.ytscShodoDirection;
    delete player.clientHeight;
    overlay.destroy();
  }
});
