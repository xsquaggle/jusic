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
import { glass, unglass, setPalette, MODE } from './glass.js';
import { inkOf, paletteFromImage } from './palette.js';

/* ----------------------------------------------------------------- words --- */

const stamp = (m, s) => Number(m) * 60 + Number(s);
// Roughly how long a word takes to sing: its groups of vowels, or its characters in a script written without spaces.
const syllables = (word) => Math.max(1, (word.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) || []).length + (word.toLowerCase().match(/[aeiouy]+/g) || []).length);
const beats = (line) => (line.text || '').split(/\s+/).reduce((n, word) => n + syllables(word), 0);

/**
 * Reads lyrics from LRC text (plain, or "enhanced" with a <mm:ss.xx> time before each word) or
 * from JSON ({ lines: [{ t, text, words: [[start, end, text], ...] }] }). A line without word
 * times gets them guessed: spread by syllable count, at the pace the rest of the song is sung
 * at, and ending where the file marks the singing as stopping (a timed line with no words).
 * @returns {{t: number, e: number, text: string, words: {t: number, e: number, text: string}[]}[]}
 */
export function parseLyrics(source) {
  let lines = [];
  const stops = [];
  if (source.trim().startsWith('{')) {
    const record = JSON.parse(source), shift = (record.offsetMs || 0) / 1000;       // word times come as [start, end, word] or { t, e, w }
    lines = record.lines.map((l) => ({ t: l.t + shift, e: l.e === undefined ? undefined : l.e + shift, text: l.text, words: (l.words || []).map((w) => (Array.isArray(w) ? { t: w[0], e: w[1], text: w[2] } : { t: w.t, e: w.e, text: w.w }))
      .map((w) => ({ ...w, t: w.t + shift, e: w.e + shift })) }));
    lines.source = record.textSource === 'transcribed' ? 'heard' : 'timed';
  } else {
    let shift = 0;
    for (const raw of source.split(/\r?\n/)) {
      const offset = /\[offset:\s*([+-]?\d+)/i.exec(raw);
      if (offset) shift = -offset[1] / 1000;                    // "[offset:+500]": everything half a second earlier
      const times = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)].slice(0, 8).map((m) => stamp(m[1], m[2]) + shift);
      const body = raw.replace(/\[[^\]]*\]/g, '').trim();
      if (!times.length) continue;
      if (!body) { stops.push(...times); continue; }
      const words = [];
      const first = body.search(/<\d+:\d/);                     // word times, if this line has them
      if (first > 0) words.push({ t: times[0], e: times[0] + 0.4, text: body.slice(0, first).trim() });    // words before the first time start with the line
      for (const m of first < 0 ? [] : body.matchAll(/<(\d+):(\d+(?:\.\d+)?)>\s*([^<]*)/g)) {
        const t = stamp(m[1], m[2]) + shift;
        if (words.length) words[words.length - 1].e = t;
        if (m[3].trim()) words.push({ t, e: t + 0.4, text: m[3].trim() });       // a closing stamp carries no word
      }
      const text = words.length ? words.map((w) => w.text).join(' ') : body;
      // A line with several times is sung several times: each copy's words move with it.
      for (const t of times) lines.push({ t, text, words: words.map((w) => ({ t: w.t + t - times[0], e: w.e + t - times[0], text: w.text })) });
    }
    lines.sort((a, b) => a.t - b.t);
  }
  lines.source ??= lines.length && lines.every((l) => !l.words.length) ? 'guessed' : 'timed';
  // The song's pace, in seconds a syllable: a low-middle value across its lines, so one line's guess matches the rest.
  const rates = lines.slice(0, -1).map((l, i) => (lines[i + 1].t - l.t) / beats(l)).filter((x) => x > 0.05).sort((a, b) => a - b);
  const pace = Math.min(1.2, Math.max(0.1, rates[Math.floor(rates.length * 0.4)] ?? 0.34));
  lines.forEach((line, i) => {
    const next = lines[i + 1];
    if (!line.words.length) {
      const parts = line.text.split(/\s+/);
      const weights = parts.map(syllables);
      const total = weights.reduce((a, b) => a + b, 0);
      const stop = stops.find((s) => s > line.t && (!next || s <= next.t));
      const gap = (stop ?? (next ? next.t : line.t + 6)) - line.t;
      const span = Math.min(gap * 0.94, total * pace * (stop ? 2 : 1.25) + 0.4);
      let at = line.t;
      line.words = parts.map((text, k) => { const d = (span * weights[k]) / total; const w = { t: at, e: at + d, text }; at += d; return w; });
      line.est = weights; line.span = span;
    }
    line.e = line.e ?? Math.min(line.words[line.words.length - 1].e, next ? next.t : Infinity);
  });
  return lines;
}

