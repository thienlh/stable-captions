const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { LiquidGlass } = require('../src/content/liquid-glass.js');
const { stepSpring, containRect, regionAround, cappedLens, nextWake, LENS, SPEAKER_LIGHT, LEVEL, HDR_BOOST } = LiquidGlass.helpers;
const { transformManifest, LIQUID_GLASS } = require('../scripts/build-safari.js');

const manifest = () => JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const pageScripts = (m) => m.content_scripts.find((s) => s.js.includes('src/content/overlay.js')).js;

test('manifest.json and the Safari build load liquid glass just before the overlay', () => {
  const base = manifest();
  const baseJs = pageScripts(base);
  assert.equal(baseJs.indexOf(LIQUID_GLASS), baseJs.indexOf('src/content/overlay.js') - 1);
  assert.equal(base.content_scripts.find((s) => s.js.includes(LIQUID_GLASS)).world, 'MAIN');
  assert.equal(baseJs.filter((f) => f === LIQUID_GLASS).length, 1, 'listed once');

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
  assert.equal(Settings.hasLens(manifest()), true, 'Chrome');
  const firefox = manifest();
  firefox.content_scripts = firefox.content_scripts.map((script) => ({
    ...script,
    js: script.js?.map((file) => `moz-extension://12345678-1234-1234-1234-123456789abc/${file}`),
  }));
  assert.equal(Settings.hasLens(firefox), true, 'Firefox resolved manifest URLs');
  assert.equal(Settings.hasLens({ content_scripts: [{ js: [`/${LIQUID_GLASS}`] }] }), true, 'leading slash');
  const safari = manifest();
  transformManifest(safari);
  assert.equal(Settings.hasLens(safari), true, 'Safari');
  assert.equal(Settings.hasLens({ content_scripts: [{ js: [`other/${LIQUID_GLASS}`] }] }), false, 'different path');
  assert.equal(Settings.hasLens({ content_scripts: [{ js: ['src/content/overlay.js'] }] }), false, 'manifest without glass');
  assert.equal(Settings.hasLens(undefined), false, 'no manifest (tests, old browsers)');
});

test('the Chrome and Firefox packages include the liquid glass script', () => {
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'scripts/build-chrome.js'), 'utf8'), /LIQUID_GLASS/);
  const { scripts } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.doesNotMatch(scripts['firefox:build'], /liquid-glass\.js/);
  assert.doesNotMatch(scripts['firefox:lint'], /liquid-glass\.js/);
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

