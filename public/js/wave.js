/**
 * The seek line, drawn as the song itself: quiet where it is quiet, tall where it is loud.
 *
 * The first time a track plays it is listened through once (decoded small, off to the side) and
 * its shape is kept with the loudness measurements in data/loudness.json; after that the shape is
 * there at once. Until it is known the line is a row of beads.
 */
import { $, api } from './util.js';
import { run, reducedMotion } from './loop.js';
import { loud } from './player.js';

const POINTS = 240;
const line = { id: null, shape: null, grown: 1, value: 0, over: null, key: '' };
let canvas = null, size = { w: 0, h: 0 }, inks = null;

export function initWave() {
  canvas = $('#pb-wave');
  new ResizeObserver(([entry]) => { size = { w: entry.contentRect.width, h: entry.contentRect.height }; line.key = ''; draw(); }).observe(canvas);
}

const unpack = (text) => Float32Array.from(text, (c) => parseInt(c, 36) / 35);

/** A new track: its shape if it is known, beads until then. The listening waits a little, so skipping through songs costs nothing. */
let waiting = 0;
export function songShape(track) {
  if (line.id === (track?.id || null)) return;
  line.id = track?.id || null; line.shape = null; line.key = '';
  clearTimeout(waiting);
  if (!track) { draw(); return; }
  const known = loud.get(track.id)?.wave;
  if (known) { line.shape = unpack(known); grow(); return; }
  draw();
  waiting = setTimeout(() => listen(track).catch(() => {}), 2500);
}

async function listen(track) {
  const data = await (await fetch('/api/audio/' + track.id)).arrayBuffer();
  if (line.id !== track.id) return;
  const sound = (await new OfflineAudioContext(1, 1, 8000).decodeAudioData(data)).getChannelData(0);
  const step = Math.floor(sound.length / POINTS), power = [];
  for (let i = 0; i < POINTS; i++) {
    let sum = 0;
    for (let k = i * step; k < (i + 1) * step; k += 3) sum += sound[k] * sound[k];
    power.push(Math.sqrt(sum / (step / 3)));
  }
  const top = [...power].sort((a, b) => a - b)[Math.floor(POINTS * 0.97)] || 1;
  const wave = power.map((v) => Math.round(Math.min(1, (v / top) ** 1.5) * 35).toString(36)).join('');
  loud.set(track.id, { ...loud.get(track.id), wave });
  api('/api/loudness', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: track.id, wave }) }).catch(() => {});
  if (line.id === track.id) { line.shape = unpack(wave); grow(); }
}

/** The shape rises out of the beads, from the playhead outward. */
function grow() {
  if (reducedMotion()) { line.grown = 1; line.key = ''; draw(); return; }
  const began = performance.now();
  run('wave-grow', 30, (now) => { line.grown = Math.min(1, (now - began) / 900); line.key = ''; draw(); return line.grown < 1; });
}

/** Where the song is (0 to 1), and where the pointer is over the line (or null). */
export function paintSeek(value = line.value, over = line.over) { line.value = value; line.over = over; draw(); }
/** The colours changed. */
export function inkWave() { inks = null; line.key = ''; draw(); }

function draw() {
  const { w, h } = size;
  if (!w) return;
  const pitch = 4.5, count = Math.floor(w / pitch), head = line.value * count;
  const key = [w, h, head.toFixed(1), line.over, line.grown].join();       // nothing to see changed: nothing drawn
  if (key === line.key) return;
  line.key = key;
  const px = window.devicePixelRatio || 1, ctx = canvas.getContext('2d');
  if (canvas.width !== Math.round(w * px)) canvas.width = Math.round(w * px);
  if (canvas.height !== Math.round(h * px)) canvas.height = Math.round(h * px);
  ctx.setTransform(px, 0, 0, px, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (!inks) { const css = getComputedStyle(document.documentElement); inks = ['--ink-a', '--ink-b'].map((n) => `rgb(${css.getPropertyValue(n).trim()})`); }
  const fill = ctx.createLinearGradient(0, 0, Math.max(1, line.value * w), 0);
  fill.addColorStop(0, inks[0]); fill.addColorStop(1, inks[1]);
  const mid = h * 0.56, up = h * 0.52, down = h * 0.36;
  const bars = (from, to, style, glow) => {
    ctx.fillStyle = style; ctx.shadowColor = glow || 'transparent'; ctx.shadowBlur = glow ? 9 : 0;
    ctx.beginPath();
    for (let i = from; i < to; i++) {
      const near = Math.abs(i / count - line.value), rise = Math.min(1, Math.max(0, line.grown * 2.2 - near * 1.2));
      const v = line.shape ? line.shape[Math.min(POINTS - 1, Math.floor((i / count) * POINTS))] * (1 - (1 - rise) ** 3) : 0;
      const t = Math.max(1.4, v * up), b = Math.max(1.4, v * down);
      ctx.roundRect(i * pitch + 0.8, mid - t, 2.9, t + b, 1.45);
    }
    ctx.fill();
  };
  const at = Math.floor(head), hover = line.over === null ? at : Math.floor(line.over * count);
  bars(0, at, fill, inks[0]);
  if (hover > at) bars(at, hover, 'rgb(255 255 255 / .62)');
  bars(Math.max(at, hover), count, 'rgb(255 255 255 / .27)');
  ctx.shadowColor = inks[1]; ctx.shadowBlur = 12; ctx.fillStyle = '#fff';                 // the head: a bar of light, always a little taller than the song around it
  ctx.beginPath(); ctx.roundRect(line.value * (w - 4), mid - up * 0.96, 3.6, up * 0.96 + down * 0.96, 1.8); ctx.fill();
}
