/**
 * The full-screen lyrics view: the song's words, large, one line in focus.
 *
 * The line being sung sits at the anchor, sharp and full size; lines before and after fall away
 * in size, brightness and focus, like words at different depths in glass. Inside the line, light
 * wipes across each word as it is sung and the word lifts a little while it is held. When the
 * line changes, every line moves on a spring, each a moment after the one above it.
 *
 * Everything that moves is stepped by the scheduler from the song's clock, never by a CSS
 * animation, and it stops when the music pauses and the lines have come to rest.
 */
import { run, running, reducedMotion } from './loop.js';
import { glass, setPalette, MODE } from './glass.js';
import { paletteFromImage } from './palette.js';

/* ----------------------------------------------------------------- words --- */

const stamp = (m, s) => Number(m) * 60 + Number(s);
const syllables = (word) => Math.max(1, (word.toLowerCase().match(/[aeiouy]+/g) || []).length);

/**
 * Reads lyrics from LRC text (plain, or "enhanced" with a <mm:ss.xx> time before each word) or
 * from JSON ({ lines: [{ t, text, words: [[start, end, text], ...] }] }). A line without word
 * times gets them spread across it by syllable count, so every lyric moves word by word.
 * @returns {{t: number, e: number, text: string, words: {t: number, e: number, text: string}[]}[]}
 */
export function parseLyrics(source) {
  let lines = [];
  if (source.trim().startsWith('{')) {
    lines = JSON.parse(source).lines.map((l) => ({ t: l.t, e: l.e, text: l.text, words: (l.words || []).map(([t, e, text]) => ({ t, e, text })) }));
  } else {
    for (const raw of source.split(/\r?\n/)) {
      const tags = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
      const body = raw.replace(/\[[^\]]*\]/g, '').trim();
      if (!tags.length || !body) continue;
      const words = [];
      for (const m of body.matchAll(/<(\d+):(\d+(?:\.\d+)?)>\s*([^<]*)/g)) {
        const t = stamp(m[1], m[2]);
        if (words.length) words[words.length - 1].e = t;
        if (m[3].trim()) words.push({ t, e: t + 0.4, text: m[3].trim() });       // a closing stamp carries no word
      }
      const text = words.length ? words.map((w) => w.text).join(' ') : body;
      for (const tag of tags) lines.push({ t: stamp(tag[1], tag[2]), text, words: words.map((w) => ({ ...w })) });
    }
    lines.sort((a, b) => a.t - b.t);
  }
  lines.forEach((line, i) => {
    const next = lines[i + 1];
    if (!line.words.length) {
      const parts = line.text.split(/\s+/);
      const weights = parts.map(syllables);
      const total = weights.reduce((a, b) => a + b, 0);
      const span = Math.min(next ? next.t - line.t : 6, total * 0.34 + 0.4) * 0.94;
      let at = line.t;
      line.words = parts.map((text, k) => { const d = (span * weights[k]) / total; const w = { t: at, e: at + d, text }; at += d; return w; });
    }
    line.e = line.e ?? Math.min(line.words[line.words.length - 1].e, next ? next.t : Infinity);
  });
  return lines;
}

/* ------------------------------------------------------------------ view --- */

const NEAR = 6;                // lines this far either side of the one in focus are drawn
const LOOK = [1, 0.36, 0.22, 0.13, 0.07, 0.03, 0];     // brightness by distance from the line in focus
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

let view = null;
let dressed = null;            // settles once the view's stylesheet and typeface are loaded: lines measured before that are the wrong height

/**
 * Opens the view over the whole window.
 * @param {object} source  what is playing, as the view needs it:
 *   track() -> { id, title, artist, cover }, time(), duration(), playing(), seek(seconds),
 *   lyrics(track) -> Promise of LRC or JSON text (or null); optionally toggle(), prev(), next()
 *   (the three bowls appear if they are given) and level() -> 0..1, how hard the bass is hitting;
 *   fullscreen (default true: also ask the window to go full screen), palette (default true:
 *   retune the glass to the cover)
 */