function fakeEnv({ level = 'lens', readyState = 4, hdrDisplay = false, reduceMotion = false, fontSize = 24, capRect = [400, 600, 480, 50] } = {}) {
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
  const uniforms = {};
  let contexts = 0;
  const gl = new Proxy({
    getShaderParameter: () => true, getProgramParameter: () => true, getAttribLocation: () => 0,
    getUniformLocation: (p, name) => name, createProgram: () => ({}), createShader: () => ({}),
    texImage2D: (...args) => uploads.push(args.at(-1)),
    uniform1f: (name, v) => { uniforms[name] = v; },
    uniform2f: (name, x, y) => { uniforms[name] = [x, y]; },
    uniform3f: (name, x, y, z) => { uniforms[name] = [x, y, z]; },
    uniform4f: (name, x, y, z, w) => { uniforms[name] = [x, y, z, w]; },
    getExtension: (name) => (name === 'WEBGL_lose_context' ? { loseContext: () => lost.push(canvasRef.canvas) } : null),
  }, { get: (t, k) => (k in t ? t[k] : typeof k === 'string' && /^[A-Z_0-9]+$/.test(k) ? k : () => {}) });
  const canvasRef = {};
  const gpuRef = { configs: [], draws: 0, imports: [], written: null, destroyed: 0 };
  const makeWebGPUContext = ({ extended = true } = {}) => {
    let currentConfig = null;
    return {
      configure(cfg) {
        currentConfig = extended ? cfg : { ...cfg, toneMapping: { mode: 'standard' } };
        gpuRef.configs.push(cfg);
      },
      getConfiguration: () => currentConfig,
      getCurrentTexture: () => ({ createView: () => ({}) }),
    };
  };
  const html = { dataset: { ytscStyle: 'frosted', ytscFrostedWindow: level, ytscEnabled: 'true' } };
  const player = {
    isConnected: true, classList: classList(), getBoundingClientRect: rect(0, 0, 1280, 720),
    insertBefore(node) { node.parentNode = player; node.nextSibling = overlayEl; },
    hdrBadge: null, // YouTube's HDR quality badge, when the rendition is HDR
    querySelector: (sel) => (sel === '.ytp-hdr-quality-badge' ? player.hdrBadge : video),
  };
  const overlayEl = { isConnected: true, classList: classList('ytsc-visible'), getBoundingClientRect: rect(...capRect) };
  const video = listeners({
    videoWidth: 1920, videoHeight: 1080, readyState, paused: true, ended: false, currentTime: 10,
    getBoundingClientRect: rect(0, 0, 1280, 720),
    requestVideoFrameCallback: () => 1,
  });
  const frames = [];
  const hdrMedia = listeners({ matches: hdrDisplay });
  const forcedColorsMedia = listeners({ matches: false });
  const reduceTransparencyMedia = listeners({ matches: false });
  const motionMedia = listeners({ matches: reduceMotion });
  let webgpuExtended = true;
  Object.assign(globalThis, {
    document: {
      documentElement: html,
      createElement: () => {
        contexts += 1;
        const canvas = listeners({ setAttribute() {}, classList: classList(), style: {}, remove() { canvas.parentNode = null; } });
        canvas.getContext = (type) => (type === 'webgpu' ? makeWebGPUContext({ extended: webgpuExtended }) : gl);
        canvasRef.canvas = canvas;
        return canvas;
      },
    },
    getComputedStyle: () => ({ fontSize: `${fontSize}px` }),
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => frames.push(fn),
    cancelAnimationFrame: () => {},
    matchMedia: (q) => {
      if (q === '(dynamic-range: high)') return hdrMedia;
      if (q === '(forced-colors: active)') return forcedColorsMedia;
      if (q === '(prefers-reduced-transparency: reduce)') return reduceTransparencyMedia;
      if (q === '(prefers-reduced-motion: reduce)') return motionMedia;
      return { matches: false };
    },
    devicePixelRatio: 2,
  });
  const installWebGPU = ({ extended = true } = {}) => {
    webgpuExtended = extended;
    const device = {
      createShaderModule: () => ({}),
      createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createSampler: () => ({}),
      createBuffer: () => ({ destroy: () => { gpuRef.destroyed += 1; } }),
      createBindGroup: () => ({}),
      importExternalTexture: (desc) => { gpuRef.imports.push(desc.source); return {}; },
      createCommandEncoder: () => ({
        beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, draw: () => { gpuRef.draws += 1; }, end() {} }),
        finish: () => ({}),
      }),
      queue: {
        writeBuffer: (buf, off, data) => { gpuRef.written = new Float32Array(data); },
        submit() {},
      },
      destroy: () => { gpuRef.destroyed += 1; },
      lost: new Promise(() => {}),
    };
    const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { gpu: { requestAdapter: async () => ({ requestDevice: async () => device }) } },
    });
    return () => {
      if (prevDesc) Object.defineProperty(globalThis, 'navigator', prevDesc);
      else delete globalThis.navigator;
    };
  };
  let now = 1000;
  const run = (n = 1) => {
    for (let i = 0; i < n && frames.length; i++) {
      now += 16;
      frames.shift()(now);
    }
  };
  return {
    html, player, overlayEl, video, uploads, lost, uniforms, frames, run, canvasRef, gpuRef, installWebGPU,
    hdrMedia, forcedColorsMedia, reduceTransparencyMedia, contexts: () => contexts,
  };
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

