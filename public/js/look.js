/**
 * What the main window is made of and what moves in it: the glass baked onto its slabs, bowls and
 * player bar, the ink behind them, and the colours everything takes from the playing cover.
 */
import { $, $$, h, icon } from './util.js';
import { run, stop, running, reducedMotion } from './loop.js';
import { glass, unglass, regrip, setPalette, MODE } from './glass.js';
import { inkRoom } from './ink.js';
import { inkOf, paletteFromImage } from './palette.js';
import { artUrl, thumbUrl } from './art.js';
import { current, player, upNext } from './player.js';
import { parseLyrics } from './lyrics.js';
import { slide } from './fx.js';
import { inkWave } from './wave.js';

const SILVER = { a: [150, 156, 170], b: [196, 202, 214], c: [70, 74, 84] };
let room = null;

/** The player bar: a low bar that swells around the cover at its left, the buttons in its middle and the volume at its right. */
function barShape(w, h) {
  const neck = 46;
  return [
    [w / 2, h * 0.585, w / 2, h * 0.375, h * 0.36, 0, neck],
    [70, h / 2, 68, h / 2 - 1, 36, 0, neck],
    [w / 2, h * 0.37, 176, h * 0.36, h * 0.36, 0, neck],
    [w - 128, h * 0.56, 128, h * 0.42, h * 0.42, 0, neck],
    [70, h / 2, 46, 46, 18, 1, 0],                              // the cover's pocket
    [w / 2, 37, 150, 35, 35, 2, 0],                             // the recess the bowls sit in
  ];
}
const pocket = (w, h) => [[w / 2, h / 2, w / 2, h / 2, w * 0.11], [w / 2, h / 2, w * 0.445, h * 0.445, w * 0.08, 1]];

export function initLook() {
  const slabs = [['.sidebar', 0.46], ['.main', 0.23], ['.rail', 0.42]].map(([sel, dim]) => ({ el: $(sel), radius: 34, dim }));
  room = inkRoom($('#ink'), () => [...slabs, { el: $('#playbar'), radius: 40, dim: 0.34, trim: [0.23, 0.05] }]);
  for (const { el } of slabs) glass(el, { radius: 34, rim: 13, body: 0.2, bleed: 36 });
  glass($('#playbar'), { shape: barShape, rim: 19, body: 0.46, bleed: 40, pour: true });
  for (const el of [$('#hero-art'), $('.np-art-wrap')]) glass(el, { rim: 17, body: 0.5, bleed: 30, shape: pocket });
  glass($('.search'), { radius: 22, rim: 8, body: 0.2, bleed: 14 });
  for (const el of $$('.hero-actions .pill')) glass(el, { radius: 23, rim: 8, body: 0.25, bleed: 16, hot: true });
  for (const el of $$('.playbar .bowl')) glass(el, { mode: MODE.bowl, hot: true, bleed: 20 });
  for (const el of ['#context-menu', '#modal-card']) glass($(el), { radius: el === '#modal-card' ? 40 : 24, rim: 11, body: 0.12, bleed: 24 });
  for (const pill of $$('.glider')) glass(pill, { radius: 19, rim: 9, body: 0.4, glow: 0.45, bleed: 14 });

  // What comes and goes gets its glass as it arrives: toasts, the equaliser in its dialog; a menu and a dialog keep theirs.
  const arrivals = new MutationObserver((records) => {
    for (const r of records) {
      regrip(r.target);
      for (const n of r.addedNodes) for (const el of n.matches?.('.toast') ? [n] : n.querySelectorAll?.('.eq-panel') || []) glass(el, { radius: el.matches('.toast') ? 22 : 32, rim: 9, body: 0.12, bleed: 18 });
      for (const n of r.removedNodes) if (n.nodeType === 1 && !n.matches('.glass-bake')) unglass(n);
    }
  });
  for (const sel of ['#toasts', '#context-menu', '#modal-card']) arrivals.observe($(sel), { childList: true });

  const observer = new ResizeObserver(() => room.measure());
  for (const { el } of slabs) observer.observe(el);
  wireTorch();
  wirePeek();
  document.body.classList.add('is-opening');
  setTimeout(() => document.body.classList.remove('is-opening'), 1100);
}