export function openLyrics(source) {
  if (view) return;
  dressed ||= new Promise((done) => {
    const sheet = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: 'lyrics.css' });
    sheet.onload = sheet.onerror = () => document.fonts.load('800 40px Montserrat').then(done, done);
    document.head.append(sheet);
  });
  const el = document.createElement('div');
  el.className = 'lyrics';
  el.innerHTML = `
    <div class="ly-room"></div><canvas class="ly-wash" width="96" height="96"></canvas><div class="ly-veil"></div>
    <div class="ly-brand"><svg viewBox="0 0 40 48"><path d="M28 6v24.5a10.5 10.5 0 0 1-17.6 7.700"/><circle cx="10.800" cy="37" r="5.500"/></svg><span>Jusic</span></div>
    <aside class="ly-side">
      <div class="ly-cover"><img alt=""></div>
      <div class="ly-title"></div><div class="ly-artist"></div>
      <div class="ly-seek"><i></i></div><div class="ly-times"><span>0:00</span><span>0:00</span></div>
      <div class="ly-bowls">
        <button class="ly-bowl" data-do="prev" title="Previous"><svg viewBox="0 0 24 24"><path d="M6 5h2.400v14H6zM19 5.600v12.800a.8.8 0 0 1-1.200.7L8.400 12l9.400-7.100a.8.8 0 0 1 1.200.7Z"/></svg></button>
        <button class="ly-bowl ly-bowl--play" data-do="toggle" title="Play or pause"><svg viewBox="0 0 24 24"><path/></svg></button>
        <button class="ly-bowl" data-do="next" title="Next"><svg viewBox="0 0 24 24"><path d="M15.600 5H18v14h-2.400zM5 5.600v12.800a.8.8 0 0 0 1.200.7L15.600 12 6.200 4.900a.8.8 0 0 0-1.200.7Z"/></svg></button>
      </div>
    </aside>
    <main class="ly-stage"><div class="ly-light"></div><div class="ly-dots"><i></i><i></i><i></i></div><div class="ly-lines"></div><div class="ly-empty"></div></main>
    <button class="ly-close" title="Close (Esc)"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>`;
  document.body.append(el);
  const q = (sel) => el.querySelector(sel);
  view = {
    el, source, q, lines: [], trackId: undefined, active: -2, focus: 0, last: performance.now(), opened: performance.now(),
    light: { x: 0, y: 0, vx: 0, vy: 0, on: 0, beat: 0 }, shown: -1, clock: '', idle: 0, drift: 0, state: null,
  };
  view.els = { side: q('.ly-side'), wash: q('.ly-wash'), light: q('.ly-light'), dots: q('.ly-dots'), beads: [...q('.ly-dots').children], glyph: q('.ly-bowl--play path'), seek: q('.ly-seek i'), times: [...q('.ly-times').children] };
  glass(q('.ly-room'), { mode: MODE.room, bleed: 0 });
  glass(q('.ly-cover'), { rim: 22, body: 0.6, bleed: 40, shape: (w, h) => [[w / 2, h / 2, w / 2, h / 2, w * 0.1], [w / 2, h / 2, w * 0.445, h * 0.445, w * 0.07, 1]] });

  if (source.toggle) for (const bowl of el.querySelectorAll('.ly-bowl')) glass(bowl, { mode: MODE.bowl, hot: true, bleed: 34 });
  else q('.ly-bowls').remove();
  el.addEventListener('click', (event) => {
    const bowl = event.target.closest('.ly-bowl');
    if (bowl) { source[bowl.dataset.do](); kick(); }
    const bar = event.target.closest('.ly-seek');
    if (bar) { const box = bar.getBoundingClientRect(); source.seek(((event.clientX - box.left) / box.width) * source.duration()); kick(); }
  });
  q('.ly-close').addEventListener('click', closeLyrics);
  q('.ly-lines').addEventListener('click', (event) => {
    const line = event.target.closest('.ly-line');
    if (line) { source.seek(view.lines[Number(line.dataset.i)].t); kick(); }
  });
  el.addEventListener('pointermove', () => {                  // the close button and the pointer hide when left alone
    el.classList.remove('is-idle');
    clearTimeout(view.idle);
    view.idle = setTimeout(() => el.classList.add('is-idle'), 2600);
  });
  view.onKey = (event) => { if (event.key === 'Escape') { event.stopPropagation(); closeLyrics(); } };
  view.onFull = () => { if (!document.fullscreenElement && view && view.wentFull) closeLyrics(); };
  view.onSize = () => { if (view) { clearTimeout(view.settle); view.settle = setTimeout(() => { layout(); kick(); }, 150); } };
  document.fonts.addEventListener('loadingdone', view.onSize);  // a face that arrives late changes every line's height
  window.addEventListener('keydown', view.onKey, true);
  document.addEventListener('fullscreenchange', view.onFull);
  window.addEventListener('resize', view.onSize);
  if (source.fullscreen !== false && document.documentElement.requestFullscreen) {
    document.documentElement.requestFullscreen().then(() => { view.wentFull = true; }, () => {});
  }
  kick();
}