/* ------------------------------------------------------------------ view --- */

const NEAR = 6;                // lines this far either side of the one in focus are drawn
// Brightness by distance from the line in focus (brighter for someone who has asked their system for more contrast).
const LOOK = matchMedia('(prefers-contrast: more)').matches ? [1, 0.6, 0.45, 0.3, 0.15, 0.05, 0] : [1, 0.36, 0.22, 0.13, 0.07, 0.03, 0];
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
 *   retune the glass to the cover); stage (the main window's ink, look.js: the view then lies on it
 *   instead of painting its own backdrop)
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
    <div class="ly-room"></div><canvas class="ly-wash" width="96" height="96" aria-hidden="true"></canvas><div class="ly-veil"></div>
    <div class="ly-brand" aria-hidden="true"><svg viewBox="0 0 40 48"><path d="M28 6v24.5a10.5 10.5 0 0 1-17.6 7.700"/><circle cx="10.800" cy="37" r="5.500"/></svg><span>Jusic</span></div>
    <aside class="ly-side">
      <div class="ly-cover"><img alt=""><svg class="ly-note" viewBox="0 0 40 48"><path d="M28 6v24.5a10.5 10.5 0 0 1-17.6 7.700"/><circle cx="10.800" cy="37" r="5.500"/></svg></div>
      <div class="ly-title"></div><div class="ly-artist"></div><div class="ly-from"></div>
      <div class="ly-seek" role="slider" tabindex="0" aria-label="Position in the song" aria-valuemin="0" aria-valuemax="100"><i></i></div><div class="ly-times"><span>0:00</span><span>0:00</span></div>
      <div class="ly-bowls">
        <button class="ly-bowl" data-do="prev" title="Previous"><svg viewBox="0 0 24 24"><path d="M6 5h2.400v14H6zM19 5.600v12.800a.8.8 0 0 1-1.200.7L8.400 12l9.400-7.100a.8.8 0 0 1 1.200.7Z"/></svg></button>
        <button class="ly-bowl ly-bowl--play" data-do="toggle" title="Play or pause"><svg viewBox="0 0 24 24"><path/></svg></button>
        <button class="ly-bowl" data-do="next" title="Next"><svg viewBox="0 0 24 24"><path d="M15.600 5H18v14h-2.400zM5 5.600v12.800a.8.8 0 0 0 1.200.7L15.600 12 6.200 4.900a.8.8 0 0 0-1.200.7Z"/></svg></button>
      </div>
    </aside>
    <main class="ly-stage"><div class="ly-pane"></div><div class="ly-light"></div><div class="ly-dots" aria-hidden="true"><i></i><i></i><i></i></div><div class="ly-lines"></div><div class="ly-empty" role="status"></div></main>
    <button class="ly-close" title="Close (Esc)"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>`;
  document.body.append(el);
  const q = (sel) => el.querySelector(sel);
  view = {
    el, source, q, lines: [], trackId: undefined, active: -2, focus: 0, last: performance.now(), opened: performance.now(),
    light: { x: 0, y: 0, vx: 0, vy: 0, on: 0, beat: 0 }, shown: -1, clock: '', idle: 0, drift: 0, state: null,
  };
  view.els = { side: q('.ly-side'), wash: q('.ly-wash'), light: q('.ly-light'), dots: q('.ly-dots'), beads: [...q('.ly-dots').children], glyph: q('.ly-bowl--play path'), seek: q('.ly-seek i'), bar: q('.ly-seek'), times: [...q('.ly-times').children] };
  // A dialog over the app: what is behind it is out of reach of the keyboard and of screen readers until it closes.
  for (const [name, value] of [['role', 'dialog'], ['aria-modal', 'true'], ['aria-label', 'Lyrics'], ['tabindex', '-1']]) el.setAttribute(name, value);
  view.back = document.activeElement;
  view.behind = [...document.body.children].filter((n) => n !== el && !n.inert);
  for (const n of view.behind) n.inert = true;
  el.focus({ preventScroll: true });
  el.dataset.finish = source.finish === 'clear' ? 'clear' : 'frost';
  el.classList.toggle('on-ink', Boolean(source.stage));
  if (source.stage) lend(); else glass(q('.ly-room'), { mode: MODE.room, bleed: 0 });
  glass(q('.ly-pane'), { radius: 46, rim: 11, body: 0.3, bleed: 36, pour: true });    // the slab the words sit in (frosted finish)
  glass(q('.ly-cover'), { rim: 22, body: 0.6, bleed: 40, shape: (w, h) => [[w / 2, h / 2, w / 2, h / 2, w * 0.1], [w / 2, h / 2, w * 0.445, h * 0.445, w * 0.07, 1]] });

  if (source.toggle) for (const bowl of el.querySelectorAll('.ly-bowl')) glass(bowl, { mode: MODE.bowl, hot: true, bleed: 34 });
  else q('.ly-bowls').remove();
  el.addEventListener('click', (event) => {
    const bowl = event.target.closest('.ly-bowl');
    if (bowl) { source[bowl.dataset.do](); kick(); }
    const bar = event.target.closest('.ly-seek');
    if (bar) { const box = bar.getBoundingClientRect(); source.seek(((event.clientX - box.left) / box.width) * source.duration()); kick(); }
  });
  glass(q('.ly-close'), { mode: MODE.bowl, hot: true, bleed: 20 });
  q('.ly-close').addEventListener('click', closeLyrics);
  q('.ly-lines').addEventListener('click', (event) => {
    const line = event.target.closest('.ly-line');
    if (line) { source.seek(view.lines[Number(line.dataset.i)].t); kick(); }
  });
  const v = view;                                             // the controls and the pointer hide when left alone, and come back for a hand or a key
  const wake = () => { el.classList.remove('is-idle'); clearTimeout(v.idle); v.idle = setTimeout(() => el.classList.add('is-idle'), 2600); };
  for (const type of ['pointermove', 'pointerdown', 'keydown', 'focusin']) el.addEventListener(type, wake);
  view.onKey = (event) => {
    if (event.key === 'Escape') { event.stopPropagation(); closeLyrics(); }
    else if (event.key.toLowerCase() === 'g' && !event.ctrlKey && !event.altKey) {       // G: the other finish of glass
      event.stopPropagation();
      el.dataset.finish = el.dataset.finish === 'clear' ? 'frost' : 'clear';
      source.setFinish?.(el.dataset.finish); lend(); kick();
    } else if ((event.key === 'PageDown' || event.key === 'PageUp') && v.lines.length) {      // to the next or the previous line
      event.preventDefault(); event.stopPropagation();
      source.seek(v.lines[Math.max(0, Math.min(v.lines.length - 1, Math.max(0, v.active) + (event.key === 'PageDown' ? 1 : -1)))].t); kick();
    }
  };
  view.onFull = () => { if (!document.fullscreenElement && view && view.wentFull) closeLyrics(); };
  view.onSize = () => { if (view) { clearTimeout(view.settle); view.settle = setTimeout(() => { layout(); kick(); }, 150); } };
  document.fonts.addEventListener('loadingdone', view.onSize);  // a face that arrives late changes every line's height
  window.addEventListener('keydown', view.onKey, true);
  document.addEventListener('fullscreenchange', view.onFull);
  window.addEventListener('resize', view.onSize);
  if (source.fullscreen !== false && document.documentElement.requestFullscreen) {
    document.documentElement.requestFullscreen().then(() => { if (view === v) v.wentFull = true; else document.exitFullscreen().catch(() => {}); }, () => {});   // closed before it arrived: leave again
  }
  kick();
}

/** On the main window's ink: where this view's slab lies on it, if it has one. */
function lend() {
  const pane = view.q('.ly-pane');
  view.source.stage?.take(() => (view?.el.dataset.finish === 'frost' ? [{ el: pane, radius: 46, dim: 0.3 }] : []));
}

export function closeLyrics() {
  if (!view) return;
  const v = view;
  v.source.stage?.give();
  view = null;
  window.removeEventListener('keydown', v.onKey, true);
  document.removeEventListener('fullscreenchange', v.onFull);
  window.removeEventListener('resize', v.onSize);
  document.fonts.removeEventListener('loadingdone', v.onSize);
  clearTimeout(v.idle); clearTimeout(v.settle);
  for (const n of v.behind) n.inert = false;
  v.back?.focus?.({ preventScroll: true });
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  const from = performance.now();
  run('lyrics-out:' + from, 30, (now) => {                     // fade away, then leave (its own name: a second close must not orphan the first)
    const t = Math.min(1, (now - from) / 260);
    v.el.style.opacity = 1 - t;
    v.source.stage?.clear(view ? 1 : 1 - t);
    if (t === 1) { unglass(v.el); v.el.remove(); return false; }
  });
}

export const lyricsOpen = () => Boolean(view);
/** Call when the song starts, stops, jumps or changes, so a view that has come to rest wakes up. */
export function kick() { if (view && !running('lyrics')) run('lyrics', 60, frame); }

/**
 * The cover's colours as the view uses them: the glass and the light take them as they are; the
 * ink the words fill with is each colour at full strength, lifted toward white so it reads on the dark.
 */
function tint(v, p, from = null) {
  for (const [name, value] of [['--ly-a', p.a.join(' ')], ['--ly-b', p.b.join(' ')], ['--ink-a', inkOf(p.a, 1.6).join(' ')], ['--ink-b', inkOf(p.b, 0.75).join(' ')]]) v.el.style.setProperty(name, value);
  if (v.source.palette !== false) setPalette(p, from);
}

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
  v.q('.ly-empty').textContent = v.q('.ly-from').textContent = '';
  const bare = !track || !track.cover;
  v.q('.ly-cover').classList.toggle('is-bare', bare);
  if (bare) {                                                  // no cover: the mark in the frame, an empty room, silver glass
    v.q('.ly-cover img').removeAttribute('src');
    v.el.style.removeProperty('--ink-img');
    v.q('.ly-wash').getContext('2d', { willReadFrequently: true }).clearRect(0, 0, 96, 96);
    tint(v, { a: [176, 182, 194], b: [214, 219, 228], c: [70, 74, 84] });
  }
  if (!track) { v.q('.ly-empty').innerHTML = '<em>Nothing is playing</em>'; return; }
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
      const field = Object.assign(document.createElement('canvas'), { width: 112, height: 112 }), pen = field.getContext('2d');
      pen.filter = 'blur(7px) saturate(1.5) brightness(1.15)';     // soft and large: it varies from word to word, never inside one (that would read as a wipe)
      pen.drawImage(image, -16, -16, 144, 144);
      pen.filter = 'none'; pen.fillStyle = 'rgb(128 128 128 / .35)'; pen.fillRect(0, 0, 112, 112);      // toward grey: a lighter hand
      v.el.style.setProperty('--ink-img', `url(${field.toDataURL('image/jpeg', 0.8)})`);     // what the ink is poured from
      const box = v.q('.ly-cover').getBoundingClientRect();
      tint(v, paletteFromImage(image), { x: box.left + box.width / 2, y: box.top + box.height / 2 });
    }, () => {});
  }
  // The words can take a second the first time (they may be looked up online): say so, and say plainly when there are none.
  const say = (words) => { v.q('.ly-empty').innerHTML = `<b>${esc(track.title)}</b><span>${esc(track.artist)}</span><em>${words}</em>`; };
  const slow = setTimeout(() => { if (view === v && v.trackId === track.id) say('Looking for lyrics…'); }, 400);
  const text = await v.source.lyrics(track).catch(() => null);
  clearTimeout(slow);
  if (view !== v || v.trackId !== track.id) return;
  if (!text) { say(navigator.onLine === false ? 'No lyrics here, and this PC is offline.' : 'No lyrics found for this song. A .lrc file with the song\'s name, beside it, will be used.'); return; }
  let lines = [];
  try { lines = parseLyrics(text); } catch { /* not lyrics this can read */ }
  if (!lines.length) { say('This song\'s lyrics have no timing, so they cannot follow the music.'); return; }
  v.q('.ly-empty').textContent = '';
  v.lines = lines;
  v.q('.ly-from').textContent = { heard: 'Words heard by this PC. Some may be wrong.', guessed: 'Word timing is a guess.' }[lines.source] || '';
  v.q('.ly-lines').innerHTML = v.lines.map((line, i) =>
    `<p class="ly-line" data-i="${i}">${line.words.map((w) => `<span class="w" data-w="${esc(w.text)}">${esc(w.text)}</span>`).join(' ')}</p>`).join('');
  v.lines.forEach((line, i) => {
    line.el = v.q('.ly-lines').children[i];
    line.spans = [...line.el.children];
    line.y = 0; line.v = 0; line.o = 0; line.s = 0.86; line.wake = 0; line.d = 99;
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
  v.anchor = Math.round(v.height * 0.36);                       // whole pixels: a line at rest is sharp                                 // the line being sung sits level with the middle of the cover
  v.em = parseFloat(getComputedStyle(v.q('.ly-lines')).fontSize);
  let top = 0;
  for (const line of v.lines) {
    line.top = top; line.h = line.el.offsetHeight;
    const wide = line.el.offsetWidth || 1;                     // the last entry: how far along its row a word is, which picks its ink
    line.at = line.spans.map((s) => [s.offsetLeft, s.offsetWidth, s.offsetTop + s.offsetHeight / 2, ((s.offsetLeft + s.offsetWidth / 2) / wide).toFixed(2)]);
    top += Math.round(line.h + v.em * 0.7);
    if (line.est) {                                            // guessed word times: half by syllables, half by how wide each word is drawn, so the ink's edge keeps a steadier speed
      const beatsAll = line.est.reduce((a, b) => a + b, 0), wideAll = line.at.reduce((n, a) => n + a[1], 0);
      let at = line.t;
      line.words.forEach((w, k) => { w.t = at; at += (line.span * (line.est[k] / beatsAll + line.at[k][1] / wideAll)) / 2; w.e = at; });
    }
  }
  for (const line of v.lines) line.spans.forEach((s, k) => s.style.setProperty('--u', line.at[k][3]));      // written after all the measuring
  for (const line of v.lines) for (const w of line.words) w.p = w.x = undefined;     // every wipe is re-measured too
  v.active = -2;                                               // re-place everything on the next frame
}

/** A line that is no longer being sung goes back to plain text. */
function plain(line) {
  line.lit = false;
  line.el.classList.remove('is-active');
  line.el.removeAttribute('aria-current');
  line.glow = line.glowCss = line.hold = undefined;
  line.spans.forEach((span, k) => { span.style.cssText = '--u: ' + line.at[k][3]; span.className = 'w'; Object.assign(line.words[k], { p: undefined, heat: undefined, rise: undefined, x: undefined, on: false }); });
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
    line.wake = now + (reducedMotion() ? 0 : Math.max(0, Math.min(i - f, 5)) * 26 + (first ? 120 : 0));   // each a moment after the one above
    // The line being sung is at full brightness; before the first line is sung it waits at the brightness of a neighbour.
    line.want = i === index ? 1 : (d === 0 ? LOOK[1] : LOOK[Math.min(d, LOOK.length - 1)]);
    line.size = i === index ? 1 : 0.86;
    const depth = i === index ? 0 : Math.min(4, Math.max(1, d));
    if (line.d !== depth) line.d = line.dn = depth;                // its softness changes as it sets off, not before (in the frame)
    line.el.classList.toggle('is-sung', i < index);            // a line already sung keeps a stain of its ink
    if (i === index) { line.el.classList.add('is-active'); line.el.setAttribute('aria-current', 'true'); }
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
    v.source.stage?.clear(Math.min(1, fade * 1.6));
    E.side.style.transform = fade < 1 && !still ? `translate3d(0, ${((1 - ease) * 26).toFixed(1)}px, 0) scale(${(0.965 + 0.035 * ease).toFixed(4)})` : '';
  }
  const isPlaying = v.source.playing();
  if (isPlaying !== v.state) {                                // the middle bowl shows what pressing it would do
    v.state = isPlaying;
    if (E.glyph) E.glyph.closest('button').title = isPlaying ? 'Pause' : 'Play';
    if (E.glyph) E.glyph.setAttribute('d', isPlaying ? 'M7 4.500h3.600v15H7zM13.400 4.500H17v15h-3.600z' : 'M8 5.100v13.800a1 1 0 0 0 1.500.9l11.200-6.900a1 1 0 0 0 0-1.800L9.500 4.300A1 1 0 0 0 8 5.100Z');
  }
  // The field of colour behind everything turns very slowly: eight small steps a second, each too small to see.
  if (isPlaying && !still && !v.source.stage && now - v.drift > 250) {
    v.drift = now;
    E.wash.style.transform = `rotate(${(Math.sin(now / 47000) * 9).toFixed(3)}deg) scale(${(1.08 + Math.sin(now / 31000) * 0.05).toFixed(4)})`;
  }
  const track = v.source.track();
  if ((track ? track.id : null) !== v.trackId) load(track);
  // The song's clock, run smoothly between its own reports (they can come in small jumps) and re-taken at once after a real jump.
  const raw = v.source.time(), guess = (v.tc ?? raw) + (isPlaying ? dt : 0);
  v.tc = Math.abs(raw - guess) > 0.1 ? raw : guess + (raw - guess) * 0.08;
  const t = v.tc + 0.05;
  const L = v.lines;
  let moving = fade < 1;

  if (L.length && L[0].top !== undefined) {
    let i = -1;
    for (let k = 0; k < L.length && L[k].t <= t; k++) i = k;
    if (L[i + 1] && L[i + 1].t - t < 0.36 && (i < 0 || t >= L[i].e)) i++;
    if (i !== v.active) focus(i, now);
    const line = i >= 0 ? L[i] : null;

    // The line just sung lets go of its light over a third of a second, then is plain text again.
    if (v.leaving) {
      const k = (now - v.leftAt) / 320;
      if (k >= 1) { plain(v.leaving); v.leaving = null; }
      else { const r = Math.ceil((1 - k) * 6) / 6; v.leaving.hold = r; v.leaving.glowCss = ((v.leaving.glow ?? 1) * r).toFixed(2); moving = true; }
    }

    // Inside the line in focus: light wipes across each word as it is sung, the word lifts while it is held (a long
    // note a little more), and once sung it cools from white to the cover's colour.
    let lx = line ? line.at[0][0] : 0, ly = v.anchor + (line ? line.h / 2 : 0), lit = 0;
    const soft = v.em * 0.22, step = v.em * 0.08;               // the ink's edge moves in steps too small to see: half the repaints
    if (line) {
      line.lit = true;
      // Sung and waiting: once the line is finished and the wait is long, its light settles down.
      const calm = t > line.e + 0.3 && (!L[i + 1] || L[i + 1].t - line.e > 1.5) ? 0.3 : 1;
      if (line !== v.leaving) {
        line.glow = (line.glow ?? 1) + (calm - (line.glow ?? 1)) * Math.min(1, dt * 4);
        line.glowCss = line.glow.toFixed(1);
      }
      for (let k = 0; k < line.words.length; k++) {
        const w = line.words[k];
        const p = t <= w.t ? 0 : t >= w.e ? 1 : (t - w.t) / (w.e - w.t);
        const [x, width, mid] = line.at[k];
        if (p > 0) { lx = x + width * p; ly = v.anchor + mid; }
        if (p > 0 && p < 1) lit = 1;
        const heat = p < 1 ? 1 : Math.round(unit(1 - (Math.floor(t * 8) / 8 - w.e) / 1.4) * 10) / 10;      // cooling words step together, eight times a second
        if (p === w.p && heat === w.heat && (p === 0 || t - w.t > 0.34)) continue;
        const span = line.spans[k], style = span.style;
        if (p > 0 && !w.on) { w.on = true; span.classList.add('on'); }      // the ink is painted only once it has somewhere to be
        const rise = still ? 0 : Math.round((1 - (1 - unit((t - w.t) / 0.32)) ** 3) * 8) / 8;
        const wipe = p === 1 ? width + soft : Math.round((-soft + p * (width + 2 * soft)) / step) * step;
        if (wipe !== w.x || rise !== w.rise || (p === 1 && w.p !== 1)) {
          w.x = wipe; w.rise = rise;
          style.setProperty('--x', wipe.toFixed(1) + 'px');
          style.setProperty('--lift', rise);
          style.setProperty('--sung', p.toFixed(1));
          style.setProperty('--lip', unit(Math.min(p * 8, (1 - p) * 5)).toFixed(1));     // the bright lip of the ink: there only while it is flowing
          if (w.e - w.t >= 0.9) style.setProperty('--swell', still ? 0 : Math.sin(p * Math.PI).toFixed(1));
        }
        w.p = p;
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
    // In the slab a line is gone before it reaches the glass's edge; without the slab, lines fade toward the window's own.
    const [inset, above, below] = (v.el.dataset.finish === 'frost' ? [0.13, 0.05, 0.08] : [-0.07, 0.12, 0.2]).map((n) => n * v.height);
    for (let k = Math.max(0, v.focus - NEAR - 2); k < Math.min(L.length, v.focus + NEAR + 3); k++) {
      const s = L[k];
      const target = (now < s.wake ? s.from : s.target) + (k > v.focus - (line ? 0 : 1) ? push : 0);
      if (now < s.wake) moving = true;
      else if (s.dn !== undefined) { s.el.dataset.d = s.dn; s.dn = undefined; }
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
      const edge = unit((s.y - inset) / above) * unit((v.height - inset - s.y - s.h) / below);
      const o = s.o * edge * edge * (3 - 2 * edge);              // a line that cannot be seen cannot be clicked either
      const css = `transform: translate3d(0, ${s.y.toFixed(1)}px, 0) scale(${s.s.toFixed(4)}); opacity: ${o.toFixed(3)}${o > 0.004 ? '; visibility: visible' : ''}; --glow: ${s.glowCss ?? 1}; --hold: ${s.hold ?? 1}`;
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
    E.bar.setAttribute('aria-valuenow', length ? Math.round(Math.min(1, t / length) * 100) : 0);
    E.bar.setAttribute('aria-valuetext', clock + ' of ' + fmt(length));
  }
  return isPlaying || moving;
}