/**
 * The lyrics view's way into the room: it borrows the ink for its own glass, and the window's
 * slabs fade out of the way while it is open (away: 0 to 1).
 */
export const stage = {
  take(slabs) { room.under(slabs); },
  give() { room.under(null); },
  clear(away) { for (const el of [$('.app'), $('#playbar')]) { el.style.opacity = away ? (1 - away).toFixed(2) : ''; el.style.visibility = away === 1 ? 'hidden' : ''; } },
};

/* ------------------------------------------------------------- colours --- */

const shown = { art: undefined, set: null, at: 0 };

function dress(p) {
  const root = document.documentElement.style;
  for (const name of ['a', 'b', 'ink-a', 'ink-b']) root.setProperty('--' + name, p[name].map(Math.round).join(' '));
  inkWave();
}

/** A new playing track: its cover is dissolved into the room, and its colours run through everything. */
export async function retune(track) {
  const art = track?.art || null;
  if (shown.art === art || !room) return;
  const first = shown.art === undefined, rushed = performance.now() - shown.at < 1600;
  shown.art = art; shown.at = performance.now();
  if (rushed) { await new Promise((done) => setTimeout(done, 420)); if (shown.art !== art) return; }       // skipping through songs: the room waits for the one you stop at
  let image = null;
  if (art) { image = new Image(); image.src = artUrl(art); try { await image.decode(); } catch { image = null; } }
  if (shown.art !== art) return;                                // another track took over meanwhile
  const p = image ? paletteFromImage(image) : SILVER;
  const next = { a: p.a, b: p.b, 'ink-a': inkOf(p.a, 1.35, 138), 'ink-b': inkOf(p.b, 0.75) };
  const box = $('#pb-art').getBoundingClientRect(), from = first ? null : [box.left + box.width / 2, box.top + box.height / 2];
  setPalette(p, from && { x: from[0], y: from[1] });
  room.pour(image, p, from);
  const old = shown.set;
  shown.set = next;
  if (!old || reducedMotion()) { dress(next); return; }
  const began = performance.now();
  run('dress', 3, (now) => {                                   // few steps on purpose: each one repaints every tinted thing in the window, and the pour covers them
    const t = Math.min(1, (now - began) / 900), k = t * t * (3 - 2 * t);
    dress(Object.fromEntries(Object.keys(next).map((name) => [name, next[name].map((v, i) => old[name][i] + (v - old[name][i]) * k)])));
    return t < 1;
  });
}

/** Music started or stopped, or the window came forward or went back: the ink drifts only while you are there to see it. */
export function breathe(level) {
  const on = !player.audio.paused && document.hasFocus();
  if (on === running('ink-drift')) return;
  room?.drift(on, level);
}

/* ------------------------------------------------------- the playing row --- */

let bar = null;
/** Lays the glass bar under the playing row, `top` pixels down the list: poured there from the last one, or simply there in a new list. */
export function placeBar(top, height) {
  const holder = $('#tracklist .vlist');
  if (top === null || !holder) { bar?.remove(); return; }
  if (!bar) { bar = h('div.now-bar'); glass(bar, { radius: 18, rim: 10, body: 0.36, glow: 0.3, bleed: 20 }); }
  const fresh = bar.parentNode !== holder;
  if (fresh) holder.prepend(bar);
  slide('now-bar', bar, [0, top, 0, top + height], { jump: fresh, keepWidth: true });
}
export const fillBar = (ratio) => bar?.style.setProperty('--p', (ratio * 100).toFixed(2) + '%');

/** The little bars on the playing row: a few small steps a second, from the sound itself. */
export function stepBars(levels) {
  const bars = $('#tracklist .row.is-current .eq')?.children;
  if (bars) for (let i = 0; i < 3; i++) bars[i].style.transform = `scaleY(${(0.24 + 0.76 * levels[i]).toFixed(2)})`;
}