test('a page that stalls while the caption slides still ends with the glass on it', () => {
  const env = fakeEnv();
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  env.run(200);
  assert.equal(env.frames.length, 0, 'at rest');

  // These frames all come after the settle time, as they do when the page hangs mid-slide.
  const slideTo = (y) => { env.overlayEl.getBoundingClientRect = () => ({ left: 400, top: y, width: 480, height: 50, right: 880, bottom: y + 50 }); };
  glass.kick();
  for (const y of [610, 630, 640]) {
    slideTo(y);
    env.run(1);
  }
  env.run(200);
  assert.equal(glass.geom.caption.y, 640, 'measured until the caption stopped');
  assert.equal(env.frames.length, 0, 'and then at rest again');
  glass.destroy();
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

test('an HDR video on an HDR display draws the glass with HDR panel boost and SDR backdrop compensation', () => {
  const env = fakeEnv({ hdrDisplay: true });
  env.player.hdrBadge = {};
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  env.run(1);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true);
  assert.equal(env.canvasRef.canvas.classList.contains('ytsc-glass-hdr'), true);
  assert.equal(env.uniforms.uHdrBoost, HDR_BOOST);
  assert.equal(env.html.dataset.ytscGlass, 'on (hdr)');

  // Switching to an SDR rendition drops the HDR lift and redraws even while paused.
  env.player.hdrBadge = null;
  env.video.fire('resize');
  env.run(1);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true);
  assert.equal(env.canvasRef.canvas.classList.contains('ytsc-glass-hdr'), false);
  assert.equal(env.uniforms.uHdrBoost, 1);
  assert.equal(env.html.dataset.ytscGlass, 'on');

  // Back on HDR, moving the window to an SDR display drops the lift via matchMedia change.
  env.player.hdrBadge = {};
  env.video.fire('resize');
  env.run(1);
  assert.equal(env.uniforms.uHdrBoost, HDR_BOOST);
  env.hdrMedia.matches = false;
  env.hdrMedia.fire('change');
  env.run(1);
  assert.equal(env.canvasRef.canvas.classList.contains('ytsc-glass-hdr'), false);
  assert.equal(env.uniforms.uHdrBoost, 1);
  assert.equal(env.html.dataset.ytscGlass, 'on');
  glass.destroy();
});

test('enabling forced colors while an HDR lens is active falls back to the CSS panel until turned off', () => {
  const env = fakeEnv({ hdrDisplay: true });
  env.player.hdrBadge = {};
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  env.run(1);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true);
  assert.equal(env.canvasRef.canvas.classList.contains('ytsc-glass-hdr'), true);
  assert.equal(env.uniforms.uHdrBoost, HDR_BOOST);

  env.forcedColorsMedia.matches = true;
  env.forcedColorsMedia.fire('change');
  env.run(1);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), false);
  assert.equal(env.canvasRef.canvas.classList.contains('ytsc-glass-on'), false);
  assert.equal(env.canvasRef.canvas.classList.contains('ytsc-glass-hdr'), false);
  assert.equal(env.html.dataset.ytscGlass, 'off: forced colors');

  env.forcedColorsMedia.matches = false;
  env.forcedColorsMedia.fire('change');
  env.run(1);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true);
  assert.equal(env.canvasRef.canvas.classList.contains('ytsc-glass-hdr'), true);
  assert.equal(env.uniforms.uHdrBoost, HDR_BOOST);
  assert.equal(env.html.dataset.ytscGlass, 'on (hdr)');
  glass.destroy();
});

