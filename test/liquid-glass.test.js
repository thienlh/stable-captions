const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { LiquidGlass } = require('../src/content/liquid-glass.js');
const { stepSpring, containRect, regionAround, nextWake, LENS, LEVEL } = LiquidGlass.helpers;
const { transformManifest, LIQUID_GLASS } = require('../scripts/build-safari.js');

const manifest = () => JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const pageScripts = (m) => m.content_scripts.find((s) => s.js.includes('src/content/overlay.js')).js;

test('only the Safari build loads liquid glass, just before the overlay', () => {
  assert.ok(!pageScripts(manifest()).includes(LIQUID_GLASS), 'Chrome and Firefox (manifest.json) never load it');
  const safari = manifest();
  transformManifest(safari);
  const js = pageScripts(safari);
  assert.equal(js.indexOf(LIQUID_GLASS), js.indexOf('src/content/overlay.js') - 1);
  assert.equal(safari.content_scripts.find((s) => s.js.includes(LIQUID_GLASS)).world, 'MAIN');
  transformManifest(safari);
  assert.equal(pageScripts(safari).filter((f) => f === LIQUID_GLASS).length, 1, 'listed once');
  assert.ok(fs.existsSync(path.join(root, LIQUID_GLASS)));
});

test('the popup and `w` offer Glass lens exactly where the build loads the glass', () => {
  require('../src/core/settings.js');
  const { Settings } = globalThis.YTSC;
  assert.equal(Settings.LENS_SCRIPT, LIQUID_GLASS);
  assert.equal(Settings.hasLens(manifest()), false, 'Chrome and Firefox');
  const safari = manifest();
  transformManifest(safari);
  assert.equal(Settings.hasLens(safari), true, 'Safari');
  assert.equal(Settings.hasLens(undefined), false, 'no manifest (tests, old browsers)');
});

test('the Chrome and Firefox packages leave the liquid glass script out', () => {
  assert.match(fs.readFileSync(path.join(root, 'scripts/build-chrome.js'), 'utf8'), /exclude: \[LIQUID_GLASS\]/);
  const { scripts } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.match(scripts['firefox:build'], /--ignore-files .*src\/content\/liquid-glass\.js/);
});

test('without WebGL2 (or a page) there is no glass, so the CSS panel stays', () => {
  assert.equal(LiquidGlass.supported(), false);
});

test('only the Glass lens level is drawn as glass, with the Lens look as tuned', () => {
  assert.equal(LEVEL, 'lens');
  assert.equal(LENS.tint, 0.12);
  // Past the bezel the rim mirrors the far side of the pill, which reads as rainbow bands.
  assert.ok(LENS.bend <= LENS.bezel, 'the bend stays inside the bezel');
  assert.ok(LENS.split <= 0.2, 'the colour split stays a fringe');
});

test('the glass finds the picture in a letterboxed video box', () => {
  // A 4:3 video in a 16:9 box: pillarboxed.
  assert.deepEqual(containRect({ x: 0, y: 0, w: 1600, h: 900 }, 640, 480), { x: 200, y: 0, w: 1200, h: 900 });
  // A 21:9 video in a 16:9 box: letterboxed.
  const wide = containRect({ x: 10, y: 20, w: 1600, h: 900 }, 2560, 1080);
  assert.equal(wide.w, 1600);
  assert.ok(Math.abs(wide.y - (20 + (900 - 1600 * 1080 / 2560) / 2)) < 1e-9);
  assert.deepEqual(containRect({ x: 1, y: 2, w: 3, h: 4 }, 0, 0), { x: 1, y: 2, w: 3, h: 4 }, 'no metadata yet');
});

test('the canvas covers the glass and its shadow, in whole 32px steps', () => {
  const r = regionAround(400, 300, 150, 20);
  assert.equal(r.w % 32, 0);
  assert.equal(r.h % 32, 0);
  assert.ok(r.x <= 400 - 150 - 20 && r.x + r.w >= 400 + 150 + 20, 'room for the shadow on both sides');
  assert.ok(r.y <= 300 - 20 && r.y + r.h >= 300 + 20 + 0.9 * 20, 'and below');
  assert.deepEqual(regionAround(400, 300, 151, 20), r, 'a pixel of growth keeps the same canvas');
});