/* ---------------------------------------------------- light at the pointer --- */

function wireTorch() {
  const torch = $('#torch'), s = { x: 0, y: 0, tx: 0, ty: 0, o: 0, to: 0 };
  const step = () => {
    s.x += (s.tx - s.x) * 0.2; s.y += (s.ty - s.y) * 0.2; s.o += (s.to - s.o) * 0.12;
    torch.style.transform = `translate3d(${s.x.toFixed(1)}px, ${s.y.toFixed(1)}px, 0)`;
    torch.style.opacity = s.o.toFixed(2);
    return Math.abs(s.tx - s.x) + Math.abs(s.ty - s.y) > 0.6 || Math.abs(s.to - s.o) > 0.01;
  };
  const go = () => { if (!running('torch')) run('torch', 30, step, { motion: true }); };
  document.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch') return;
    if (s.o < 0.02) { s.x = event.clientX; s.y = event.clientY; }
    s.tx = event.clientX; s.ty = event.clientY; s.to = 1; go();
  }, { passive: true });
  document.documentElement.addEventListener('pointerleave', () => { s.to = 0; go(); });
}

/* ------------------------------------------------------- what plays next --- */

function wirePeek() {
  let peek = null, wait = 0;
  const hide = () => { clearTimeout(wait); peek?.remove(); peek = null; };
  const button = $('#btn-next');
  button.addEventListener('pointerenter', () => {
    wait = setTimeout(() => {
      const track = upNext()[0];
      if (!track) return;
      const box = button.getBoundingClientRect();
      peek = h('div.peek', null, h('img', { src: thumbUrl(track.art) || 'icon-192.png', alt: '' }), h('div', null, h('span', null, 'Next'), h('b', null, track.title)));
      peek.style.left = box.left + box.width / 2 - 125 + 'px';
      peek.style.bottom = window.innerHeight - box.top + 14 + 'px';
      document.body.append(peek);
    }, 260);
  });
  button.addEventListener('pointerleave', hide);
  button.addEventListener('click', hide);
}

/* ----------------------------------------------------- the line being sung --- */

const song = { id: null, lines: [], at: -2, lit: -1 };

/** Follows the playing track's lyrics, if it has any here, a few times a second while it plays. */
export async function followLine() {
  const track = current(), el = $('#np-line');
  if (song.id !== (track?.id || null)) {
    Object.assign(song, { id: track?.id || null, lines: [], at: -2 });
    el.hidden = true;
    if (!track) return;
    const id = track.id;
    let lines = [];
    try { const r = await fetch('/api/lyrics/' + id); if (r.ok) lines = parseLyrics(await r.text()); } catch { /* none, or not readable */ }
    if (song.id !== id) return;
    song.lines = lines;
  }
  if (!song.lines.length || player.audio.paused) { stop('now-line'); if (song.lines.length) lineStep(); return; }
  if (!running('now-line')) run('now-line', 12, lineStep);
}

function lineStep() {
  const t = player.audio.currentTime + 0.1, L = song.lines, el = $('#np-line');
  if (!L.length) return false;
  let i = -1;
  while (i + 1 < L.length && L[i + 1].t <= t) i++;
  if (i >= 0 && L[i + 1] && t > L[i].e + 1.2 && L[i + 1].t - t < 2.5) i++;       // a wait: show what is coming
  if (i !== song.at) {
    song.at = i; song.lit = -1;
    el.hidden = i < 0;
    if (i >= 0) el.replaceChildren(...L[i].words.flatMap((w) => [h('span', null, w.text), ' ']));
  }
  if (i < 0) return true;
  let lit = -1;
  while (lit + 1 < L[i].words.length && L[i].words[lit + 1].t <= t) lit++;
  if (lit !== song.lit) { song.lit = lit; [...el.children].forEach((span, k) => span.classList.toggle('on', k <= lit)); }
  return true;
}