test('on HDR video, WebGPU upgrades the glass to an rgba16float extended-range canvas and drops CSS brightness clamping', async () => {
  const env = fakeEnv({ hdrDisplay: true });
  const restore = env.installWebGPU({ extended: true });
  try {
    env.player.hdrBadge = {};
    const glass = new LiquidGlass();
    glass.attach(env.player, env.overlayEl); // draws immediately on WebGL2 while WebGPU initializes
    await new Promise((r) => setTimeout(r, 0)); // upgrades and draws synchronously on swap

    assert.equal(env.gpuRef.configs[0].format, 'rgba16float');
    assert.deepEqual(env.gpuRef.configs[0].toneMapping, { mode: 'extended' });
    assert.equal(env.gpuRef.draws, 1, 'draws the first WebGPU frame immediately on swap with no blank frame');
    assert.equal(env.gpuRef.imports[0], env.video);
    assert.equal(env.gpuRef.written[3], 1, 'HDR specular boost enabled in WGSL');
    assert.equal(env.canvasRef.canvas.classList.contains('ytsc-glass-hdr'), false, 'no CSS brightness filter on WebGPU HDR canvas');
    assert.equal(env.html.dataset.ytscGlass, 'on (hdr-webgpu)');

    // Switching to an SDR rendition reconfigures WebGPU to standard tone mapping.
    env.player.hdrBadge = null;
    env.video.fire('resize');
    env.run(1);
    assert.deepEqual(env.gpuRef.configs.at(-1).toneMapping, { mode: 'standard' });
    assert.equal(env.gpuRef.written[3], 0, 'SDR mode disables HDR specular boost');
    assert.equal(env.html.dataset.ytscGlass, 'on');

    glass.destroy();
    assert.ok(env.gpuRef.destroyed >= 2, 'uniform buffer and device released on destroy');
  } finally {
    restore();
  }
});

test('when WebGPU lacks extended tone mapping, HDR glass falls back to WebGL2 cleanly', async () => {
  const env = fakeEnv({ hdrDisplay: true });
  const restore = env.installWebGPU({ extended: false });
  try {
    env.player.hdrBadge = {};
    const glass = new LiquidGlass();
    glass.attach(env.player, env.overlayEl);
    env.run(1);
    await new Promise((r) => setTimeout(r, 0));
    env.run(1);

    assert.equal(env.gpuRef.draws, 0);
    assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true);
    assert.equal(glass.canvas.classList.contains('ytsc-glass-hdr'), true);
    assert.equal(env.html.dataset.ytscGlass, 'on (hdr)');
    glass.destroy();
  } finally {
    restore();
  }
});

test('an HDR video on an SDR display gets the glass without HDR boost', () => {
  const env = fakeEnv();
  env.player.hdrBadge = {};
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  env.run(1);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true);
  assert.equal(env.canvasRef.canvas.classList.contains('ytsc-glass-hdr'), false);
  assert.equal(env.uniforms.uHdrBoost, 1);
  assert.equal(env.html.dataset.ytscGlass, 'on');
  glass.destroy();
});

