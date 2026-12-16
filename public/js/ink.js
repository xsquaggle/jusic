/**
 * The room behind the glass: the playing cover, dissolved into ink.
 *
 * One shader paints it. The cover's own colours are carried along folded noise into plumes and
 * bright threads, lit from above like something wet; where a slab of glass lies over it the ink is
 * frosted and dimmed, and bent at the slab's edge. A new cover is poured in: its ink spreads from
 * where the cover is, over the old one.
 *
 * It is a still picture, painted again only when something changes: a new cover, a new size, and,
 * while music plays in a window you are using, a very slow drift (a few small pictures a second)
 * and a breath on strong bass hits.
 */
import { run, stop, reducedMotion } from './loop.js';

const VERT = `#version 300 es
void main() { vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(p * 2. - 1., 0., 1.); }`;

const FRAG = `#version 300 es
precision highp float;
uniform vec2 uSize, uFrom; uniform float uPx, uTime, uSeed, uSpread, uBeat; uniform int uSlabs;
uniform sampler2D uNew, uOld; uniform vec4 uSlab[6]; uniform vec2 uGlass[6]; uniform vec3 uA, uB;
out vec4 o;

float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * f * (f * (f * 6. - 15.) + 10.);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float fbm(vec2 p, int n) {
  float v = 0., a = .5;
  for (int i = 0; i < n; i++) { v += a * noise(p); p = mat2(.8, .6, -.6, .8) * p * 2.03 + 17.; a *= .5; }
  return v;
}
float box(vec2 p, vec4 b, float r) { vec2 q = abs(p - b.xy) - b.zw + r; return length(max(q, 0.)) + min(max(q.x, q.y), 0.) - r; }
// A cover's colour at full strength, as light: greys stay grey.
vec3 dye(sampler2D t, vec2 at) { vec3 c = textureLod(t, clamp(at, .03, .97), 2.2).rgb; float m = max(c.r, max(c.g, c.b)); return c * mix(1., 1. / max(m, .25), .45); }

void main() {
  vec2 at = vec2(gl_FragCoord.x, uSize.y - gl_FragCoord.y) / uPx, size = uSize / uPx;      // CSS pixels, from the top left
  float inside = 0., depth = 0., dim = 1.; vec2 lens = vec2(0);
  for (int i = 0; i < uSlabs; i++) {
    float d = box(at, uSlab[i], uGlass[i].x);
    if (d < 0.) {
      vec2 e = vec2(box(at + vec2(1, 0), uSlab[i], uGlass[i].x) - d, box(at + vec2(0, 1), uSlab[i], uGlass[i].x) - d);
      float roll = exp(d / 16.);                       // strongest right at the edge
      lens = -e * roll * roll * 80. * smoothstep(0., -6., d); inside = smoothstep(0., -7., d);      // both from nothing at the edge: no seam dim = uGlass[i].y;
      depth = clamp((at.y - uSlab[i].y + uSlab[i].w) / (2. * uSlab[i].w), 0., 1.);
    }
  }
  vec2 q0 = at + lens, uv = q0 / size, p = q0 / size.y;
  int fine = inside > .5 ? 2 : 4;                      // frosted glass keeps the colour and loses the detail

  vec2 s = p * 1.5 + uSeed;
  vec2 q = vec2(fbm(s + uTime * .9, 3), fbm(s + vec2(5.2, 1.3) - uTime * .7, 3));
  vec2 r = vec2(fbm(s + 2.7 * q + vec2(1.7, 9.2) + uTime * .5, fine), fbm(s + 2.7 * q + vec2(8.3, 2.8) - uTime * .4, fine));
  float f = fbm(s + 3.2 * r, fine);

  // The plumes gather where the cover is (low left and upper right) and leave the middle dark.
  vec2 aspect = vec2(size.x / size.y, 1.);
  float pool = .62 * exp(-3.2 * dot(p - vec2(.06, .98), p - vec2(.06, .98))) + .66 * exp(-2.6 * dot(p - vec2(aspect.x - .12, .2), p - vec2(aspect.x - .12, .2)))
             + .3 * exp(-7. * dot(p - vec2(aspect.x * .46, 1.06), p - vec2(aspect.x * .46, 1.06)) * .5) + .26 * exp(-6. * dot(p - vec2(aspect.x * .34, .02), p - vec2(aspect.x * .34, .02)));
  float body = smoothstep(.3, .86, f * .95 + pool * (.75 + .1 * uBeat));
  float thread = pow(clamp(1. - abs(f - .47) * 9., 0., 1.), 3.) * (.25 + pool) * (1. + 1.3 * uBeat);

  vec2 from = (uFrom / size.y), m = uv * .76 + .12 + (r - .5) * .62;
  float far = distance(p, from) + (f - .5) * .55;
  float poured = smoothstep(uSpread, uSpread - .22, far);
  vec3 ink = mix(dye(uOld, m), dye(uNew, m), poured);

  // Lit from above and to the left, like a wet surface: the slope of the ink is its shape.
  vec2 g = vec2(dFdx(f), dFdy(f)) * uPx * 120.;
  vec3 n = normalize(vec3(-g, 1.));
  float lit = clamp(dot(n, normalize(vec3(-.5, .75, .6))), 0., 1.);
  float shine = pow(clamp(dot(n, normalize(vec3(-.28, .42, 1.))), 0., 1.), 24.) * (1. - inside);

  vec3 c = vec3(.024, .019, .023) + ink * body * (.26 + .62 * lit);
  c += mix(uA, uB, q.x) * thread * .42 + ink * thread * .3;
  c += mix(ink, vec3(1), .55) * shine * body * .12;
  c += mix(uA, vec3(1), .3) * exp(-abs(far - uSpread + .1) * 16.) * step(.001, uSpread) * step(uSpread, 2.9) * .5;       // the front, while it pours

  // Through a slab: dimmer, milky, a little lighter at its top, where the room's light falls in.
  vec3 milk = mix(uA, uB, .5) * .05 + .036;
  vec3 frost = c * dim * mix(2., 1., smoothstep(0., .42, depth)) + milk * (1.25 - .75 * depth);          // clearest at the top, where there is least to read
  float y = dot(frost, vec3(.3, .59, .11)), most = mix(.4, .12, smoothstep(.08, .44, depth));      // however bright the cover, white text stays readable on the slab
  frost *= 1. / (1. + y / most);
  c = mix(c, frost, inside);
  vec2 v = uv * 2. - 1.;
  c *= 1. - .34 * dot(v * .72, v * .72) * (1. - .5 * inside);
  c += (hash(gl_FragCoord.xy * .61 + uSeed) - .5) / 150.;
  o = vec4(pow(max(c, 0.), vec3(.94)), 1.);
}`;

