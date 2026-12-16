/**
 * The sound, under the cover: one smooth skin of ink, bass in the middle and the highs running out
 * to both sides, with its reflection below. Thirty small drawings a second, and none at all while
 * the music is paused or the panel is hidden.
 */
import { $ } from './util.js';
import { run, running } from './loop.js';
import { getAnalyser, player } from './player.js';
import { store } from './store.js';
import { stepBars } from './look.js';

const BANDS = 22;
const levels = new Float32Array(BANDS);
let bins = null, size = { w: 0, h: 0 }, canvas = null, beat = 0;

export function startVisualizer(el) {
  canvas = el;
  new ResizeObserver(([entry]) => { size = { w: entry.contentRect.width, h: entry.contentRect.height }; }).observe(canvas);
}

/** Call when the music starts: it runs until the sound has died away after a pause. */
export function feel() { if (!running('viz')) run('viz', 30, step); }

function step() {
  const analyser = getAnalyser(), live = analyser && !player.audio.paused;
  if (live) {
    if (bins?.length !== analyser.frequencyBinCount) bins = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(bins);
  }
  const usable = bins ? bins.length * 0.66 : 0;
  let energy = 0;
  for (let i = 0; i < BANDS; i++) {
    let v = 0;
    if (live) {                                                // bands widen toward the highs, or the bass would own them all
      const from = Math.floor(usable * (i / BANDS) ** 1.9), to = Math.max(from + 1, Math.floor(usable * ((i + 1) / BANDS) ** 1.9));
      for (let k = from; k < to; k++) v = Math.max(v, bins[k]);
      v = Math.min(1, (v / 255) ** 1.4 * (0.8 + 0.75 * (i / BANDS)));
    }
    levels[i] += (v - levels[i]) * (v > levels[i] ? 0.62 : 0.2);
    energy += levels[i];
  }
  if (++beat % 4 === 0) stepBars([levels[1], levels[6], levels[13]]);
  const { w, h } = size;
  if (w && store.settings.viz !== false) draw(w, h, energy);
  return live || energy > 0.05;
}

function draw(w, h, energy) {
  const px = Math.min(2, window.devicePixelRatio || 1), ctx = canvas.getContext('2d');
  if (canvas.width !== Math.round(w * px) || canvas.height !== Math.round(h * px)) { canvas.width = Math.round(w * px); canvas.height = Math.round(h * px); }
  ctx.setTransform(px, 0, 0, px, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (energy < 0.05) return;
  const css = getComputedStyle(document.documentElement), a = css.getPropertyValue('--ink-a').trim(), b = css.getPropertyValue('--ink-b').trim();
  const base = h * 0.72, gap = w / (BANDS * 2 - 2);
  const skin = (reach) => {
    const y = (i) => base - reach * levels[Math.abs(i - BANDS + 1)] * Math.sin(Math.PI * Math.min(1, (Math.min(i, BANDS * 2 - 2 - i) + 0.6) / 6) / 2);       // it thins to nothing at both ends
    ctx.beginPath(); ctx.moveTo(0, base);
    for (let i = 0; i < BANDS * 2 - 2; i++) ctx.quadraticCurveTo(i * gap, y(i), (i + 0.5) * gap, (y(i) + y(i + 1)) / 2);
    ctx.lineTo(w, base);
  };
  const fill = ctx.createLinearGradient(0, 0, 0, base);
  fill.addColorStop(0, `rgb(${b} / .95)`); fill.addColorStop(1, `rgb(${a} / .16)`);
  skin(base * 0.96); ctx.fillStyle = fill; ctx.fill();
  ctx.strokeStyle = `rgb(${b})`; ctx.lineWidth = 1.6; ctx.lineJoin = 'round'; ctx.stroke();
  skin(-h * 0.24); ctx.fillStyle = `rgb(${a} / .22)`; ctx.fill();
}