test('styles.css lifts #ytsc-glass.ytsc-glass-hdr by the same brightness factor as HDR_BOOST and HDR captions', () => {
  const css = fs.readFileSync(path.join(root, 'src/content/styles.css'), 'utf8');
  const glassMatch = css.match(/#ytsc-glass\.ytsc-glass-hdr\s*\{[^}]*will-change:\s*filter;[^}]*filter:\s*brightness\(([^)]+)\)/);
  assert.ok(glassMatch, '#ytsc-glass.ytsc-glass-hdr sets will-change: filter and filter: brightness(...)');
  assert.equal(Number(glassMatch[1]), HDR_BOOST, 'CSS brightness matches shader uHdrBoost compensation');
  const wordMatch = css.match(/#ytsc-overlay \.ytsc-word\s*\{[^}]*will-change:\s*filter;[^}]*filter:\s*brightness\(([^)]+)\)/);
  assert.ok(wordMatch);
  assert.equal(Number(glassMatch[1]), Number(wordMatch[1]), 'glass panel lift matches HDR caption text lift');
});

test('two-line captions keep the one-line pill corner curve and bezel thickness (cappedLens)', () => {
  // 1-line caption at 24px font (~51px tall, hh = 25.5): stays a full pill.
  const one = cappedLens(25.5, 24);
  assert.equal(one.radius, 25.5);
  assert.equal(one.opticH, 51);

  // 2-line caption at 24px font (~84px tall, hh = 42): capped near 1-line curvature.
  const two = cappedLens(42, 24);
  assert.ok(two.radius < 42 && two.radius > 25, 'corner radius stays close to a 1-line pill');
  assert.ok(two.opticH < 84 && two.opticH > 51, 'bezel does not double on 2-line captions');
  assert.deepEqual(cappedLens(25, 0), { radius: 25, opticH: 50 }, 'falls back to full pill without font size');
});

test('speaker turns shift the reflected light between cool daylight and warm tungsten, then settle', () => {
  assert.equal(SPEAKER_LIGHT.colors.length, 2);
  assert.equal(SPEAKER_LIGHT.colorStrength, 0.45);
  assert.equal(SPEAKER_LIGHT.bezelGlow, 0.1);
  assert.equal(SPEAKER_LIGHT.sheen, 0.05);
  assert.equal(SPEAKER_LIGHT.ambient, 0.02);
  assert.equal(SPEAKER_LIGHT.glintAmt, 0.25);
  assert.equal(SPEAKER_LIGHT.fadeMs, 360);

  const env = fakeEnv();
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);

  // Solo video (no speaker turn): stays pure neutral white with zero colour tint or glint.
  glass.setSpeaker(null, false);
  env.run(3);
  assert.equal(env.uniforms.uColorStrength, 0);
  assert.equal(env.uniforms.uGlint, 0);

  // First speaker-marked chunk switches to slot 0 (#b4dcff) with a brief catchlight glint.
  glass.setSpeaker(0, true);
  glass.kick();
  env.run(1);
  assert.ok(env.uniforms.uGlint > 0, 'speaker switch triggers the catchlight glint');
  env.run(80);
  assert.equal(env.uniforms.uGlint, 0, 'glint decays to zero');
  assert.equal(env.uniforms.uColorStrength, SPEAKER_LIGHT.colorStrength);
  assert.deepEqual(env.uniforms.uLightCol, SPEAKER_LIGHT.colors[0]);
  assert.equal(env.frames.length, 0, 'paused glass goes back to sleep once light and springs settle');

  // Same speaker on the next chunk: steady colour, no fresh glint.
  glass.setSpeaker(0, false);
  glass.kick();
  env.run(1);
  assert.equal(env.uniforms.uGlint, 0, 'same speaker does not replay the switch glint');

  // Second speaker switches to slot 1 (#ffc987) with a glint and settles cleanly.
  glass.setSpeaker(1, true);
  glass.kick();
  env.run(1);
  assert.ok(env.uniforms.uGlint > 0);
  env.run(80);
  assert.deepEqual(env.uniforms.uLightCol, SPEAKER_LIGHT.colors[1]);
  assert.equal(env.uniforms.uGlint, 0);
  assert.equal(env.frames.length, 0);

  glass.destroy();
});

test('reduced motion snaps speaker light immediately with no glint', () => {
  const env = fakeEnv({ reduceMotion: true });
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  glass.setSpeaker(0, true);
  glass.setSpeaker(1, true);
  glass.kick();
  env.run(1);
  assert.deepEqual(env.uniforms.uLightCol, SPEAKER_LIGHT.colors[1]);
  assert.equal(env.uniforms.uColorStrength, SPEAKER_LIGHT.colorStrength);
  assert.equal(env.uniforms.uGlint, 0);
  glass.destroy();
});

test('styles.css hides the >> speaker marker for Glass lens and for strict clean verbatim across all styles', () => {
  const css = fs.readFileSync(path.join(root, 'src/content/styles.css'), 'utf8');
  assert.match(css, /#ytsc-overlay\.ytsc-liquid \.ytsc-speaker \{[^}]*display:\s*none/);
  assert.match(css, /html\[data-ytsc-clean="true"\]\[data-ytsc-clean-strict="true"\] #ytsc-overlay \.ytsc-speaker \{[^}]*display:\s*none/);
});

test('resetSpeaker clears turn history between videos so the next video opens cleanly', () => {
  const env = fakeEnv();
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);

  // Previous video ends on speaker 1 (warm tungsten).
  glass.setSpeaker(1, true);
  env.run(30);
  assert.deepEqual(env.uniforms.uLightCol, SPEAKER_LIGHT.colors[1]);

  // Navigating to a new video resets speaker state; its first caption snaps to slot 0 with no glint.
  glass.resetSpeaker();
  glass.setSpeaker(0, true);
  glass.kick();
  env.run(1);
  assert.deepEqual(env.uniforms.uLightCol, SPEAKER_LIGHT.colors[0]);
  assert.equal(env.uniforms.uGlint, 0, 'first caption of a new video does not glint from the old video');
  glass.destroy();
});

test('speaker changes while the Glass lens is off snap cleanly without replaying a stale glint later', () => {
  const env = fakeEnv({ level: 'medium' });
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  env.run(5);
  assert.equal(glass.on, false);

  // Captions switch speakers while Glass lens is not drawing.
  glass.setSpeaker(0, true);
  glass.setSpeaker(1, true);

  // Switching to Glass lens later shows speaker 1 immediately with no stale crossfade or glint.
  env.html.dataset.ytscFrostedWindow = 'lens';
  glass.kick();
  env.run(1);
  assert.equal(glass.on, true);
  assert.deepEqual(env.uniforms.uLightCol, SPEAKER_LIGHT.colors[1]);
  assert.equal(env.uniforms.uColorStrength, SPEAKER_LIGHT.colorStrength);
  assert.equal(env.uniforms.uGlint, 0);
  glass.destroy();
});

test('two-line captions keep capped corner radius and bezel while shrinking away', () => {
  // 2-line caption (~84px tall) at 24px font size.
  const env = fakeEnv({ fontSize: 24, capRect: [400, 566, 480, 84] });
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  env.run(40);
  const steadyRadius = env.uniforms.uRadius;
  const steadyBezel = env.uniforms.uBezel;
  assert.ok(steadyRadius < 32, '2-line caption stays soft-capped while visible');

  // Caption clears while springs shrink away; even if computed fontSize disappears, lastFont holds.
  env.overlayEl.classList.remove('ytsc-visible');
  globalThis.getComputedStyle = () => ({ fontSize: '' });
  glass.kick();
  env.run(1);
  assert.ok(env.uniforms.uRadius <= steadyRadius + 0.5, 'corner radius does not jump to an uncapped pill');
  assert.ok(env.uniforms.uBezel <= steadyBezel + 0.5, 'bezel thickness does not jump while shrinking');
  glass.destroy();
});

test('glass activates synchronously on lens switch, loadeddata, return from silence, and tab return', () => {
  let onVisibility = null;
  const env = fakeEnv({ level: 'medium', readyState: 1 });
  globalThis.document.hidden = false;
  globalThis.document.addEventListener = (type, fn) => { if (type === 'visibilitychange') onVisibility = fn; };
  globalThis.document.removeEventListener = (type, fn) => { if (type === 'visibilitychange' && onVisibility === fn) onVisibility = null; };

  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  env.run(5);
  assert.equal(env.contexts(), 0);

  // Switch to lens while video metadata-only (readyState 1): stays pending (not "off:*"), no WebGL yet.
  env.html.dataset.ytscFrostedWindow = 'lens';
  glass.kick();
  env.run(5);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), false);
  assert.ok(!env.html.dataset.ytscGlass?.startsWith('off:'), 'pending lens is not marked as failed/off');

  // First decoded frame arrives: activates synchronously on loadeddata without waiting a frame.
  env.video.readyState = 2;
  env.video.fire('loadeddata');
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true, 'active before next rAF');
  assert.equal(env.canvasRef.canvas.classList.contains('ytsc-glass-on'), true);
  assert.equal(env.uploads.length, 1);

  // Caption clears and shrinks away: .ytsc-liquid turns off, but data-ytsc-glass stays non-off.
  env.overlayEl.classList.remove('ytsc-visible');
  glass.kick();
  env.run(60);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), false);
  assert.ok(!env.html.dataset.ytscGlass?.startsWith('off:'));

  // Next caption after silence: activates synchronously without a 1-frame gap.
  const uploadsBefore = env.uploads.length;
  env.overlayEl.classList.add('ytsc-visible');
  glass.kick();
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true, 're-activates before next rAF');
  assert.equal(env.uploads.length, uploadsBefore + 1);

  // Backgrounding releases GPU; returning to the tab recreates and draws synchronously.
  globalThis.document.hidden = true;
  onVisibility();
  assert.equal(glass.on, false);
  assert.equal(glass.gl, null);
  assert.ok(!env.html.dataset.ytscGlass?.startsWith('off:'), 'tab hide does not trigger CSS fallback');

  globalThis.document.hidden = false;
  onVisibility();
  assert.equal(glass.on, true, 'restores synchronously when tab returns');
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true);
  assert.ok(glass.gl);

  glass.destroy();
});

