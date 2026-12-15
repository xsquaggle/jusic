/**
 * The stage 2 material spike: the frosted glass on the library layout, nothing else.
 *
 * It shows the demo library when a capture tool has put one on window.__demo (so committed
 * pictures never show a real library), and otherwise a few tracks from the real one.
 * Click the cover, or call spike.next(), to pour the next track's colours through the glass.
 */
import { glass, setPalette, currentPalette, MODE } from './glass.js';
import { ribbonShape, seekPath, drawLine } from './ribbon.js';
import { paletteFromImage } from './palette.js';
import { virtualList } from './vlist.js';
import { run, stop } from './loop.js';
import { openLyrics, kick } from './lyrics.js';

const $ = (sel) => document.querySelector(sel);
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
const ERA_COLORS = { '2020s': '#c8616a', '2010s': '#a8607e', '2000s': '#5f78a8', '1990s': '#9a5a8c', '1980s': '#a05560', '1970s': '#b07a3c' };

async function tracks() {
  if (window.__demo) {                                        // the references' six tracks; ?blue leads with the blue cover
    const t = window.__demo.tracks;
    return new URLSearchParams(location.search).has('blue') ? [t[6], ...t.slice(1, 6)] : t.slice(0, 6);
  }
  const [{ tracks: all }, state] = await Promise.all([fetch('/api/library').then((r) => r.json()), fetch('/api/state').then((r) => r.json())]);
  // The whole real library, starting from whatever was playing last.
  const mine = all.filter((t) => t.art && !t.isCopy);
  const at = Math.max(0, mine.findIndex((t) => t.id === state.resume?.id));
  return [...mine.slice(at), ...mine.slice(0, at)].map((t) => ({
    title: t.title, artist: t.artist || 'Unknown artist', album: t.album || t.session || '', era: t.year ? `${Math.floor(t.year / 10)}0s` : '',
    time: fmt(t.duration || 0), cover: '/api/art/' + encodeURIComponent(t.art), thumb: '/api/thumb/' + encodeURIComponent(t.art), id: t.id,
  }));
}

const list = await tracks();
let playing = 0;

// The list: a few dozen recycled rows however long the library is, and one glass bar that sits
// behind whichever row is playing.
$('#count').textContent = `${list.length} tracks`;
const ROW = 47;
const rows = virtualList($('#rows'), {
  rowHeight: ROW,
  create() {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = '<svg class="ic bars"><use href="#i-bars"/></svg><img alt="" decoding="async"><span class="title"></span><span></span><span></span><span class="chip"></span><span class="num"></span>';
    row.addEventListener('click', () => show(Number(row.dataset.i), true));
    return row;
  },
  fill(row, i) {
    const t = list[i];
    const [, img, title, artist, album, chip, time] = row.children;
    row.dataset.i = i;
    row.classList.toggle('is-current', i === playing);
    if (img.getAttribute('src') !== (t.thumb || t.cover)) img.src = t.thumb || t.cover;
    title.textContent = t.title; artist.textContent = t.artist; album.textContent = t.album;
    chip.textContent = t.era || 'unknown'; chip.style.setProperty('--era', ERA_COLORS[t.era] || '#a66');
    time.textContent = t.time;
  },
});
// Every thumbnail stays decoded for as long as the page lives (a few megabytes), so rows that
// scroll into view show their cover at once and scrolling never waits on a decode.
const thumbs = [...new Set(list.map((t) => t.thumb || t.cover))].map((url) => Object.assign(new Image(), { src: url }));
const bar = document.createElement('div');
bar.className = 'row-bar';
rows.content.prepend(bar);
rows.setCount(list.length);

/* --------------------------------------------------------------- the glass --- */

const ribbon = $('#ribbon');
glass($('#room'), { mode: MODE.room, bleed: 0 });
const melt = () => [1.15 * ribbon.offsetHeight, 0.55 * ribbon.offsetHeight];   // panels melt away behind the ribbon
glass($('#sidebar'), { radius: 30, rim: 18, body: 0.6, melt });
glass($('#list'), { radius: 28, rim: 16, body: 0.42, melt });
glass($('#search'), { radius: 23, rim: 11, body: 0.5, bleed: 16 });
glass($('#sort'), { radius: 23, rim: 11, body: 0.5, bleed: 16 });
glass($('#nav-active'), { radius: 22, rim: 10, body: 0.6, glow: 0.9, bleed: 16 });
glass(ribbon, { shape: ribbonShape, rim: 34, body: 0.7, bleed: 44, pour: true });
for (const bowl of document.querySelectorAll('.bowl')) glass(bowl, { mode: MODE.bowl, hot: true, bleed: 18 });
glass(bar, { radius: 22, rim: 7, body: 0.5, glow: 0.8, bleed: 14 });