test('the size spring overshoots a little, then settles on the caption', () => {
  const s = { x: 100, v: 0 };
  let peak = 0;
  for (let i = 0; i < 120; i++) {
    stepSpring(s, 200, 16, LENS.wobble, 1 / 60);
    peak = Math.max(peak, s.x);
  }
  assert.ok(peak > 200, 'it wobbles past the new size');
  assert.ok(Math.abs(s.x - 200) < 0.5, 'and comes to rest within two seconds');
});

test('safari:xcode refuses to regenerate over an existing Xcode project', () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.match(scripts['safari:xcode'], /^node scripts\/safari-guard\.js && /, 'the guard runs before the converter');
  assert.ok(!/--force/.test(scripts['safari:xcode']), 'and the converter never overwrites');
});

test('the glass draws on display frames only while something moves, else on new video frames', () => {
  const base = { moving: false, settling: false, playing: false, glass: true, videoFrames: true };
  assert.equal(nextWake({ ...base, moving: true }), 'display', 'a spring');
  assert.equal(nextWake({ ...base, settling: true }), 'display', 'just kicked: the controls slide, a new caption');
  assert.equal(nextWake({ ...base, playing: true }), 'video', 'steady playback: once per video frame, not per refresh');
  assert.equal(nextWake({ ...base, playing: true, videoFrames: false }), 'display', 'no requestVideoFrameCallback');
  assert.equal(nextWake(base), 'none', 'paused and still: nothing runs');
  assert.equal(nextWake({ ...base, playing: true, glass: false }), 'none', 'no glass showing');
  assert.equal(nextWake({ ...base, settling: true, glass: false }), 'none', 'a kick with no glass: no display frames');
});

test('the glass reads the <video> straight into WebGL, never through a 2D canvas', () => {
  const source = fs.readFileSync(path.join(root, LIQUID_GLASS), 'utf8');
  assert.doesNotMatch(source, /getContext\('2d'/, 'Safari reads a 2D canvas back on the CPU: 10-15 ms a frame');
  assert.doesNotMatch(source, /generateMipmap/, 'no frost, no mipmaps');
  assert.match(source, /texImage2D\([^)]*video\)/);
});

// ---------- The glass on a fake player, video and WebGL ----------

function fakeEnv({ level = 'lens', readyState = 4, hdrDisplay = false } = {}) {
  const listeners = (obj) => {
    const map = new Map();
    obj.addEventListener = (type, fn) => map.set(type, [...(map.get(type) || []), fn]);
    obj.removeEventListener = (type, fn) => map.set(type, (map.get(type) || []).filter((f) => f !== fn));
    obj.fire = (type) => (map.get(type) || []).forEach((fn) => fn({ type }));
    return obj;
  };
  const classList = (...initial) => {
    const set = new Set(initial);
    return { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c), toggle: (c, on) => (on ? set.add(c) : set.delete(c)) };
  };
  const rect = (x, y, w, h) => () => ({ left: x, top: y, width: w, height: h, right: x + w, bottom: y + h });
  const uploads = [];
  const lost = [];
  let contexts = 0;
  const gl = new Proxy({
    getShaderParameter: () => true, getProgramParameter: () => true, getAttribLocation: () => 0,
    getUniformLocation: (p, name) => name, createProgram: () => ({}), createShader: () => ({}),
    texImage2D: (...args) => uploads.push(args.at(-1)),
    getExtension: (name) => (name === 'WEBGL_lose_context' ? { loseContext: () => lost.push(canvasRef.canvas) } : null),
  }, { get: (t, k) => (k in t ? t[k] : typeof k === 'string' && /^[A-Z_0-9]+$/.test(k) ? k : () => {}) });
  const canvasRef = {};
  const html = { dataset: { ytscStyle: 'frosted', ytscFrostedWindow: level, ytscEnabled: 'true' } };
  const player = {
    isConnected: true, classList: classList(), getBoundingClientRect: rect(0, 0, 1280, 720),
    insertBefore(node) { node.parentNode = player; node.nextSibling = overlayEl; },
    hdrBadge: null, // YouTube's HDR quality badge, when the rendition is HDR
    querySelector: (sel) => (sel === '.ytp-hdr-quality-badge' ? player.hdrBadge : video),
  };
  const overlayEl = { isConnected: true, classList: classList('ytsc-visible'), getBoundingClientRect: rect(400, 600, 480, 50) };
  const video = listeners({
    videoWidth: 1920, videoHeight: 1080, readyState, paused: true, ended: false, currentTime: 10,
    getBoundingClientRect: rect(0, 0, 1280, 720),
    requestVideoFrameCallback: () => 1,
  });
  const frames = [];
  Object.assign(globalThis, {
    document: {
      documentElement: html,
      createElement: () => {
        contexts += 1;
        const canvas = listeners({ setAttribute() {}, classList: classList(), style: {}, remove() { canvas.parentNode = null; } });
        canvas.getContext = () => gl;
        canvasRef.canvas = canvas;
        return canvas;
      },
    },
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => frames.push(fn),
    cancelAnimationFrame: () => {},
    matchMedia: (q) => ({ matches: hdrDisplay && q === '(dynamic-range: high)' }),
    devicePixelRatio: 2,
  });
  let now = 1000;
  const run = (n = 1) => {
    for (let i = 0; i < n && frames.length; i++) {
      now += 16;
      frames.shift()(now);
    }
  };
  return { html, player, overlayEl, video, uploads, lost, frames, run, canvasRef, contexts: () => contexts };
}