let gl = null, at = {};
const textures = [];

function start() {
  gl = new OffscreenCanvas(4, 4).getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: false, powerPreference: 'low-power' });
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source); gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('ink: ' + gl.getShaderInfoLog(shader));
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program); gl.useProgram(program);
  for (const name of ['uSize', 'uFrom', 'uPx', 'uTime', 'uSeed', 'uSpread', 'uBeat', 'uSlabs', 'uNew', 'uOld', 'uSlab', 'uGlass', 'uA', 'uB']) at[name] = gl.getUniformLocation(program, name);
  for (let i = 0; i < 2; i++) {
    textures[i] = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, textures[i]);
    for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, wrap, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  }
}

/** A cover as a small square of colour; with none, a quiet gradient of the palette. */
function swatch(image, palette) {
  const canvas = new OffscreenCanvas(128, 128), ctx = canvas.getContext('2d');
  if (image) { ctx.filter = 'blur(2px) saturate(1.5)'; ctx.drawImage(image, -4, -4, 136, 136); } else {
    const fill = ctx.createLinearGradient(0, 0, 128, 128);
    [palette.a, palette.c, palette.b].forEach((c, i) => fill.addColorStop(i / 2, `rgb(${c.join(' ')})`));
    ctx.fillStyle = fill; ctx.fillRect(0, 0, 128, 128);
  }
  return canvas;
}

function load(slot, source) {
  gl.activeTexture(gl.TEXTURE0 + slot); gl.bindTexture(gl.TEXTURE_2D, textures[slot]);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  gl.generateMipmap(gl.TEXTURE_2D);
}

const FULL = 3;                    // a spread this wide covers any window
const ROUGH = 0.55;                // the size of a moving picture against a still one: ink is soft, nobody can tell

/**
 * @param {HTMLCanvasElement} canvas  fills the window, behind everything
 * @param {function(): {el: Element, radius: number, dim: number, trim: ?number[]}[]} slabs  the glass lying over it
 *   (trim: how much of its height to leave off at the top and the bottom)
 */