/* ------------------------------------------------------ what's playing --- */

const seek = $('#seek');
const LENGTH = 226;                 // a pretend song, so the cost of "playing" can be measured without audio
let position = 88;
function lines() {
  const w = ribbon.offsetWidth, u = ribbon.offsetHeight;
  const path = seekPath(w, u);
  drawLine(seek, { w, h: u, ...path, value: position / LENGTH, color: currentPalette().a });
  // the volume line shares the canvas: a short run on the pod's upper lip
  const ctx = seek.getContext('2d');
  const x0 = w - 0.88 * u, x1 = w - 0.3 * u, y = 0.225 * u, head = x0 + (x1 - x0) * 0.72, [r, g, b] = currentPalette().a;
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgb(255 255 255 / .26)'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(head, y); ctx.lineTo(x1, y); ctx.stroke();
  ctx.shadowColor = `rgb(${r} ${g} ${b})`; ctx.shadowBlur = 10;
  ctx.strokeStyle = '#fff6f0'; ctx.lineWidth = 2.5; ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(head, y); ctx.stroke();
  ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(head, y, 5, 0, 7); ctx.fill();
  ctx.shadowBlur = 0;
}
let settle = 0;                     // the line stretches with the ribbon and is redrawn once the size settles
new ResizeObserver(() => { clearTimeout(settle); settle = setTimeout(lines, 150); }).observe(ribbon);

const cover = $('#cover');
async function show(i, pour) {
  const t = list[playing = (i + list.length) % list.length];
  bar.style.transform = `translateY(${rows.top(playing)}px)`;
  rows.refresh();
  $('#now-title').textContent = t.title;
  $('#now-artist').textContent = t.artist;
  $('#now-dur').textContent = t.time;
  const image = new Image();
  image.src = t.cover;
  await image.decode();
  cover.src = t.cover;
  const p = paletteFromImage(image);
  document.documentElement.style.setProperty('--a', p.a.join(' '));
  const box = cover.getBoundingClientRect();
  setPalette(p, pour ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null);
  if (window.desktop) window.desktop.overlay('#00000000', '#ffffff');
  lines();
  setTimeout(lines, 1200);                                   // once the pour has landed
}

// A pretend transport: the seek line moves 5 times a second, the time once a second, and the next
// cover pours in when the song ends. This is everything the playing library view has to draw.
const clock = $('.time--cur');
let since = 0;                      // when the pretend song last started running, so its time moves smoothly between ticks
const songTime = () => (spike.playing ? position + (performance.now() - since) / 1000 : position);
function tick() {
  position = songTime(); since = performance.now();
  if (position >= LENGTH) { position = 0; show(playing + 1, true); }
  lines();
  const text = fmt(Math.floor(position));
  if (clock.textContent !== text) clock.textContent = text;
}
function toggle() {
  position = songTime(); since = performance.now();
  spike.playing = !spike.playing;
  kick();
  if (spike.playing) run('transport', 5, tick); else stop('transport');
  $('.bowl--play use').setAttribute('href', spike.playing ? '#i-pause' : '#i-play');
}
cover.addEventListener('click', () => show(playing + 1, true));
$('.bowl--next').addEventListener('click', () => show(playing + 1, true));
$('.bowl--prev').addEventListener('click', () => show(playing - 1, true));
$('.bowl--play').addEventListener('click', toggle);
window.spike = {
  playing: false, toggle, next: () => show(playing + 1, true), show: (i, pour = false) => show(i, pour),
  seekTo: (fromEnd) => { position = LENGTH - fromEnd; since = performance.now(); lines(); kick(); },
  /** Opens the full-screen lyrics on the pretend song (options: { fullscreen: false } to stay in the window). */
  lyrics: (options = {}) => openLyrics({
    track: () => ({ id: list[playing].id || list[playing].title, title: list[playing].title, artist: list[playing].artist, cover: list[playing].cover }),
    time: songTime, duration: () => LENGTH, playing: () => spike.playing,
    seek: (seconds) => { position = seconds; since = performance.now(); lines(); },
    lyrics: async (track) => (window.__demo ? window.__demo.lyrics : fetch('/api/lyrics/' + track.id).then((r) => (r.ok ? r.text() : null))),
    toggle, next: () => show(playing + 1, true), prev: () => show(playing - 1, true),
    palette: false, finish: new URLSearchParams(location.search).get('finish'), ...options,
  }),
  ready: show(0, false),
};
$('.bowl--play use').setAttribute('href', '#i-play');
$('#now-title').addEventListener('click', () => spike.lyrics());