export function closeLyrics() {
  if (!view) return;
  const v = view;
  view = null;
  window.removeEventListener('keydown', v.onKey, true);
  document.removeEventListener('fullscreenchange', v.onFull);
  window.removeEventListener('resize', v.onSize);
  document.fonts.removeEventListener('loadingdone', v.onSize);
  clearTimeout(v.idle); clearTimeout(v.settle);
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  const from = performance.now();
  run('lyrics-out', 30, (now) => {                             // fade away, then leave
    const t = Math.min(1, (now - from) / 260);
    v.el.style.opacity = 1 - t;
    if (t === 1) { v.el.remove(); return false; }
  });
}

export const lyricsOpen = () => Boolean(view);
/** Call when the song starts, stops, jumps or changes, so a view that has come to rest wakes up. */
export function kick() { if (view && !running('lyrics')) run('lyrics', 60, frame); }

/** A new track: its name, its cover and colours, and its words. */
async function load(track) {
  const v = view;
  v.trackId = track ? track.id : null;
  v.lines = []; v.active = -2; v.leaving = null;
  v.light.on = 0; v.light.css = ''; v.els.light.style.cssText = 'opacity: 0';
  v.dots = false; v.els.dots.classList.remove('is-on');
  v.q('.ly-lines').replaceChildren();
  v.q('.ly-title').textContent = track ? track.title : '';
  v.q('.ly-artist').textContent = track ? track.artist : '';
  v.q('.ly-empty').textContent = '';
  if (!track) return;
  if (track.cover) {
    const image = new Image();
    image.src = track.cover;
    image.decode().then(() => {
      if (view !== v || v.trackId !== track.id) return;
      v.q('.ly-cover img').src = track.cover;
      // The cover as light: blurred small, kept only where it is bright, at the full strength of its own
      // colour, and stretched over the window (no blend mode needed: where the cover is dark, nothing is drawn).
      const ctx = v.q('.ly-wash').getContext('2d', { willReadFrequently: true });
      ctx.clearRect(0, 0, 96, 96);
      ctx.filter = 'blur(5px) saturate(2.4) contrast(1.35)';
      ctx.drawImage(image, -14, -14, 124, 124);
      const px = ctx.getImageData(0, 0, 96, 96);
      for (let i = 0; i < px.data.length; i += 4) {
        const peak = Math.max(px.data[i], px.data[i + 1], px.data[i + 2]) || 1;
        for (let c = 0; c < 3; c++) px.data[i + c] += ((px.data[i + c] / peak) * 255 - px.data[i + c]) * 0.55;   // most of the way to full strength: rich, not neon
        px.data[i + 3] = Math.min(255, peak);
      }
      ctx.putImageData(px, 0, 0);
      const p = paletteFromImage(image);
      v.el.style.setProperty('--ly-a', p.a.join(' '));
      v.el.style.setProperty('--ly-b', p.b.join(' '));
      if (v.source.palette !== false) { const box = v.q('.ly-cover').getBoundingClientRect(); setPalette(p, { x: box.left + box.width / 2, y: box.top + box.height / 2 }); }
    }, () => {});
  }
  const text = await v.source.lyrics(track).catch(() => null);
  if (view !== v || v.trackId !== track.id) return;
  if (!text) {
    v.q('.ly-empty').innerHTML = `<b>${esc(track.title)}</b><span>${esc(track.artist)}</span><em>No lyrics for this song yet</em>`;
    return;
  }
  v.lines = parseLyrics(text);
  v.q('.ly-lines').innerHTML = v.lines.map((line, i) =>
    `<p class="ly-line" data-i="${i}">${line.words.map((w) => `<span class="w" data-w="${esc(w.text)}">${esc(w.text)}</span>`).join(' ')}</p>`).join('');
  v.lines.forEach((line, i) => {
    line.el = v.q('.ly-lines').children[i];
    line.spans = [...line.el.children];
    line.y = 0; line.v = 0; line.o = 0; line.s = 0.94; line.wake = 0; line.d = 99;
  });
  await dressed;
  if (view !== v || v.trackId !== track.id) return;
  layout();
  for (const line of v.lines) line.y = 1e5;                   // "not placed yet": the first focus sets them below, to rise in
  kick();
}