export function inkRoom(canvas, slabs) {
  start();
  const out = canvas.getContext('bitmaprenderer');
  const s = { w: 0, h: 0, time: Math.random() * 9, seed: Math.random() * 60, spread: FULL, from: [0, 0], beat: 0, a: [.5, .5, .55], b: [.7, .72, .76], swatch: null, boxes: [] };
  const blank = swatch(null, { a: [60, 62, 70], b: [120, 124, 134], c: [24, 24, 30] });
  load(0, blank); load(1, blank); s.swatch = blank;

  function paint(scale = 1) {
    if (!s.w || document.hidden) return;
    const px = (window.devicePixelRatio || 1) * scale;
    const w = Math.round(s.w * px), h = Math.round(s.h * px);
    if (gl.canvas.width !== w || gl.canvas.height !== h) { gl.canvas.width = w; gl.canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.uniform2f(at.uSize, w, h); gl.uniform1f(at.uPx, px); gl.uniform2f(at.uFrom, ...s.from);
    gl.uniform1f(at.uTime, s.time); gl.uniform1f(at.uSeed, s.seed); gl.uniform1f(at.uSpread, s.spread); gl.uniform1f(at.uBeat, s.beat);
    gl.uniform1i(at.uNew, 0); gl.uniform1i(at.uOld, 1);
    gl.uniform3fv(at.uA, s.a); gl.uniform3fv(at.uB, s.b);
    gl.uniform1i(at.uSlabs, s.boxes.length);
    if (s.boxes.length) { gl.uniform4fv(at.uSlab, s.boxes.flatMap((b) => b.slice(0, 4))); gl.uniform2fv(at.uGlass, s.boxes.flatMap((b) => b.slice(4))); }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    out.transferFromImageBitmap(gl.canvas.transferToImageBitmap());
  }

  let settle = 0, borrowed = null;
  /** Where the slabs are now. Painted again once things have stopped moving. */
  function measure(wait = 160) {
    clearTimeout(settle);
    settle = setTimeout(() => {
      s.w = window.innerWidth; s.h = window.innerHeight;
      s.boxes = (borrowed || slabs)().map(({ el, radius, dim, trim = [0, 0] }) => { let x = 0, y = 0; for (let n = el; n; n = n.offsetParent) { x += n.offsetLeft; y += n.offsetTop; } const w = el.offsetWidth / 2, H = el.offsetHeight, h = (H * (1 - trim[0] - trim[1])) / 2; return [x + w, y + H * trim[0] + h, w, h, radius, dim]; })      // laid out, whatever is moving on top of that.filter((b) => b[2] > 4 && b[3] > 4).slice(0, 6);
      paint();
    }, wait);
  }
  window.addEventListener('resize', () => measure());

  /** A new cover: its ink pours in from a point (in the window) and spreads over the old. */
  function pour(image, palette, from) {
    load(1, s.swatch);
    s.swatch = swatch(image, palette); load(0, s.swatch);
    s.a = palette.a.map((v) => v / 255); s.b = palette.b.map((v) => v / 255);
    if (!from || reducedMotion()) { s.spread = FULL; paint(); return; }
    s.from = from; s.spread = 0;
    const began = performance.now();
    run('ink-pour', 20, (now) => {
      const t = Math.min(1, (now - began) / 1500);
      s.spread = t === 1 ? FULL : 0.02 + 2.7 * (t * t * (1.6 - 0.6 * t));       // slow out of the cover, then away
      paint(t === 1 ? 1 : ROUGH);
      return t < 1;
    });
  }

  /** While music plays: a slow drift, and a breath on strong hits (level() gives 0 to 1). Off, it settles into a still, sharp picture. */
  function drift(on, level = () => 0) {
    if (!on) { if (stop('ink-drift') !== false) { s.beat = 0; paint(); } return; }
    let last = performance.now(), due = 0;
    run('ink-drift', 20, (now) => {
      s.time += Math.min(0.2, (now - last) / 1000) * 0.016;
      last = now;
      const hit = level(), was = s.beat;
      s.beat = hit > s.beat ? s.beat + (hit - s.beat) * 0.7 : s.beat * 0.8;
      if (s.beat < 0.03) s.beat = 0;
      if (now < due && s.beat === was) return true;      // between hits: six pictures a second are enough for a drift this slow
      due = now + 160;
      if (s.spread === FULL) paint(ROUGH);
      return true;
    }, { motion: true });
  }

  return { measure, pour, drift, under(other) { borrowed = other; measure(40); } };
}