test('disabling forced colors while no caption is visible clears stale off state for the next caption', () => {
  const env = fakeEnv();
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  assert.equal(env.overlayEl.classList.contains('ytsc-liquid'), true);

  env.forcedColorsMedia.matches = true;
  env.forcedColorsMedia.fire('change');
  env.run(1);
  assert.equal(env.html.dataset.ytscGlass, 'off: forced colors');

  // Hide the caption, then turn forced colors back off.
  env.overlayEl.classList.remove('ytsc-visible');
  env.forcedColorsMedia.matches = false;
  env.forcedColorsMedia.fire('change');
  env.run(1);
  assert.equal(env.html.dataset.ytscGlass, undefined, 'stale off: state cleared before the next caption');
  glass.destroy();
});

test('forced colors does not repeatedly rewrite data-ytsc-glass when already off', () => {
  const env = fakeEnv();
  let writes = 0;
  let stored;
  Object.defineProperty(env.html.dataset, 'ytscGlass', {
    configurable: true,
    enumerable: true,
    get: () => stored,
    set: (v) => { writes += 1; stored = v; },
  });
  const glass = new LiquidGlass();
  glass.attach(env.player, env.overlayEl);
  assert.equal(stored, 'on');

  writes = 0;
  env.forcedColorsMedia.matches = true;
  env.forcedColorsMedia.fire('change');
  env.run(1);
  assert.equal(stored, 'off: forced colors');
  assert.equal(writes, 1, 'writes off status once');

  glass.kick();
  env.run(5);
  assert.equal(writes, 1, 'subsequent kicks do not rewrite the identical off status');
  glass.destroy();
});

test('styles.css suppresses the Clear frosted fallback while Glass lens is loading without relying on prefers-reduced-transparency', () => {
  const css = fs.readFileSync(path.join(root, 'src/content/styles.css'), 'utf8');
  assert.doesNotMatch(
    css,
    /prefers-reduced-transparency:\s*no-preference/,
    'Safari and default Firefox ignore unknown prefers-reduced-transparency queries'
  );
  assert.match(
    css,
    /html\[data-ytsc-style="frosted"\]\[data-ytsc-frosted-window="lens"\]:not\(\[data-ytsc-glass\^="off:"\]\) #ytsc-overlay:not\(\.ytsc-liquid\) \{[^}]*background:\s*none;[^}]*backdrop-filter:\s*none;[^}]*box-shadow:\s*none;/
  );
  assert.match(
    css,
    /html\[data-ytsc-style="frosted"\]\[data-ytsc-frosted-window="lens"\]:not\(\[data-ytsc-glass\^="off:"\]\) #ytsc-overlay:not\(\.ytsc-liquid\) \.ytsc-speaker \{[^}]*display:\s*none/
  );
});