/** Measures every line once (and again after a resize). Nothing is measured while things move. */
function layout() {
  const v = view;
  if (!v || !v.lines.length) return;
  v.height = v.q('.ly-stage').clientHeight;
  v.anchor = v.height * 0.315;                                 // the line being sung sits level with the middle of the cover
  v.em = parseFloat(getComputedStyle(v.q('.ly-lines')).fontSize);
  let top = 0;
  for (const line of v.lines) {
    line.top = top; line.h = line.el.offsetHeight;
    line.at = line.spans.map((s) => [s.offsetLeft, s.offsetWidth, s.offsetTop + s.offsetHeight / 2]);
    top += line.h + v.em * 0.7;
  }
  v.active = -2;                                               // re-place everything on the next frame
}

/** A line that is no longer being sung goes back to plain text. */
function plain(line) {
  line.lit = false;
  line.el.classList.remove('is-active');
  line.el.style.removeProperty('--glow');
  line.glow = line.glowCss = undefined;
  line.spans.forEach((span, k) => { span.style.cssText = ''; line.words[k].p = line.words[k].heat = line.words[k].rise = undefined; });
}

/** The line in focus changed: every line gets a new place, brightness and depth of focus. */
function focus(index, now) {
  const v = view, L = v.lines;
  const f = Math.max(0, index);
  const first = L[0].y === 1e5;
  if (v.leaving) { plain(v.leaving); v.leaving = null; }
  if (v.active >= 0 && v.active !== index && L[v.active].lit && Math.abs(v.active - index) === 1) { v.leaving = L[v.active]; v.leftAt = now; }
  L.forEach((line, i) => {
    const d = Math.abs(i - f);
    line.from = first ? v.anchor + line.top - L[f].top + 90 + 26 * Math.max(0, i - f) : (line.target ?? line.y);
    line.target = v.anchor + line.top - L[f].top;
    if (first) { line.y = line.from; line.o = 0; }
    else if (d > NEAR + 2 && (line.o > 0 || line.y !== line.target)) {      // out of range (after a jump): gone at once, and parked
      line.y = line.target; line.v = 0; line.o = 0; line.css = 'opacity: 0';
      line.el.style.cssText = line.css;
    }
    line.wake = now + (reducedMotion() ? 0 : Math.max(0, Math.min(i - f + 1, 5)) * 26 + (first ? 120 : 0));   // each a moment after the one above
    // The line being sung is at full brightness; before the first line is sung it waits at the brightness of a neighbour.
    line.want = i === index ? 1 : (d === 0 ? LOOK[1] : LOOK[Math.min(d, LOOK.length - 1)]) * (i < f ? 0.8 : 1);
    line.size = i === index ? 1 : 0.94;
    const depth = i === index ? 0 : Math.min(4, Math.max(1, d));
    if (line.d !== depth) { line.d = depth; line.el.dataset.d = depth; }
    if (i === index) line.el.classList.add('is-active');
    else if (line.lit && line !== v.leaving) plain(line);
  });
  v.active = index; v.focus = f;
}

const unit = (n) => Math.min(1, Math.max(0, n));

