(() => {
  'use strict';

  /**
   * A faint, slowly drifting dither (a Paper shader) behind the popup. In the
   * festive theme (body[data-festive="true"], set by popup.js) it snows instead:
   * three layers of pixel flakes on the same 2px grid. Purely decorative: without
   * WebGL the plain background stays, and reduced motion holds it still. It never
   * touches settings.
   */
  const P = globalThis.PaperShaders;
  const host = document.querySelector('.backdrop');
  if (!P || !host) return;

  const color = (c) => P.getShaderColorFromString(c);
  const sizing = {
    u_fit: 2, u_scale: 1, u_rotation: 0, u_offsetX: 0, u_offsetY: 0,
    u_originX: 0.5, u_originY: 0.5, u_worldWidth: 0, u_worldHeight: 0,
  };
  const background = (dark) => color(dark ? '#1a1b20' : '#fbfaf8'); // --bg in popup.css

  // Each look: its shader, its uniforms for light or dark, and its speed.
  const DRIFT = {
    shader: P.ditheringFragmentShader,
    speed: 0.16,
    // Accent dots at low alpha over the popup background.
    uniforms: (dark) => ({
      ...sizing,
      u_colorBack: background(dark),
      u_colorFront: color(dark ? 'rgba(126,156,216,0.22)' : 'rgba(126,156,216,0.24)'),
      u_shape: P.DitheringShapes.warp,
      u_type: P.DitheringTypes['4x4'],
      u_pxSize: 2,
    }),
  };

  // Flakes fall one grid pixel at a time and sway a pixel or two. Far flakes are
  // single dim pixels; near ones are brighter little plus signs. The output is
  // premultiplied, like Paper's own shaders.
  const SNOW_SHADER = `#version 300 es
precision highp float;

uniform float u_time;
uniform mediump float u_pixelRatio;
uniform vec4 u_colorBack;
uniform vec4 u_colorFront;
uniform float u_pxSize;

out vec4 fragColor;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float flakes(vec2 p, float cell, float speed, float density, float seed, bool big) {
  vec2 q = floor(p + vec2(0., u_time * speed));
  vec2 id = floor(q / cell);
  vec2 f = q - id * cell;
  float h = hash(id + seed);
  if (h > density) return 0.;
  vec2 c = floor(vec2(hash(id + seed + 3.1), hash(id + seed + 7.7)) * (cell - 6.)) + 3.;
  c.x += floor(sin(u_time * .7 + h * 40.) * 1.6 + .5);
  vec2 d = abs(f - c);
  if (d.x < .5 && d.y < .5) return 1.;
  if (big && ((d.x < .5 && d.y < 1.5) || (d.x < 1.5 && d.y < .5))) return .7;
  return 0.;
}

void main() {
  vec2 p = floor(gl_FragCoord.xy / (u_pxSize * u_pixelRatio));
  float snow = .45 * flakes(p, 13., 5., .5, 0., false);
  snow = max(snow, .7 * flakes(p, 19., 9., .45, 17., false));
  snow = max(snow, flakes(p, 29., 15., .4, 43., true));

  float opacity = u_colorFront.a * snow;
  vec3 color = u_colorFront.rgb * opacity;
  color += u_colorBack.rgb * u_colorBack.a * (1. - opacity);
  opacity += u_colorBack.a * (1. - opacity);
  fragColor = vec4(color, opacity);
}
`;
  const SNOW = {
    shader: SNOW_SHADER,
    speed: 1,
    // White would vanish on the light background, so light mode gets a pale frost blue.
    uniforms: (dark) => ({
      u_colorBack: background(dark),
      u_colorFront: color(dark ? 'rgba(226,234,255,0.34)' : 'rgba(126,156,216,0.42)'),
      u_pxSize: 2,
    }),
  };

  const scheme = matchMedia('(prefers-color-scheme: dark)');
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  let look = null;
  let mount = null;

  const release = (target) => {
    if (!target) return;
    const gl = target.gl;
    target.dispose();
    gl?.getExtension?.('WEBGL_lose_context')?.loseContext();
  };

  const show = (next) => {
    if (next === look) return;
    // Free the previous WebGL2 context before allocating the next one so two
    // contexts never overlap in GPU memory.
    const previous = mount;
    mount = null;
    release(previous);
    try {
      mount = new P.ShaderMount(host, next.shader, next.uniforms(scheme.matches),
        undefined, still.matches ? 0 : next.speed, 0, 1); // pixel ratio 1: crisp enough for 2px dots
      look = next;
    } catch {
      look = null;
      // No WebGL, or the shader failed: remove any half-made canvas.
      for (const c of host.querySelectorAll('canvas')) c.remove();
    }
  };

  const festive = () => document.body.dataset.festive === 'true';
  show(festive() ? SNOW : DRIFT);
  if (!mount) return;
  const observer = new MutationObserver(() => show(festive() ? SNOW : DRIFT));
  observer.observe(document.body, { attributes: true, attributeFilter: ['data-festive'] });
  scheme.addEventListener('change', () => mount?.setUniforms(look.uniforms(scheme.matches)));
  still.addEventListener('change', () => mount?.setSpeed(still.matches ? 0 : look.speed));
  window.addEventListener('pagehide', () => {
    observer.disconnect();
    release(mount);
    mount = null;
  }, { once: true });
})();
