(() => {
  'use strict';

  /**
   * The Glass lens Frosted panel (html[data-ytsc-frosted-window="lens"]), drawn as liquid
   * glass. Loaded from manifest.json before overlay.js; the popup and `w` offer the level
   * whenever the manifest loads it. The overlay asks for it when YTSC.LiquidGlass exists;
   * whenever it cannot draw, the panel stays CSS (like Clear).
   *
   * For each new video frame, the <video> is uploaded as a WebGL2 texture and a fragment
   * shader draws the glass under the caption text: a pill whose rim bends what lies behind
   * it, splits its colours slightly, catches the light and casts a soft shadow. The text
   * stays DOM.
   *
   * Colour: WebGL2 in Safari/Chrome receives video frames as sRGB values whatever the
   * canvas's colour space (measured), so the WebGL2 canvas stays sRGB to match the picture
   * around it. On an HDR video on an HDR display, the glass upgrades to a WebGPU
   * `rgba16float` canvas with `toneMapping: { mode: 'extended' }` (zero-copy video via
   * `importExternalTexture`) so the refracted backdrop stays calm SDR while the glass rim,
   * bevel shine, caustic glow and glint render in true unclamped EDR/HDR above SDR white.
   * When WebGPU extended tone mapping is unavailable, WebGL2 falls back to the composited
   * CSS `brightness(1.3)` lift on `#ytsc-glass.ytsc-glass-hdr`.
   *
   * Cost, measured in Safari 27 on an M1 (1080p video, caption strip at 2x): uploading the
   * <video> itself takes ~0.7 ms of main thread a frame (~2 ms with the GPU's part), while
   * copying the strip into a 2D canvas first took 10-15 ms (Safari reads that canvas back
   * on the CPU to upload it). So: no 2D canvas, no mipmaps (the lens has no frost), a draw
   * only when the video shows a new frame (requestVideoFrameCallback, not every display
   * refresh), and layout read only while something moves.
   *
   * The optics follow liquid-glass by Bilal Gürsen (MIT,
   * https://github.com/bilalgursen/liquid-glass), which credits the bezel bend to
   * Glisse (MIT, https://github.com/0kzh/glisse). playground/liquid-glass.html tunes it.
   * Single responsibility: drawing the glass; the overlay owns the caption.
   */

  // The "Lens" look from the playground. Lengths are fractions of the glass's height.
  // The bend stops at the bezel's inner edge (bend <= bezel), so nothing from past the middle
  // is mirrored into the rim; the playground's "Lens (max bend)" goes that far and turns busy
  // video into rainbow bands.
  const LENS = {
    bezel: 0.3, bend: 0.3, zoom: 1.05, split: 0.18, sat: 1.2, tint: 0.12,
    rim: 0.9, shine: 0.9, inner: 0.45, shadow: 0.3, wobble: 0.5,
  };
  // Subtle reflected light shift on speaker turns (tuned in playground/lens-speaker-switch.html).
  // Kept strictly in the optical light layers so the refracted interior stays clear.
  const SPEAKER_LIGHT = {
    colors: [
      [180 / 255, 220 / 255, 255 / 255], // #b4dcff cool daylight
      [255 / 255, 201 / 255, 135 / 255], // #ffc987 warm tungsten
    ],
    colorStrength: 0.45,
    bezelGlow: 0.1,
    sheen: 0.05,
    ambient: 0.02,
    glintAmt: 0.25,
    fadeMs: 360,
  };
  const NEUTRAL_LIGHT = [1, 1, 1];
  const LEVEL = 'lens'; // the Frosted window level that is drawn as glass
  const HDR_BOOST = 1.3; // matches #ytsc-glass.ytsc-glass-hdr and HDR .ytsc-word in styles.css
  const BUCKET = 32; // the canvas grows and shrinks in steps of this many CSS px
  const MAX_SCALE = 2; // device px per CSS px, at most
  const SPRING_OMEGA = 16;
  const SETTLE_MS = 400; // display frames kept after a kick (controls slide, lift, new caption)

  /** Damped spring step: s = { x, v } moves towards target. */
  function stepSpring(s, target, omega, zeta, dt) {
    const a = -2 * zeta * omega * s.v - omega * omega * (s.x - target);
    s.v += a * dt;
    s.x += s.v * dt;
  }
  const settled = (s, target) => Math.abs(s.v) < 0.5 && Math.abs(s.x - target) < 0.25;

  /** Where a video's picture lies in its box (object-fit: contain). */
  function containRect(box, videoWidth, videoHeight) {
    if (!videoWidth || !videoHeight || !box.w || !box.h) return { ...box };
    const s = Math.min(box.w / videoWidth, box.h / videoHeight);
    const w = videoWidth * s;
    const h = videoHeight * s;
    return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
  }

  /** The canvas box around the glass (its shadow included), in whole buckets. */
  function regionAround(cx, cy, hw, hh) {
    const margin = Math.ceil(hh * 0.9 + 6);
    const w = Math.ceil((2 * (hw + margin)) / BUCKET) * BUCKET;
    const h = Math.ceil((2 * (hh + margin)) / BUCKET) * BUCKET;
    return { x: Math.round(cx - w / 2), y: Math.round(cy - h / 2), w, h };
  }

  /**
   * Soft-capped pill: 1-line captions stay full pills (radius = hh); 2-line wrapped
   * captions keep the 1-line corner curve and bezel thickness instead of bulging.
   */
  function cappedLens(hh, font) {
    const oneLineHH = font > 0 ? (font * 1.3 + font * 0.84) / 2 : hh;
    return {
      radius: Math.min(hh, oneLineHH * 1.08),
      opticH: Math.min(2 * hh, oneLineHH * 2.35),
    };
  }

  /**
   * What wakes the glass next: nothing while there is no glass; display frames while
   * something moves (a spring, a kick's settle time); otherwise each new video frame while
   * the video plays; otherwise nothing.
   */
  function nextWake({ moving, settling, playing, glass, videoFrames }) {
    if (!glass) return 'none'; // another level or style, or no caption: the next kick wakes it
    if (moving || settling) return 'display';
    if (playing) return videoFrames ? 'video' : 'display';
    return 'none';
  }

  const VERTEX = `#version 300 es
in vec2 a;
void main() { gl_Position = vec4(a, 0.0, 1.0); }`;

  // Lengths in CSS px of the canvas box, y down. uPic: where the video's picture lies in
  // that box (its origin and size); the texture is the whole video frame.
  const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uSize;
uniform float uScale;
uniform vec4 uPic;
uniform vec2 uCenter, uHalf;
uniform float uRadius, uBezel, uBend, uZoom, uSplit, uSat, uTint, uRim, uShine, uInner, uShadow;
uniform vec3 uLightCol, uLightFx;
uniform float uColorStrength, uGlint, uGlintPos, uHdrBoost;
out vec4 o;

float box(vec2 p, vec2 b, float r) {
  r = min(r, min(b.x, b.y));
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
// The video at p; black where the player shows no picture (letterbox).
vec3 back(vec2 p) {
  vec2 uv = (p - uPic.xy) / uPic.zw;
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return vec3(0.0);
  return texture(uTex, uv).rgb;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, uSize.y * uScale - gl_FragCoord.y) / uScale;
  vec2 l = p - uCenter;
  float d = box(l, uHalf, uRadius);

  float aa = max(fwidth(d), 1e-4);
  float mask = 1.0 - smoothstep(-aa, aa, d);
  vec4 outside = vec4(0.0);
  if (mask < 1.0) {
    float sd = box(l - vec2(0.0, uHalf.y * 0.18), uHalf, uRadius);
    outside = vec4(0.0, 0.0, 0.0, uShadow * (1.0 - smoothstep(-uHalf.y * 0.4, uHalf.y * 0.9, sd)));
    if (mask <= 0.0) { o = outside; return; }
  }

  vec3 lightCol = mix(vec3(1.0), uLightCol, uColorStrength);
  vec3 specCol = mix(vec3(1.0), uLightCol, uColorStrength * 0.52);
  vec2 light = normalize(vec2(-0.6, -0.8));
  vec2 normPos = l / max(uHalf, vec2(1.0));
  float topSheen = 1.0 - smoothstep(-1.0, 0.1, normPos.y);
  float sideBias = 0.52 + 0.48 * clamp(dot(normPos, light), -1.0, 1.0);

  // Flat interior fast path: beyond the bezel and rim line, refraction, chromatic split,
  // inner edge shading, caustics, fresnel and hairline specular are all identically zero.
  if (d <= -max(uBezel, 3.6)) {
    vec3 g = back(uCenter + l / uZoom);
    float luma = dot(g, vec3(0.2126, 0.7152, 0.0722));
    g = max(mix(vec3(luma), g, uSat), 0.0);
    vec3 glassTint = mix(vec3(0.06, 0.06, 0.08), uLightCol * 0.28, uLightFx.z * uColorStrength);
    g = mix(g, glassTint, uTint);
    g /= uHdrBoost;
    g += lightCol * topSheen * 0.05 * uRim;
    g += uLightCol * topSheen * sideBias * uLightFx.y * uColorStrength;
    if (uGlint > 0.001) {
      float gx = (normPos.x - uGlintPos) * 2.4;
      g += specCol * exp(-gx * gx) * (topSheen * 0.16) * uGlint * 0.65;
    }
    if (uHdrBoost > 1.0) {
      float dither = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
      g += dither / 255.0;
    }
    o = vec4(clamp(g, 0.0, 1.0), 1.0) * mask + outside * (1.0 - mask);
    return;
  }

  // The way in from the rim, on a shape at least as round as the bezel is wide.
  float fr = max(uRadius, min(uBezel, min(uHalf.x, uHalf.y)));
  float fd = box(l, uHalf, fr);
  vec2 way = normalize(vec2(box(l + vec2(0.5, 0.0), uHalf, fr) - fd, box(l + vec2(0.0, 0.5), uHalf, fr) - fd) + 1e-6);

  // Bezel bend (Glisse): x of the bezel in from the edge shows what lies
  // bend * (1 - sqrt((2 - x) x)) further in; the very edge mirrors.
  float x = clamp(-d / uBezel, 0.0, 1.0);
  float pull = uBend * (1.0 - sqrt((2.0 - x) * x));
  vec2 base = uCenter + l / uZoom - way * pull;
  vec2 spread = way * pull * uSplit;
  vec3 g = dot(spread, spread) * uScale * uScale > 0.04
    ? vec3(back(base + spread).r, back(base).g, back(base - spread).b)
    : back(base);

  float luma = dot(g, vec3(0.2126, 0.7152, 0.0722));
  g = max(mix(vec3(luma), g, uSat), 0.0);
  vec3 glassTint = mix(vec3(0.06, 0.06, 0.08), uLightCol * 0.28, uLightFx.z * uColorStrength);
  g = mix(g, glassTint, uTint);

  // Light from the upper left, its echo on the lower right.
  float lc = dot(way, light);
  float facing = max(lc, 0.0);
  float away = max(-lc, 0.0);

  float innerBand = smoothstep(-uBezel * 0.35, -uBezel * 0.02, d);
  g *= 1.0 - innerBand * uInner * (0.35 + 0.65 * away) * 0.6;

  // On HDR video, CSS lifts #ytsc-glass by brightness(uHdrBoost) into EDR so the glass
  // panel's highlights match the lifted captions. Scale the refracted backdrop down first
  // so it stays SDR and dark/midtone scenes match the video around it.
  g /= uHdrBoost;

  g += lightCol * topSheen * 0.05 * uRim;
  g += uLightCol * topSheen * sideBias * uLightFx.y * uColorStrength;

  // Coloured light refracted along the curved glass bevel.
  float bevelCurve = pow(1.0 - x, 2.3);
  float causticDir = 0.22 + 0.78 * (facing * 0.85 + away * 0.45);
  g += uLightCol * bevelCurve * causticDir * uLightFx.x * uColorStrength;

  float rimLine = 1.0 - smoothstep(0.0, 1.76, abs(d + 1.76));
  float fresnel = pow(1.0 - x, 5.0);
  float pulseBoost = 1.0 + uGlint * 0.38;
  g += lightCol * (rimLine * (facing * 0.85 + away * 0.45) + fresnel * (facing * 0.35 + away * 0.15)) * uRim * pulseBoost;

  // Brief catchlight glint sweeping across the rim on a speaker change.
  if (uGlint > 0.001) {
    float gx = (normPos.x - uGlintPos) * 2.4;
    float sweep = exp(-gx * gx);
    float sweepMask = rimLine * 0.62 + fresnel * 0.5 + topSheen * 0.16;
    g += specCol * sweep * sweepMask * uGlint * 0.65;
  }

  // Bezel shine: a hairline brightest at the very edge, on the sides facing the light.
  float toLight = abs(way.x + way.y) / 1.41421356;
  float along = max(-d, 0.0) / (1.22 * sqrt(max(1.0, toLight * 1.4)));
  if (along < 1.0) {
    float shineMask = uShine * pow(min(1.0, toLight * 1.4), 1.5) * (1.0 - pow(along, 1.5));
    g = mix(g, specCol, clamp(shineMask * (1.0 + uGlint * 0.2), 0.0, 1.0));
  }

  // Dither 0.5 LSB when scaling down for HDR headroom to avoid 8-bit banding.
  if (uHdrBoost > 1.0) {
    float dither = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
    g += dither / 255.0;
  }

  o = vec4(clamp(g, 0.0, 1.0), 1.0) * mask + outside * (1.0 - mask);
}`;

  const UNIFORMS = ['uTex', 'uSize', 'uScale', 'uPic', 'uCenter', 'uHalf', 'uRadius', 'uBezel', 'uBend', 'uZoom',
    'uSplit', 'uSat', 'uTint', 'uRim', 'uShine', 'uInner', 'uShadow',
    'uLightCol', 'uLightFx', 'uColorStrength', 'uGlint', 'uGlintPos', 'uHdrBoost'];

  // WebGPU HDR shader: renders to an rgba16float extended-tone-mapping canvas so the
  // refracted video backdrop stays legible SDR (<= 1.0) while the glass rim, sheen,
  // hairline specular edge and speaker glint push above SDR white into real EDR/HDR.
  const WGSL = `
struct Uniforms {
  sizeScale: vec4f,     // (size.x, size.y, scale, hdr)
  pic: vec4f,           // (pic.x, pic.y, pic.w, pic.h)
  centerHalf: vec4f,    // (center.x, center.y, half.x, half.y)
  lensA: vec4f,         // (radius, bezel, bend, zoom)
  lensB: vec4f,         // (split, sat, tint, rim)
  lensC: vec4f,         // (shine, inner, shadow, colorStrength)
  lightColGlint: vec4f, // (lightCol.r, lightCol.g, lightCol.b, glint)
  lightFxPos: vec4f,    // (bezelGlow, sheen, ambient, glintPos)
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var uSamp: sampler;
@group(0) @binding(2) var uTex: texture_external;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  var pos = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(pos[i], 0.0, 1.0);
}

fn sdfBox(p: vec2f, b: vec2f, rIn: f32) -> f32 {
  let r = min(rIn, min(b.x, b.y));
  let q = abs(p) - b + r;
  return length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - r;
}

fn back(p: vec2f) -> vec3f {
  let uv = (p - u.pic.xy) / u.pic.zw;
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { return vec3f(0.0); }
  let raw = max(textureSampleBaseClampToEdge(uTex, uSamp, uv).rgb, vec3f(0.0));
  // Softly compress any > 1.0 HDR highlights so the backdrop behind captions stays legible.
  let over = max(raw - vec3f(1.0), vec3f(0.0));
  return min(raw, vec3f(1.0)) + over / (1.0 + over * 2.5) * 0.15;
}

// Convert sRGB-encoded values to linear extended sRGB for the rgba16float swapchain.
fn srgbToLinear(c: vec3f) -> vec3f {
  let lo = c / 12.92;
  let hi = pow(max((c + 0.055) / 1.055, vec3f(0.0)), vec3f(2.4));
  return select(lo, hi, c > vec3f(0.04045));
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let scale = u.sizeScale.z;
  let hdr = u.sizeScale.w;
  let uCenter = u.centerHalf.xy;
  let uHalf = u.centerHalf.zw;
  let uRadius = u.lensA.x;
  let uBezel = u.lensA.y;
  let uBend = u.lensA.z;
  let uZoom = u.lensA.w;
  let uSplit = u.lensB.x;
  let uSat = u.lensB.y;
  let uTint = u.lensB.z;
  let uRim = u.lensB.w;
  let uShine = u.lensC.x;
  let uInner = u.lensC.y;
  let uShadow = u.lensC.z;
  let uColorStrength = u.lensC.w;
  let uLightCol = u.lightColGlint.xyz;
  let uGlint = u.lightColGlint.w;
  let uLightFx = u.lightFxPos.xyz;
  let uGlintPos = u.lightFxPos.w;

  let p = pos.xy / scale;
  let l = p - uCenter;
  let d = sdfBox(l, uHalf, uRadius);

  let aa = max(fwidth(d), 1e-4);
  let mask = 1.0 - smoothstep(-aa, aa, d);
  var outside = vec4f(0.0);
  if (mask < 1.0) {
    let sd = sdfBox(l - vec2f(0.0, uHalf.y * 0.18), uHalf, uRadius);
    outside = vec4f(0.0, 0.0, 0.0, uShadow * (1.0 - smoothstep(-uHalf.y * 0.4, uHalf.y * 0.9, sd)));
    if (mask <= 0.0) { return outside; }
  }

  let lightCol = mix(vec3f(1.0), uLightCol, uColorStrength);
  let specCol = mix(vec3f(1.0), uLightCol, uColorStrength * 0.52);
  let light = normalize(vec2f(-0.6, -0.8));
  let normPos = l / max(uHalf, vec2f(1.0));
  let topSheen = 1.0 - smoothstep(-1.0, 0.1, normPos.y);
  let sideBias = 0.52 + 0.48 * clamp(dot(normPos, light), -1.0, 1.0);
  let effTint = mix(uTint, uTint * 0.5, hdr);

  // Flat interior fast path: skip bezel SDF gradient, chromatic split, fresnel, rim & hairline.
  if (d <= -max(uBezel, 3.6)) {
    var g = back(uCenter + l / uZoom);
    let luma = dot(g, vec3f(0.2126, 0.7152, 0.0722));
    g = max(mix(vec3f(luma), g, uSat), vec3f(0.0));
    let glassTint = mix(vec3f(0.06, 0.06, 0.08), uLightCol * 0.28, uLightFx.z * uColorStrength);
    g = mix(g, glassTint, effTint);
    g += lightCol * topSheen * 0.05 * uRim;
    g += uLightCol * topSheen * sideBias * uLightFx.y * uColorStrength;
    var sweep = 0.0;
    var sweepMask = 0.0;
    if (uGlint > 0.001) {
      let gx = (normPos.x - uGlintPos) * 2.4;
      sweep = exp(-gx * gx);
      sweepMask = topSheen * 0.16;
      g += specCol * sweep * sweepMask * uGlint * 0.65;
    }
    var lin = srgbToLinear(max(g, vec3f(0.0)));
    if (hdr > 0.5) {
      lin *= 1.25;
      let over = max(lin - vec3f(1.15), vec3f(0.0));
      lin = min(lin, vec3f(1.15)) + over / (1.0 + over * 2.0) * 0.25;
      if (uGlint > 0.001) {
        lin += srgbToLinear(specCol) * sweep * sweepMask * uGlint * 1.6;
      }
      lin = min(lin, vec3f(2.6));
    } else {
      lin = min(lin, vec3f(1.0));
    }
    return vec4f(lin, 1.0) * mask + outside * (1.0 - mask);
  }

  let fr = max(uRadius, min(uBezel, min(uHalf.x, uHalf.y)));
  let fd = sdfBox(l, uHalf, fr);
  let way = normalize(vec2f(
    sdfBox(l + vec2f(0.5, 0.0), uHalf, fr) - fd,
    sdfBox(l + vec2f(0.0, 0.5), uHalf, fr) - fd
  ) + 1e-6);

  let x = clamp(-d / uBezel, 0.0, 1.0);
  let pull = uBend * (1.0 - sqrt(max((2.0 - x) * x, 0.0)));
  let base = uCenter + l / uZoom - way * pull;
  let spread = way * pull * uSplit;
  var g: vec3f;
  if (dot(spread, spread) * scale * scale > 0.04) {
    g = vec3f(back(base + spread).r, back(base).g, back(base - spread).b);
  } else {
    g = back(base);
  }

  let luma = dot(g, vec3f(0.2126, 0.7152, 0.0722));
  g = max(mix(vec3f(luma), g, uSat), vec3f(0.0));
  let glassTint = mix(vec3f(0.06, 0.06, 0.08), uLightCol * 0.28, uLightFx.z * uColorStrength);
  // Ease the dark tint and inner edge shadow on HDR so the glass stays clear instead of smoky.
  let effInner = mix(uInner, uInner * 0.55, hdr);
  g = mix(g, glassTint, effTint);

  let lc = dot(way, light);
  let facing = max(lc, 0.0);
  let away = max(-lc, 0.0);

  let innerBand = smoothstep(-uBezel * 0.35, -uBezel * 0.02, d);
  g *= 1.0 - innerBand * effInner * (0.35 + 0.65 * away) * 0.6;

  g += lightCol * topSheen * 0.05 * uRim;
  g += uLightCol * topSheen * sideBias * uLightFx.y * uColorStrength;

  let bevelCurve = pow(max(1.0 - x, 0.0), 2.3);
  let causticDir = 0.22 + 0.78 * (facing * 0.85 + away * 0.45);
  g += uLightCol * bevelCurve * causticDir * uLightFx.x * uColorStrength;

  let rimLine = 1.0 - smoothstep(0.0, 1.76, abs(d + 1.76));
  let fresnel = pow(max(1.0 - x, 0.0), 5.0);
  let pulseBoost = 1.0 + uGlint * 0.38;
  g += lightCol * (rimLine * (facing * 0.85 + away * 0.45) + fresnel * (facing * 0.35 + away * 0.15)) * uRim * pulseBoost;

  var sweep = 0.0;
  var sweepMask = 0.0;
  if (uGlint > 0.001) {
    let gx = (normPos.x - uGlintPos) * 2.4;
    sweep = exp(-gx * gx);
    sweepMask = rimLine * 0.62 + fresnel * 0.5 + topSheen * 0.16;
    g += specCol * sweep * sweepMask * uGlint * 0.65;
  }

  let toLight = abs(way.x + way.y) / 1.41421356;
  let along = max(-d, 0.0) / (1.22 * sqrt(max(1.0, toLight * 1.4)));
  var shineMask = 0.0;
  if (along < 1.0) {
    shineMask = uShine * pow(min(1.0, toLight * 1.4), 1.5) * (1.0 - pow(max(along, 0.0), 1.5));
    g = mix(g, specCol, clamp(shineMask * (1.0 + uGlint * 0.2), 0.0, 1.0));
  }

  // Convert the base glass optics to linear light (sRGB and Display P3 share the same
  // transfer curve), gently lift the HDR interior to match the surrounding HDR video,
  // and push only the sharp specular catchlights further into HDR.
  var lin = srgbToLinear(max(g, vec3f(0.0)));
  if (hdr > 0.5) {
    lin *= 1.25;
    // Soft shoulder on the interior above 1.15 linear so bright scenes stay legible behind text.
    let over = max(lin - vec3f(1.15), vec3f(0.0));
    lin = min(lin, vec3f(1.15)) + over / (1.0 + over * 2.0) * 0.25;
    let lightLin = srgbToLinear(lightCol);
    let specLin = srgbToLinear(specCol);
    lin += lightLin * (rimLine * rimLine) * (facing * facing) * uRim * 0.65;
    lin += specLin * (shineMask * shineMask) * 1.1;
    if (uGlint > 0.001) {
      lin += specLin * sweep * sweepMask * uGlint * 1.6;
    }
    lin = min(lin, vec3f(2.6));
  } else {
    lin = min(lin, vec3f(1.0));
  }
  return vec4f(lin, 1.0) * mask + outside * (1.0 - mask);
}
`;

  const media = (query) => globalThis.matchMedia?.(query) || { matches: false };

  class LiquidGlass {
    /** WebGL2 (or WebGPU) is there, and the viewer has not asked for less transparency. */
    static supported() {
      if (typeof document === 'undefined') return false;
      if (typeof WebGL2RenderingContext === 'undefined' && !globalThis.navigator?.gpu) return false;
      return !media('(prefers-reduced-transparency: reduce)').matches && !media('(forced-colors: active)').matches;
    }

    constructor() {
      this.player = null;
      this.overlayEl = null;
      this.canvas = null;
      this.gl = null;
      this.gpu = null; // WebGPU HDR backend when available on HDR video
      this.gpuPending = false;
      this.gpuFailed = false;
      this.gpuToken = 0;
      this.failed = false;
      this.on = false; // the overlay wears .ytsc-liquid and the canvas shows
      this.raf = 0;
      this.vfc = null; // { video, id }: a pending requestVideoFrameCallback
      this.last = 0;
      this.awakeUntil = 0;
      this.sliding = false; // the caption was still moving when last measured
      this.springs = null; // { hw, hh, place } while the glass is out
      this.geom = null; // the last layout read: player, caption and picture boxes
      this.drawn = null; // what the last draw showed, to skip identical frames
      this.uploaded = null; // the video frame in the texture (its time), while paused
      this.observer = null;
      this.watched = null; // the <video> whose play, seek and size changes wake the glass
      // A seek, a new rendition or a new video can show another frame at the same time.
      this.onVideo = () => {
        this.drawn = this.uploaded = null;
        this.kick();
      };
      // Release GPU textures/contexts while the tab is backgrounded; restore on return.
      this.onVisibility = () => {
        if (document.hidden) {
          this._sleep();
          this._releaseGpu();
        } else {
          this.drawn = this.uploaded = null;
          this.kick();
        }
      };
      this.reduceMotion = media('(prefers-reduced-motion: reduce)');
      this.reduceTransparency = media('(prefers-reduced-transparency: reduce)');
      this.forcedColors = media('(forced-colors: active)');
      this.hdrDisplay = media('(dynamic-range: high)');
      this.p3Display = media('(color-gamut: p3)');
      this.hdr = null; // whether the video plays as HDR, read again on each kick
      this.speakerSlot = null; // 0 | 1 while speaker turns are active; null = neutral white
      this.hadCaption = false;
      this.lastFont = 0;
      this.light = { rgb: [...NEUTRAL_LIGHT], strength: 0, glint: 0, glintPos: -1.15 };
    }

    /**
     * Follows this player and overlay. The WebGL context is made only once there is glass
     * to draw (Glass lens picked, a caption showing): on other levels and styles, a tab
     * holds no context, shader or texture.
     */
    attach(player, overlayEl) {
      if (this.failed) return;
      this.overlayEl = overlayEl;
      if (this.player !== player) {
        this.player = player;
        this.observer?.disconnect();
        // The controls showing or hiding move the caption.
        this.observer = new MutationObserver(() => this.kick());
        this.observer.observe(player, { attributes: true, attributeFilter: ['class'] });
        // The level, the style and the master switch decide whether there is glass at all.
        this.observer.observe(document.documentElement, {
          attributes: true, attributeFilter: ['data-ytsc-style', 'data-ytsc-frosted-window', 'data-ytsc-enabled'],
        });
        // Moving between HDR/SDR or P3/sRGB displays or toggling accessibility preferences updates the glass.
        for (const mq of [this.hdrDisplay, this.p3Display, this.forcedColors, this.reduceTransparency]) {
          mq.removeEventListener?.('change', this.onVideo);
          mq.addEventListener?.('change', this.onVideo);
        }
        document.removeEventListener?.('visibilitychange', this.onVisibility);
        document.addEventListener?.('visibilitychange', this.onVisibility);
      }
      this._place();
      this.kick();
    }

    /** The canvas sits just under the overlay (again, if YouTube rebuilt the player). */
    _place() {
      const { canvas, player, overlayEl } = this;
      if (canvas && player && (canvas.parentNode !== player || canvas.nextSibling !== overlayEl)) {
        player.insertBefore(canvas, overlayEl);
      }
    }

    /**
     * Something may have moved or changed (a new caption, the controls, a lift, a resize,
     * a seek): measure and draw on display frames for a little while. When turning on
     * with a decoded video frame already ready, draw synchronously in the same turn so
     * there is no 1-frame gap before the glass appears.
     */
    kick() {
      if (this.failed || !this.player) return;
      const now = performance.now();
      this.awakeUntil = now + SETTLE_MS;
      this.geom = null;
      this.hdr = null;
      if (this._canDrawNow()) {
        this._sleep();
        this._frame(now);
        return;
      }
      this._wake('display');
    }

    /** True when the glass is off but can safely draw its first frame synchronously right now. */
    _canDrawNow() {
      if (this.on || this.failed || document.hidden) return false;
      const el = this.overlayEl;
      const html = document.documentElement;
      if (!el?.isConnected || !this.player?.isConnected) return false;
      if (!el.classList.contains('ytsc-visible')) return false;
      if (html.dataset.ytscStyle !== 'frosted'
        || html.dataset.ytscFrostedWindow !== LEVEL
        || html.dataset.ytscEnabled === 'false') return false;
      if (this.forcedColors.matches || this.reduceTransparency.matches) return false;
      const video = this._video();
      return Boolean(video?.videoWidth && video.readyState >= 2);
    }

    /** Updates the reflected light colour for the current caption's speaker turn. */
    setSpeaker(turn, isSwitch = false) {
      const prevSlot = this.speakerSlot;
      const hadCaption = this.hadCaption;
      this.hadCaption = true;
      let nextSlot = null;
      if (typeof turn === 'number' && Number.isFinite(turn)) {
        const n = SPEAKER_LIGHT.colors.length;
        nextSlot = ((turn % n) + n) % n;
      } else if (isSwitch) {
        nextSlot = prevSlot == null ? (hadCaption ? 1 : 0) : (prevSlot + 1) % SPEAKER_LIGHT.colors.length;
      }
      this.speakerSlot = nextSlot;
      const targetRgb = nextSlot != null ? SPEAKER_LIGHT.colors[nextSlot] : NEUTRAL_LIGHT;
      const targetStrength = nextSlot != null ? SPEAKER_LIGHT.colorStrength : 0;
      if (!this.on || !hadCaption || this.reduceMotion.matches) {
        this.light.rgb = [...targetRgb];
        this.light.strength = targetStrength;
        this.light.glint = 0;
        return;
      }
      if (nextSlot != null && nextSlot !== prevSlot) {
        this.light.glint = 1;
        this.light.glintPos = -1.15;
      }
    }

    /** Clears remembered speaker turn state when loading a new video or caption track. */
    resetSpeaker() {
      this.speakerSlot = null;
      this.hadCaption = false;
      this.light = { rgb: [...NEUTRAL_LIGHT], strength: 0, glint: 0, glintPos: -1.15 };
    }

    /**
     * Releases the WebGL2 context (full-frame video texture + drawing buffer) or WebGPU
     * device/swapchain when the glass is not wanted or the tab is backgrounded, while
     * keeping observers attached so switching back re-creates cleanly.
     */
    _releaseGpu() {
      this._setOn(false);
      this.gpuToken += 1;
      this.gpuPending = false;
      this._dropWebGPU(false);
      const gl = this.gl;
      const canvas = this.canvas;
      // Clear refs before loseContext() so webglcontextlost is not treated as a failure.
      this.canvas = this.gl = this.u = null;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
        canvas.remove();
      }
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
      this.drawn = this.uploaded = null;
    }

    destroy() {
      this._watch(null);
      for (const mq of [this.hdrDisplay, this.p3Display, this.forcedColors, this.reduceTransparency]) {
        mq.removeEventListener?.('change', this.onVideo);
      }
      document.removeEventListener?.('visibilitychange', this.onVisibility);
      this._sleep();
      this.observer?.disconnect();
      this.observer = null;
      this._releaseGpu();
      this.player = this.overlayEl = null;
      this.lastFont = 0;
      this.resetSpeaker();
    }

    _dropWebGPU(markFailed) {
      if (markFailed) this.gpuFailed = true;
      const gpu = this.gpu;
      if (!gpu) return;
      this.gpu = null;
      if (this.canvas === gpu.canvas) {
        this.canvas.remove();
        this.canvas = null;
      }
      gpu.uniformBuf?.destroy?.();
      gpu.device?.destroy?.();
      this.drawn = null;
    }

    async _initWebGPU() {
      const gpuApi = globalThis.navigator?.gpu;
      if (!gpuApi || this.gpu || this.gpuPending || this.gpuFailed) return;
      this.gpuPending = true;
      const token = ++this.gpuToken;
      let device = null;
      let uniformBuf = null;
      try {
        const adapter = await gpuApi.requestAdapter({ powerPreference: 'low-power' });
        if (!adapter || this.failed || token !== this.gpuToken || !this.player) return;
        device = await adapter.requestDevice();
        if (!device || this.failed || token !== this.gpuToken || !this.player) {
          device?.destroy?.();
          return;
        }
        const canvas = document.createElement('canvas');
        canvas.id = 'ytsc-glass';
        canvas.setAttribute('aria-hidden', 'true');
        const context = canvas.getContext('webgpu');
        if (!context) throw new Error('no WebGPU context');
        const colorSpace = this.p3Display.matches ? 'display-p3' : 'srgb';
        context.configure({
          device,
          format: 'rgba16float',
          alphaMode: 'premultiplied',
          colorSpace,
          toneMapping: { mode: 'extended' },
        });
        if (context.getConfiguration && context.getConfiguration()?.toneMapping?.mode !== 'extended') {
          throw new Error('extended tone mapping unavailable');
        }
        const module = device.createShaderModule({ code: WGSL });
        const pipeline = device.createRenderPipeline({
          layout: 'auto',
          vertex: { module, entryPoint: 'vs' },
          fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
          primitive: { topology: 'triangle-list' },
        });
        const sampler = device.createSampler({
          magFilter: 'linear', minFilter: 'linear',
          addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
        });
        const usage = (globalThis.GPUBufferUsage?.UNIFORM ?? 0x40) | (globalThis.GPUBufferUsage?.COPY_DST ?? 0x08);
        uniformBuf = device.createBuffer({ size: 128, usage });
        const bindGroupLayout = pipeline.getBindGroupLayout(0);
        const gpu = {
          canvas, device, context, pipeline, bindGroupLayout, sampler, uniformBuf,
          uniformData: new Float32Array(32), tone: 'extended', colorSpace,
        };
        device.lost?.then?.(() => {
          if (this.gpu === gpu) {
            this._dropWebGPU(true);
            this.kick();
          }
        });
        const oldCanvas = this.canvas;
        const oldGl = this.gl;
        this.canvas = canvas;
        this.gl = null;
        this.gpu = gpu;
        if (this.on) canvas.classList.add('ytsc-glass-on');
        this._place();
        oldCanvas?.remove();
        oldGl?.getExtension('WEBGL_lose_context')?.loseContext();
        this.drawn = null;
        if (this.on && !document.hidden) {
          const now = performance.now();
          this.awakeUntil = now + SETTLE_MS;
          this.geom = null;
          this.hdr = null;
          this._sleep();
          this._frame(now);
        } else {
          this.kick();
        }
      } catch {
        this.gpuFailed = true;
        uniformBuf?.destroy?.();
        device?.destroy?.();
      } finally {
        if (token === this.gpuToken) this.gpuPending = false;
      }
    }

    _init() {
      const canvas = document.createElement('canvas');
      canvas.id = 'ytsc-glass';
      canvas.setAttribute('aria-hidden', 'true');
      const gl = canvas.getContext('webgl2', {
        alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false,
        powerPreference: 'low-power', // a Mac with two GPUs keeps the discrete one asleep
      });
      if (!gl) return this._fail('no WebGL2 context');
      let log = '';
      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (gl.getShaderParameter(s, gl.COMPILE_STATUS)) return s;
        log = gl.getShaderInfoLog(s);
        return null;
      };
      const vs = compile(gl.VERTEX_SHADER, VERTEX);
      const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT);
      if (!vs || !fs) {
        if (vs) gl.deleteShader?.(vs);
        if (fs) gl.deleteShader?.(fs);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        return this._fail(`shader: ${log}`);
      }
      const program = gl.createProgram();
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      gl.detachShader?.(program, vs);
      gl.detachShader?.(program, fs);
      gl.deleteShader?.(vs);
      gl.deleteShader?.(fs);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const err = gl.getProgramInfoLog(program);
        gl.deleteProgram?.(program);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        return this._fail(`link: ${err}`);
      }
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(program, 'a');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      this.u = Object.fromEntries(UNIFORMS.map((name) => [name, gl.getUniformLocation(program, name)]));
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.uniform1i(this.u.uTex, 0);
      // Upload static lens optical constants once instead of on every frame.
      gl.uniform1f(this.u.uZoom, LENS.zoom);
      gl.uniform1f(this.u.uSplit, LENS.split);
      gl.uniform1f(this.u.uSat, LENS.sat);
      gl.uniform1f(this.u.uTint, LENS.tint);
      gl.uniform1f(this.u.uRim, LENS.rim);
      gl.uniform1f(this.u.uShine, LENS.shine);
      gl.uniform1f(this.u.uInner, LENS.inner);
      gl.uniform1f(this.u.uShadow, LENS.shadow);
      gl.uniform3f(this.u.uLightFx, SPEAKER_LIGHT.bezelGlow, SPEAKER_LIGHT.sheen, SPEAKER_LIGHT.ambient);
      gl.clearColor(0, 0, 0, 0);
      canvas.addEventListener('webglcontextlost', () => {
        if (this.canvas === canvas) this._fail('WebGL context lost');
      });
      this.canvas = canvas;
      this.gl = gl;
      return true;
    }

    /** No glass on this page any more: the CSS panel takes over. */
    _fail(reason) {
      this.failed = true;
      this.reason = reason;
      // Once per page: why the Frosted panel is CSS again (Safari's console, or data-ytsc-glass on <html>).
      console.info(`[ytsc] liquid glass off: ${reason}`);
      document.documentElement.dataset.ytscGlass = `off: ${reason}`;
      this._sleep();
      this._setOn(false);
      return false;
    }

    _setOn(on) {
      if (this.on === on) return;
      this.on = on;
      this.overlayEl?.classList.toggle('ytsc-liquid', on);
      this.canvas?.classList.toggle('ytsc-glass-on', on);
      if (!on) {
        this.canvas?.classList.remove('ytsc-glass-hdr');
        this.springs = null;
        this.drawn = null;
        this.uploaded = null;
      }
    }

    /** Asks for the next step: on a display frame, or on the video's next frame. */
    _wake(kind) {
      if (kind === 'display') {
        this._cancelVideoFrame();
        if (!this.raf) {
          if (!this.vfc && !this.last) this.last = performance.now();
          this.raf = requestAnimationFrame((now) => this._frame(now));
        }
        return;
      }
      if (kind === 'video' && !this.raf && !this.vfc) {
        const video = this._video();
        const id = video.requestVideoFrameCallback((now) => this._frame(now));
        this.vfc = { video, id };
      }
    }

    _cancelVideoFrame() {
      if (!this.vfc) return;
      this.vfc.video.cancelVideoFrameCallback?.(this.vfc.id);
      this.vfc = null;
    }

    _sleep() {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      this._cancelVideoFrame();
      this.last = 0;
    }

    _frame(now) {
      this.raf = 0;
      this.vfc = null;
      const elapsed = this.last && now > this.last ? (now - this.last) / 1000 : 1 / 60;
      const dt = Math.min(elapsed, 1 / 20);
      this.last = now;
      // A stalled page can use up the settle time mid-slide: go on until the caption is still.
      const settling = () => now < this.awakeUntil || this.sliding;
      let state;
      try {
        state = this._step(dt, settling());
      } catch (err) {
        // A tainted frame (SecurityError), a lost context: keep the CSS panel from here on.
        this._fail(`${err?.name || 'Error'}: ${err?.message || err}`);
        return;
      }
      const wake = nextWake({
        ...state,
        settling: settling(),
        videoFrames: typeof this._video()?.requestVideoFrameCallback === 'function',
      });
      if (wake === 'none') this.last = 0;
      else this._wake(wake);
    }

    _video() {
      const cached = this.watched;
      if (cached && cached.isConnected === true && this.player?.contains?.(cached)) return cached;
      const video = this.player?.querySelector('video.html5-main-video') || this.player?.querySelector('video');
      this._watch(video);
      return video;
    }

    /** Play (frames to follow), a seek while paused (a new frame) or a new size: draw again. */
    _watch(video) {
      if (video === this.watched) return;
      for (const type of ['play', 'seeked', 'resize', 'loadeddata']) {
        this.watched?.removeEventListener(type, this.onVideo);
        video?.addEventListener(type, this.onVideo);
      }
      this.watched = video || null;
    }

    /** Draws one frame. Returns what decides the next: { moving, playing, glass }. */
    _step(dt, settling) {
      const el = this.overlayEl;
      const html = document.documentElement;
      const video = this._video();
      const off = { moving: false, playing: false, glass: false };
      // Glass first comes on with a decoded frame to show (HAVE_CURRENT_DATA); once on, it
      // keeps its last frame through a seek rather than flashing back to the CSS panel.
      const lensSelected = html.dataset.ytscStyle === 'frosted'
        && html.dataset.ytscFrostedWindow === LEVEL
        && html.dataset.ytscEnabled !== 'false';
      if (document.hidden) {
        this._releaseGpu();
        return off;
      }
      if (lensSelected && (this.forcedColors.matches || this.reduceTransparency.matches)) {
        const status = this.forcedColors.matches ? 'off: forced colors' : 'off: reduced transparency';
        if (html.dataset.ytscGlass !== status) html.dataset.ytscGlass = status;
        this._releaseGpu();
        return off;
      }
      if (!this.forcedColors.matches && !this.reduceTransparency.matches && html.dataset.ytscGlass?.startsWith('off:')) {
        delete html.dataset.ytscGlass;
      }
      if (!lensSelected) {
        this._releaseGpu();
        return off;
      }
      const wanted = Boolean(el?.isConnected && this.player?.isConnected && video?.videoWidth)
        && (this.on || video.readyState >= 2);
      if (!wanted) {
        this._setOn(false);
        return off;
      }
      // YouTube shows this badge (the same one styles.css lifts captions on) for an HDR rendition.
      this.hdr ??= Boolean(this.hdrDisplay.matches && this.player.querySelector('.ytp-hdr-quality-badge'));
      const visible = el.classList.contains('ytsc-visible');
      if (!visible && !this.springs) {
        this._setOn(false);
        return off;
      }
      if (this.hdr && !this.gpu && !this.gpuPending && !this.gpuFailed && globalThis.navigator?.gpu) {
        this._initWebGPU();
      }
      if (!this.canvas) {
        if (!this._init()) return off;
        this._place();
      }
      // The class changes the panel's padding: put it on before measuring.
      this._setOn(true);

      // Layout is read only while things may move; between kicks the boxes stay put.
      // Only re-read computed fontSize on the initial measurement after a kick (this.geom === null).
      if (!this.geom || settling) {
        const was = this.geom?.caption;
        this.geom = this._measure(video, visible, !this.geom);
        const is = this.geom.caption;
        this.sliding = Boolean(is) && (!was || was.x !== is.x || was.y !== is.y);
      }
      const springs = this._follow(visible ? this.geom.caption : null, dt);
      if (!springs) {
        this._setOn(false);
        return off;
      }
      const lightMoving = this._stepLight(dt);
      const moving = springs.moving || lightMoving;
      if (this.springs) this.springs.moving = moving;
      const playing = !video.paused && !video.ended;
      const { hw, hh, cx, cy } = springs;
      if (!playing) {
        const { pr } = this.geom;
        const ls = this.light;
        const lightKey = `${ls.rgb[0].toFixed(3)},${ls.rgb[1].toFixed(3)},${ls.rgb[2].toFixed(3)},${ls.strength.toFixed(3)},${ls.glint.toFixed(3)},${ls.glintPos.toFixed(2)}`;
        const key = `${cx}|${cy}|${hw.toFixed(2)}|${hh.toFixed(2)}|${pr.w}|${pr.h}|${video.currentTime}|${lightKey}|${this.hdr ? 1 : 0}|${this.gpu ? 1 : 0}`;
        if (key === this.drawn) return { moving, playing, glass: true };
        this.drawn = key;
      } else {
        this.drawn = null;
      }
      this._draw(video, playing, { cx, cy, hw, hh }, LENS);
      const status = this.hdr ? (this.gpu ? 'on (hdr-webgpu)' : 'on (hdr)') : 'on';
      if (html.dataset.ytscGlass !== status) html.dataset.ytscGlass = status;
      return { moving, playing, glass: true };
    }

    /** Smoothly crossfades the reflected light colour and decays the switch catchlight glint. */
    _stepLight(dt) {
      const active = this.speakerSlot != null;
      const targetRgb = active ? SPEAKER_LIGHT.colors[this.speakerSlot] : NEUTRAL_LIGHT;
      const targetStrength = active ? SPEAKER_LIGHT.colorStrength : 0;
      const ls = this.light;
      if (this.reduceMotion.matches) {
        ls.rgb = [...targetRgb];
        ls.strength = targetStrength;
        ls.glint = 0;
        return false;
      }
      const alpha = 1 - Math.exp(-dt / (SPEAKER_LIGHT.fadeMs / 1000 / 3));
      let moving = false;
      for (let i = 0; i < 3; i++) {
        const diff = targetRgb[i] - ls.rgb[i];
        if (Math.abs(diff) > 0.002) {
          ls.rgb[i] += diff * alpha;
          moving = true;
        } else {
          ls.rgb[i] = targetRgb[i];
        }
      }
      const sDiff = targetStrength - ls.strength;
      if (Math.abs(sDiff) > 0.002) {
        ls.strength += sDiff * alpha;
        moving = true;
      } else {
        ls.strength = targetStrength;
      }
      if (ls.glint > 0.001) {
        ls.glint = Math.max(0, ls.glint - dt * 1.9);
        ls.glintPos += dt * 3.8;
        if (ls.glint > 0.001) moving = true;
        else ls.glint = 0;
      }
      return moving;
    }

    /** The player, caption and picture boxes, in the player's CSS px. */
    _measure(video, visible, readFont = true) {
      const p = this.player.getBoundingClientRect();
      const box = (r) => ({ x: r.left - p.left, y: r.top - p.top, w: r.width, h: r.height });
      const v = box(video.getBoundingClientRect());
      // Keep the caption's font size while shrinking away so 2-line capped optics don't pop.
      let measuredFont = 0;
      if (readFont) {
        measuredFont = (typeof getComputedStyle === 'function'
          ? parseFloat(getComputedStyle(this.overlayEl)?.fontSize)
          : 0) || 0;
        if (measuredFont > 0) this.lastFont = measuredFont;
      }
      return {
        pr: { w: p.width, h: p.height },
        caption: visible ? box(this.overlayEl.getBoundingClientRect()) : null,
        picture: containRect(v, video.videoWidth, video.videoHeight),
        font: measuredFont || this.lastFont,
      };
    }

    /** The glass's half size springs after the caption's; its place follows it exactly. */
    _follow(rect, dt) {
      const still = this.reduceMotion.matches;
      if (rect) {
        const target = { hw: rect.w / 2, hh: rect.h / 2 };
        const place = { cx: rect.x + rect.w / 2, bottom: rect.y + rect.h };
        if (!this.springs || still) {
          // A fresh caption grows out of a slightly smaller pill.
          const grow = still ? 1 : 0.85;
          this.springs = { hw: { x: target.hw * grow, v: 0 }, hh: { x: target.hh * grow, v: 0 }, place, moving: !still };
        }
        this.springs.place = place;
        stepSpring(this.springs.hw, target.hw, SPRING_OMEGA, LENS.wobble, dt);
        stepSpring(this.springs.hh, target.hh, SPRING_OMEGA, LENS.wobble, dt);
        const moving = !settled(this.springs.hw, target.hw) || !settled(this.springs.hh, target.hh);
        const hh = Math.max(this.springs.hh.x, 0.5);
        return { hw: Math.max(this.springs.hw.x, 0.5), hh, cx: place.cx, cy: place.bottom - hh, moving };
      }
      // The caption is gone: the glass shrinks away where it was.
      if (!this.springs || still) return null;
      stepSpring(this.springs.hw, 0, SPRING_OMEGA * 1.4, 1, dt);
      stepSpring(this.springs.hh, 0, SPRING_OMEGA * 1.4, 1, dt);
      if (this.springs.hh.x < 1) return null;
      const hh = this.springs.hh.x;
      return { hw: Math.max(this.springs.hw.x, hh), hh, cx: this.springs.place.cx, cy: this.springs.place.bottom - hh, moving: true };
    }

    _draw(video, playing, glass, lk) {
      const scale = Math.min(globalThis.devicePixelRatio || 1, MAX_SCALE);
      const region = regionAround(glass.cx, glass.cy, glass.hw, glass.hh);
      const pw = Math.round(region.w * scale);
      const ph = Math.round(region.h * scale);
      if (!pw || !ph) return;
      if (this.canvas.width !== pw || this.canvas.height !== ph) {
        this.canvas.width = pw;
        this.canvas.height = ph;
        this.canvas.style.width = `${region.w}px`;
        this.canvas.style.height = `${region.h}px`;
      }
      this.canvas.style.transform = `translate(${region.x}px, ${region.y}px)`;

      if (this.gpu) {
        this.canvas.classList.remove('ytsc-glass-hdr');
        this._drawWebGPU(video, region, scale, glass, lk);
        return;
      }

      const gl = this.gl;
      this.canvas.classList.toggle('ytsc-glass-hdr', Boolean(this.hdr));

      // The whole frame, straight from the <video> (Safari's fast path), once per frame.
      // Mid-seek (no frame decoded yet) the texture keeps the last frame, and nothing is
      // remembered as drawn, so the next wake (seeked) uploads the new one.
      if (video.readyState < 2) {
        this.drawn = this.uploaded = null;
      } else if (playing || this.uploaded !== video.currentTime) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        this.uploaded = playing ? null : video.currentTime;
      }

      const u = this.u;
      const { picture, font } = this.geom;
      const { radius, opticH } = cappedLens(glass.hh, font);
      const ls = this.light;
      gl.viewport(0, 0, pw, ph);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(u.uSize, region.w, region.h);
      gl.uniform1f(u.uScale, scale);
      gl.uniform4f(u.uPic, picture.x - region.x, picture.y - region.y, picture.w, picture.h);
      gl.uniform2f(u.uCenter, glass.cx - region.x, glass.cy - region.y);
      gl.uniform2f(u.uHalf, glass.hw, glass.hh);
      gl.uniform1f(u.uRadius, radius);
      gl.uniform1f(u.uBezel, Math.max(lk.bezel * opticH, 1));
      gl.uniform1f(u.uBend, lk.bend * opticH);
      gl.uniform3f(u.uLightCol, ls.rgb[0], ls.rgb[1], ls.rgb[2]);
      gl.uniform1f(u.uColorStrength, ls.strength);
      gl.uniform1f(u.uGlint, ls.glint * SPEAKER_LIGHT.glintAmt);
      gl.uniform1f(u.uGlintPos, ls.glintPos);
      gl.uniform1f(u.uHdrBoost, this.hdr ? HDR_BOOST : 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    _drawWebGPU(video, region, scale, glass, lk) {
      // Mid-seek: keep the previously presented frame until a decoded frame is ready.
      if (video.readyState < 2) {
        this.drawn = null;
        return;
      }
      const gpu = this.gpu;
      const { device, context, pipeline, bindGroupLayout, sampler, uniformBuf, uniformData: d } = gpu;
      const tone = this.hdr ? 'extended' : 'standard';
      const colorSpace = this.p3Display.matches ? 'display-p3' : 'srgb';
      try {
        if (gpu.tone !== tone || gpu.colorSpace !== colorSpace) {
          context.configure({
            device,
            format: 'rgba16float',
            alphaMode: 'premultiplied',
            colorSpace,
            toneMapping: { mode: tone },
          });
          gpu.tone = tone;
          gpu.colorSpace = colorSpace;
        }
        const { picture, font } = this.geom;
        const { radius, opticH } = cappedLens(glass.hh, font);
        const ls = this.light;
        d[0] = region.w; d[1] = region.h; d[2] = scale; d[3] = this.hdr ? 1 : 0;
        d[4] = picture.x - region.x; d[5] = picture.y - region.y; d[6] = picture.w; d[7] = picture.h;
        d[8] = glass.cx - region.x; d[9] = glass.cy - region.y; d[10] = glass.hw; d[11] = glass.hh;
        d[12] = radius; d[13] = Math.max(lk.bezel * opticH, 1); d[14] = lk.bend * opticH; d[15] = lk.zoom;
        d[16] = lk.split; d[17] = lk.sat; d[18] = lk.tint; d[19] = lk.rim;
        d[20] = lk.shine; d[21] = lk.inner; d[22] = lk.shadow; d[23] = ls.strength;
        d[24] = ls.rgb[0]; d[25] = ls.rgb[1]; d[26] = ls.rgb[2]; d[27] = ls.glint * SPEAKER_LIGHT.glintAmt;
        d[28] = SPEAKER_LIGHT.bezelGlow; d[29] = SPEAKER_LIGHT.sheen; d[30] = SPEAKER_LIGHT.ambient; d[31] = ls.glintPos;
        device.queue.writeBuffer(uniformBuf, 0, d);

        const extTex = device.importExternalTexture({ source: video, colorSpace: gpu.colorSpace });
        const bindGroup = device.createBindGroup({
          layout: bindGroupLayout,
          entries: [
            { binding: 0, resource: { buffer: uniformBuf } },
            { binding: 1, resource: sampler },
            { binding: 2, resource: extTex },
          ],
        });
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({
          colorAttachments: [{
            view: context.getCurrentTexture().createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          }],
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.draw(3);
        pass.end();
        device.queue.submit([encoder.finish()]);
      } catch (err) {
        if (err?.name === 'SecurityError') throw err;
        // Fall back to WebGL2 if WebGPU hits a runtime/device error.
        this._dropWebGPU(true);
        this.kick();
      }
    }
  }

  LiquidGlass.helpers = { stepSpring, containRect, regionAround, cappedLens, nextWake, LENS, SPEAKER_LIGHT, LEVEL, HDR_BOOST };

  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, { LiquidGlass });
  if (typeof module !== 'undefined' && module.exports) module.exports = { LiquidGlass };
})();