function frame(now) {
  const v = view;
  if (!v) return false;
  const dt = Math.min(0.05, (now - v.last) / 1000);
  v.last = now;
  const E = v.els, still = reducedMotion();

  // The entrance: the room fades up and the cover settles into place.
  const fade = Math.min(1, (now - v.opened) / 520);
  if (v.shown !== fade) {
    v.shown = fade;
    const ease = 1 - (1 - fade) ** 3;
    v.el.style.opacity = Math.min(1, fade * 1.6);
    E.side.style.transform = fade < 1 && !still ? `translate3d(0, ${((1 - ease) * 26).toFixed(1)}px, 0) scale(${(0.965 + 0.035 * ease).toFixed(4)})` : '';
  }
  const isPlaying = v.source.playing();
  if (isPlaying !== v.state) {                                // the middle bowl shows what pressing it would do
    v.state = isPlaying;
    if (E.glyph) E.glyph.setAttribute('d', isPlaying ? 'M7 4.500h3.600v15H7zM13.400 4.500H17v15h-3.600z' : 'M8 5.100v13.800a1 1 0 0 0 1.500.9l11.200-6.900a1 1 0 0 0 0-1.800L9.500 4.300A1 1 0 0 0 8 5.100Z');
  }
  // The field of colour behind everything turns very slowly: eight small steps a second, each too small to see.
  if (isPlaying && !still && now - v.drift > 125) {
    v.drift = now;
    E.wash.style.transform = `rotate(${(Math.sin(now / 47000) * 9).toFixed(3)}deg) scale(${(1.08 + Math.sin(now / 31000) * 0.05).toFixed(4)})`;
  }
  const track = v.source.track();
  if ((track ? track.id : null) !== v.trackId) load(track);
  const t = v.source.time() + 0.05;
  const L = v.lines;
  let moving = fade < 1;

  if (L.length && L[0].top !== undefined) {
    let i = -1;
    for (let k = 0; k < L.length && L[k].t <= t; k++) i = k;
    if (L[i + 1] && L[i + 1].t - t < 0.28 && (i < 0 || t >= L[i].e)) i++;
    if (i !== v.active) focus(i, now);
    const line = i >= 0 ? L[i] : null;

    // The line just sung lets go of its light over a third of a second, then is plain text again.
    if (v.leaving) {
      const k = (now - v.leftAt) / 320;
      if (k >= 1) { plain(v.leaving); v.leaving = null; }
      else { v.leaving.el.style.setProperty('--glow', (1 - k).toFixed(2)); moving = true; }
    }

    // Inside the line in focus: light wipes across each word as it is sung, the word lifts while it is held (a long
    // note a little more), and once sung it cools from white to the cover's colour.
    let lx = line ? line.at[0][0] : 0, ly = v.anchor + (line ? line.h / 2 : 0), lit = 0;
    const soft = v.em * 0.22;
    if (line) {
      line.lit = true;
      // Sung and waiting: once the line is finished and the wait is long, its light settles down.
      const calm = t > line.e + 0.3 && (!L[i + 1] || L[i + 1].t - line.e > 1.5) ? 0.3 : 1;
      if (line !== v.leaving) {
        line.glow = (line.glow ?? 1) + (calm - (line.glow ?? 1)) * Math.min(1, dt * 4);
        const glowNow = line.glow.toFixed(2);
        if (glowNow !== line.glowCss) { line.glowCss = glowNow; line.el.style.setProperty('--glow', glowNow); }
      }
      for (let k = 0; k < line.words.length; k++) {
        const w = line.words[k];
        const p = t <= w.t ? 0 : t >= w.e ? 1 : (t - w.t) / (w.e - w.t);
        const [x, width, mid] = line.at[k];
        if (p > 0) { lx = x + width * p; ly = v.anchor + mid; }
        if (p > 0 && p < 1) lit = 1;
        const heat = p < 1 ? 1 : Math.round(unit(1 - (t - w.e) / 1.4) * 20) / 20;
        if (p === w.p && heat === w.heat && (p === 0 || t - w.t > 0.34)) continue;
        const style = line.spans[k].style;
        const rise = still ? 0 : 1 - (1 - unit((t - w.t) / 0.32)) ** 3;
        if (p !== w.p || rise !== w.rise) {
          w.p = p; w.rise = rise;
          style.setProperty('--x', (-soft + p * (width + 2 * soft)).toFixed(1) + 'px');
          style.setProperty('--lift', rise.toFixed(3));
          if (w.e - w.t >= 0.9) style.setProperty('--swell', still ? 0 : Math.sin(p * Math.PI).toFixed(3));
        }
        if (heat !== w.heat) { w.heat = heat; style.setProperty('--heat', heat); }
      }
      if (t > line.e) lit = 0;
    }

    // A pool of light follows the wipe, and swells for a moment on a strong bass hit (the only thing here that
    // answers the sound itself).
    const g = v.light;
    if (g.on < 0.02 || still) { g.x = lx; g.y = ly; g.vx = g.vy = 0; }
    else {
      g.vx += ((lx - g.x) * 60 - g.vx * 15) * dt; g.x += g.vx * dt;
      g.vy += ((ly - g.y) * 90 - g.vy * 18) * dt; g.y += g.vy * dt;
    }
    g.on += ((line ? 0.5 + 0.5 * lit : 0) - g.on) * Math.min(1, dt * 5);
    const hit = v.source.level && !still ? v.source.level() : 0;
    g.beat = hit > g.beat ? g.beat + (hit - g.beat) * Math.min(1, dt * 30) : g.beat * Math.max(0, 1 - dt * 4);
    const glow = `transform: translate3d(${g.x.toFixed(1)}px, ${g.y.toFixed(1)}px, 0) scale(${(1 + g.beat * 0.16).toFixed(2)}); opacity: ${Math.min(1, g.on * (1 + g.beat * 0.5)).toFixed(2)}`;
    if (glow !== g.css) { g.css = glow; E.light.style.cssText = glow; moving = true; }

    // A long wait before the next line: three beads fill, then give way to it.
    const next = L[i + 1];
    const from = line ? line.e : 0;
    const wait = next ? next.t - from : 0;
    const showDots = Boolean(next) && wait > 4.5 && t > from + 0.5 && t < next.t - 0.35;
    if (showDots !== v.dots) {
      v.dots = showDots;
      E.dots.classList.toggle('is-on', showDots);
      E.dots.style.transform = `translate3d(0, ${(v.anchor + (line ? line.h + v.em * 0.24 : 0)).toFixed(0)}px, 0)`;
    }
    if (showDots) {
      const p = (t - from - 0.5) / (wait - 0.85);
      E.beads.forEach((bead, k) => { const o = (0.22 + 0.78 * unit(p * 3 - k)).toFixed(2); if (bead.o !== o) { bead.o = o; bead.style.opacity = o; } });
    }

    // Every line rides a spring to its place, and fades as it nears the top or bottom of the stage.
    const push = showDots ? v.em * 0.34 : 0;                   // room for the beads
    for (let k = Math.max(0, v.focus - NEAR - 2); k < Math.min(L.length, v.focus + NEAR + 3); k++) {
      const s = L[k];
      const target = (now < s.wake ? s.from : s.target) + (k > v.focus - (line ? 0 : 1) ? push : 0);
      if (now < s.wake) moving = true;
      const [stiff, damp] = k <= v.focus ? [190, 26] : [130, 23];
      if (still) { s.y = target; s.v = 0; s.o = s.want; s.s = s.size; }
      else {
        s.v += ((target - s.y) * stiff - s.v * damp) * dt; s.y += s.v * dt;
        s.o += (s.want - s.o) * Math.min(1, dt * 7);
        s.s += (s.size - s.s) * Math.min(1, dt * 9);
        if (Math.abs(target - s.y) < 0.3 && Math.abs(s.v) < 2) { s.y = target; s.v = 0; }
        if (Math.abs(s.want - s.o) < 0.008) s.o = s.want;
        if (Math.abs(s.size - s.s) < 0.0008) s.s = s.size;
      }
      const mid = s.y + s.h / 2;
      const edge = unit(mid / (v.height * 0.16)) * unit((v.height - mid) / (v.height * 0.2));
      const css = `transform: translate3d(0, ${s.y.toFixed(1)}px, 0) scale(${s.s.toFixed(4)}); opacity: ${(s.o * edge * edge * (3 - 2 * edge)).toFixed(3)}`;
      if (css !== s.css) { s.css = css; s.el.style.cssText = css; moving = true; }
    }
  }

  // The clock under the cover: once a second.
  const length = v.source.duration() || 0;
  const clock = fmt(Math.max(0, t));
  if (clock !== v.clock) {
    v.clock = clock;
    E.times[0].textContent = clock; E.times[1].textContent = fmt(length);
    E.seek.style.transform = `scaleX(${length ? Math.min(1, t / length).toFixed(4) : 0})`;
  }
  return isPlaying || moving;
}