test('no WebGL context until Glass lens has a caption to draw, and no display frames for nothing', () => {
  const env = fakeEnv({ level: 'medium' });
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  env.run(50);
  assert.equal(env.contexts(), 0, 'Medium: no canvas, context, shader or texture');
  assert.equal(env.frames.length, 0, 'and the loop stopped at once, not after 400 ms of display frames');

  env.html.dataset.ytscFrostedWindow = 'lens';
  glass.kick(); // what the MutationObserver on <html> does
  env.run(1);
  assert.equal(env.contexts(), 1, 'made when Glass lens is picked');
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true);
  glass.destroy();
});

test('tearing the glass down is not reported as a lost context', () => {
  const env = fakeEnv();
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  env.run(1);
  const canvas = env.canvasRef.canvas;
  glass.destroy();
  assert.deepEqual(env.lost, [canvas], 'the GPU memory is let go');
  canvas.fire('webglcontextlost'); // Safari dispatches it after loseContext()
  assert.equal(env.html.dataset.ytscGlass, 'on', 'still the last real state, not "off: WebGL context lost"');
});

test('a frame still decoding is not remembered as drawn: the seeked frame replaces it', () => {
  const env = fakeEnv();
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  env.run(30);
  const before = env.uploads.length;
  assert.ok(before >= 1, 'the paused frame went up once');

  // A seek while paused: the new time, no decoded frame yet; something wakes the glass.
  Object.assign(env.video, { currentTime: 50, readyState: 1 });
  glass.kick();
  env.run(30);
  assert.equal(env.uploads.length, before, 'nothing uploaded mid-seek (the last frame stays)');
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true, 'no flash back to the CSS panel');

  env.video.readyState = 4;
  env.video.fire('seeked');
  env.run(30);
  assert.equal(env.uploads.length, before + 1, 'the decoded frame at the same time goes up');
  glass.destroy();
});

test('the glass first comes on with a decoded frame', () => {
  const env = fakeEnv({ readyState: 1 });
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  env.run(30);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), false, 'metadata only: the CSS panel stays');
  env.video.readyState = 2;
  env.video.fire('loadeddata');
  env.run(1);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true);
  glass.destroy();
});

test('an HDR video on an HDR display keeps the CSS panel; SDR brings the glass back', () => {
  const env = fakeEnv({ hdrDisplay: true });
  env.player.hdrBadge = {};
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  env.run(30);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), false);
  assert.equal(env.contexts(), 0, 'no WebGL context for nothing');
  assert.match(env.html.dataset.ytscGlass, /^off: HDR video/);

  env.player.hdrBadge = null; // an SDR rendition or video
  env.video.fire('resize');
  env.run(1);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true);
  assert.equal(env.html.dataset.ytscGlass, 'on');
  glass.destroy();
});

test('an HDR video on an SDR display still gets the glass', () => {
  const env = fakeEnv();
  env.player.hdrBadge = {};
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  env.run(1);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true);
  glass.destroy();
});
