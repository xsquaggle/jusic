/**
 * The full-screen lyrics view: everything around the lines themselves. It
 * follows the playing track, holds the data session (model.js), runs the
 * clock while it is open, and hands positions to the chosen renderer.
 *
 * Open, it costs one timer per word boundary (the clock) plus what the
 * renderer does with each change. Closed, nothing of it runs: the clock is
 * stopped, the renderer destroyed, every listener removed.
 */

import { h, icon, toast } from '../util.js';
import { store } from '../store.js';
import { player, current, onPlayer, seek } from '../player.js';
import { setArtVar } from '../art.js';
import { openModal, closeModal } from '../ui.js';
import { openSession, stageName } from './model.js';
import { createClock } from './clock.js';
import { getRenderer, DEFAULT_RENDERER } from './renderers.js';
import './render-column.js';

const SWAP_MS = 190;          // fade between songs; matches .ly-stage.is-swapping in lyrics.css
const IDLE_MS = 2800;         // full screen: hide the controls after this long without the mouse
const CLOSE_MS = 360;

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

let dom = null;
let isOpen = false;
let renderer = null;
let clock = null;
let session = null;
let shown = null;             // { id, model } currently handed to the renderer
let snapshot = null;
let swapTimer = 0;
let closeTimer = 0;
let idleTimer = 0;
let lastMove = 0;
let enteredFullscreen = false;
const offs = [];              // unsubscribers while open

/* ----------------------------------------------------------------- build --- */

function build() {
  const close = h('button.ly-btn', { title: 'Close lyrics (Esc)', 'aria-label': 'Close lyrics', onclick: () => closeLyrics() }, icon('x'));
  const full = h('button.ly-btn', { title: 'Full screen', 'aria-label': 'Full screen', onclick: toggleFullscreen }, icon('expand'));
  const more = h('button.ly-btn', { title: 'Sync and lyrics options', 'aria-label': 'Sync and lyrics options', 'aria-haspopup': 'true', onclick: (e) => { e.stopPropagation(); toggleMenu(); } }, icon('dots'));

  dom = {
    root: h('section.lyrics', { id: 'lyrics', hidden: true, 'aria-label': 'Lyrics', role: 'dialog' }),
    cover: h('div.ly-cover'),
    title: h('div.ly-title'),
    artist: h('div.ly-artist'),
    note: h('div.ly-note', { hidden: true }),
    stage: h('div.ly-stage'),
    host: h('div.ly-host'),
    panel: h('div.ly-panel', { hidden: true, role: 'status' }),
    menu: h('div.ly-menu', { hidden: true, role: 'menu' }),
    close, full, more,
  };

  dom.stage.append(dom.host, dom.panel);
  dom.root.append(
    h('div.ly-bg', { 'aria-hidden': 'true' }),
    h('header.ly-head', null,
      h('div.ly-track', null, dom.cover, h('div.ly-track-text', null, dom.title, dom.artist)),
      h('div.ly-tools', null, dom.note, more, full, close),
    ),
    dom.stage,
    dom.menu,
  );
  document.body.append(dom.root);

  // A click anywhere else closes the menu.
  dom.root.addEventListener('pointerdown', (event) => {
    if (!dom.menu.hidden && !dom.menu.contains(event.target) && !more.contains(event.target)) hideMenu();
  });
}

/* ------------------------------------------------------------ open/close --- */

export function isLyricsOpen() { return isOpen; }

export function toggleLyrics() {
  if (isOpen) closeLyrics();
  else openLyrics();
}

export function openLyrics() {
  if (isOpen) return;
  const track = current();
  if (!track) { toast('Play something first, then open the lyrics', 'lyrics'); return; }
  if (!dom) build();
  clearTimeout(closeTimer);
  isOpen = true;

  dom.root.hidden = false;
  void dom.root.offsetWidth;                  // start the fade from the hidden state
  dom.root.classList.add('is-open');
  document.body.classList.add('ly-open');
  document.getElementById('btn-lyrics')?.classList.add('is-on');

  const factory = getRenderer(store.settings.lyricsRenderer || DEFAULT_RENDERER);
  renderer = factory(dom.host, { seek: (t) => seek(t), reducedMotion: reducedMotion.matches });
  clock = createClock(player.audio, {
    onChange: (pos, meta) => renderer?.setPosition(pos, meta),
  });

  offs.push(onPlayer(onPlayerEvent));
  window.addEventListener('keydown', onKey, true);
  document.addEventListener('fullscreenchange', onFullscreen);
  onFullscreen();

  shown = null;
  setTrack(track, { first: true });
  clock.start();
  renderer.setPlaying?.(!player.audio.paused);
}

export function closeLyrics() {
  if (!isOpen) return;
  isOpen = false;

  clock?.stop();
  clock = null;
  session?.close();
  session = null;
  snapshot = null;
  shown = null;
  clearTimeout(swapTimer);
  hideMenu();
  while (offs.length) offs.pop()();
  window.removeEventListener('keydown', onKey, true);
  document.removeEventListener('fullscreenchange', onFullscreen);
  setIdle(false);
  stopIdleWatch();
  if (enteredFullscreen && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  enteredFullscreen = false;

  document.body.classList.remove('ly-open');
  document.getElementById('btn-lyrics')?.classList.remove('is-on');
  dom.root.classList.remove('is-open');
  closeTimer = setTimeout(() => {
    if (isOpen) return;
    renderer?.destroy();
    renderer = null;
    dom.host.replaceChildren();
    dom.root.hidden = true;
  }, CLOSE_MS);
}

/* ----------------------------------------------------------------- track --- */

function setTrack(track, { first = false } = {}) {
  session?.close();
  session = null;
  snapshot = null;
  hideMenu();
  paintHeader(track);
  if (!track) { show(null); renderStatus(null); return; }

  // Clear the old song's words straight away; the new ones fade in when they land.
  if (!first && shown) swap(null);
  session = openSession(track.id, onSnapshot);
}

function paintHeader(track) {
  setArtVar(dom.cover, track?.art || null);
  dom.title.textContent = track?.title || '';
  dom.title.title = track?.title || '';
  const artist = track ? [track.artist, ...(track.features || [])].filter(Boolean).join(', ') : '';
  dom.artist.textContent = artist || track?.albumArtist || '';
}

function onPlayerEvent(what) {
  if (what === 'track') {
    const track = current();
    if (track?.id !== session?.id) setTrack(track);
  } else if (what === 'playing') {
    renderer?.setPlaying?.(!player.audio.paused);
  }
}

function onSnapshot(snap) {
  if (!isOpen || snap.id !== session?.id) return;
  snapshot = snap;
  renderStatus(snap);
  renderer?.setStatus(snap.status);

  const model = snap.model;
  if (!shown || shown.id !== snap.id) { swap(model, snap.id); return; }
  if (shown.model === model) return;
  // Same text with new times (an offset), or the first data for this song:
  // straight in. New words (timing finished, pasted text): fade across.
  if (!shown.model || !model || shown.model.key !== model.key) swap(model, snap.id);
  else show(model, snap.id);
}

/** Hand a model to the renderer and the clock right away. */
function show(model, id = shown?.id) {
  clearTimeout(swapTimer);
  swapTimer = 0;
  dom.stage.classList.remove('is-swapping');
  shown = { id, model };
  renderer?.setLyrics(model);
  clock?.setModel(model);
}

/** Fade the stage out, change what it shows, fade it back in. */
function swap(model, id) {
  if (!shown?.model || reducedMotion.matches) { show(model, id); return; }
  shown = { id, model: shown.model };
  dom.stage.classList.add('is-swapping');
  clearTimeout(swapTimer);
  swapTimer = setTimeout(() => show(model, id), SWAP_MS);
}

/* ---------------------------------------------------------------- status --- */

const ordinal = (n) => {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};

function queueText(status) {
  if (status.kind === 'timing') {
    const stage = stageName(status.stage);
    return stage ? `Timing words · ${stage}` : 'Timing words…';
  }
  if (Number.isFinite(status.position) && status.position > 0) {
    return status.position === 1 ? 'Up next to be timed' : `Waiting to be timed · ${ordinal(status.position)} in line`;
  }
  return 'Waiting to be timed…';
}

function actionButton(label, iconName, onclick, primary = false) {
  return h(primary ? 'button.pill.pill--sm.pill--primary' : 'button.pill.pill--sm', { onclick }, icon(iconName), h('span', null, label));
}

function renderStatus(snap) {
  const status = snap?.status;
  const panel = dom.panel;
  const note = dom.note;
  if (!status) { panel.hidden = true; note.hidden = true; return; }

  const engine = status.engineInstalled;
  const genius = store.settings.lyricsGenius !== false;
  const busy = snap.busy;

  // The big panel, only when there are no lines to show.
  if (!status.hasLyrics) {
    let title = '';
    let sub = '';
    let actions = [];
    let tone = '';
    switch (status.kind) {
      case 'loading':
        title = 'Loading lyrics…';
        tone = 'is-quiet';
        break;
      case 'searching':
        title = 'Looking for lyrics…';
        sub = genius ? 'Checking LRCLIB, then Genius.' : 'Checking LRCLIB.';
        tone = 'is-quiet';
        break;
      case 'missing':
        title = 'No lyrics found';
        sub = genius ? 'Nothing on LRCLIB or Genius for this one.' : 'Nothing on LRCLIB for this one.';
        actions = [
          actionButton('Find again', 'refresh', () => session?.find(true)),
          actionButton('Paste lyrics', 'plus', openPaste),
          engine ? actionButton('Time the words', 'wave', () => timeWords(), true) : null,
        ];
        if (engine) sub += ' The engine can also listen for the words.';
        break;
      case 'instrumental':
        title = 'Instrumental';
        sub = 'No words in this one.';
        actions = [actionButton('Paste lyrics', 'plus', openPaste)];
        break;
      case 'queued':
      case 'timing':
        title = status.kind === 'timing' ? 'Timing words…' : 'Waiting to be timed…';
        sub = queueText(status);
        if (sub === title) sub = '';
        tone = 'is-quiet';
        break;
      case 'error':
      default:
        title = 'Couldn’t load the lyrics';
        sub = status.message || snap.error?.message || 'Something went wrong.';
        actions = [actionButton('Try again', 'refresh', () => session?.refresh())];
        break;
    }
    if (busy === 'find') { title = 'Looking for lyrics…'; sub = ''; actions = []; tone = 'is-quiet'; }
    if (busy === 'time') { title = 'Starting the engine…'; sub = ''; actions = []; tone = 'is-quiet'; }
    if (busy === 'text') { title = 'Saving your lyrics…'; sub = ''; actions = []; tone = 'is-quiet'; }

    panel.className = 'ly-panel ' + tone + ' is-' + status.kind;
    panel.replaceChildren(...[
      h('div.ly-panel-title', null, title),
      sub ? h('div.ly-panel-sub', null, sub) : null,
      actions.filter(Boolean).length ? h('div.ly-panel-actions', null, ...actions.filter(Boolean)) : null,
    ].filter(Boolean));
    panel.hidden = false;
    note.hidden = true;
    return;
  }

  panel.hidden = true;

  // A quiet note in the corner when the lines are there but not word-timed.
  let text = '';
  let action = null;
  if (busy === 'time') text = 'Starting the engine…';
  else if (busy === 'find') text = 'Looking for lyrics…';
  else if (status.kind === 'timing' || status.kind === 'queued') text = queueText(status);
  else if (status.kind === 'searching') text = 'Looking for lyrics…';
  else if (status.kind === 'error') text = status.message || 'The last step failed';
  else if (status.timing === 'lines') {
    text = 'Synced by line';
    action = engine ? h('button.ly-note-btn', { onclick: () => timeWords() }, 'Time the words')
      : h('span.ly-note-hint', null, 'Word timing can be added in Settings');
  } else if (status.timing === 'none') {
    text = 'Not synced';
    action = engine ? h('button.ly-note-btn', { onclick: () => timeWords() }, 'Time the words')
      : h('span.ly-note-hint', null, 'Word timing can be added in Settings');
  }
  if (!text) { note.hidden = true; return; }
  note.className = 'ly-note' + (status.kind === 'timing' || status.kind === 'queued' || busy ? ' is-working' : '') + (status.kind === 'error' ? ' is-error' : '');
  note.replaceChildren(...[h('span', null, text), action].filter(Boolean));
  note.hidden = false;
}

async function timeWords() {
  if (!session) return;
  const result = await session.time();
  if (!result && snapshot?.error) toast(snapshot.error.message || 'Couldn’t start the engine', 'warn');
}

/* ------------------------------------------------------------------ menu --- */

function toggleMenu() {
  if (dom.menu.hidden) showMenu();
  else hideMenu();
}

function hideMenu() {
  if (!dom || dom.menu.hidden) return;
  dom.menu.hidden = true;
  dom.more.classList.remove('is-on');
}

const fmtOffset = (ms) => (ms > 0 ? '+' : ms < 0 ? '−' : '') + Math.abs(ms) + ' ms';

function showMenu() {
  renderMenu();
  dom.menu.hidden = false;
  dom.more.classList.add('is-on');
}

function renderMenu() {
  const snap = snapshot;
  const model = snap?.model;
  const timed = model && model.timing !== 'none';
  const engine = snap?.status?.engineInstalled;
  const offset = snap?.offsetMs || 0;

  const nudge = (delta, label) => h('button.ly-step', {
    title: `${delta > 0 ? 'Later' : 'Earlier'} by ${Math.abs(delta)} ms`,
    onclick: () => { session?.nudgeOffset(delta); queueMicrotask(renderMenu); },
  }, label);

  const sections = [];
  if (timed) {
    sections.push(h('div.ly-menu-sec', null,
      h('div.ly-menu-label', null, 'Sync for this song'),
      h('div.ly-offset', null,
        nudge(-250, '−250'),
        nudge(-50, '−50'),
        h('output.ly-offset-value', { class: offset ? 'is-set' : '' }, fmtOffset(offset)),
        nudge(50, '+50'),
        nudge(250, '+250'),
      ),
      h('div.ly-menu-hint', null,
        h('span', null, 'Words early? Go +. Late? Go −.'),
        offset ? h('button.link-btn', { onclick: () => { session?.setOffset(0); queueMicrotask(renderMenu); } }, 'Reset') : null,
      ),
    ));
  }

  const item = (label, iconName, onclick) => h('button.ly-menu-item', { role: 'menuitem', onclick: () => { hideMenu(); onclick(); } }, icon(iconName), h('span', null, label));
  const words = model?.timing === 'words';
  sections.push(h('div.ly-menu-sec', null,
    item('Find lyrics again', 'refresh', () => session?.find(true)),
    item(model ? 'Edit or paste lyrics…' : 'Paste lyrics…', 'plus', openPaste),
    engine ? item(words ? 'Time the words again' : 'Time the words', 'wave', () => timeWords()) : null,
  ));

  const source = snap?.state?.text?.source;
  const from = { lrclib: 'LRCLIB', genius: 'Genius', manual: 'you', transcribed: 'the engine' }[model?.textSource || source];
  const timing = { words: 'timed word by word', lines: 'timed by line', none: 'not timed' }[model?.timing];
  if (from || timing) {
    sections.push(h('div.ly-menu-foot', null, [from ? `Words from ${from}` : '', timing].filter(Boolean).join(' · ')));
  }
  dom.menu.replaceChildren(...sections);
}

/* ----------------------------------------------------------------- paste --- */

function openPaste() {
  if (!session) return;
  const existing = snapshot?.state?.text?.plain || '';
  const area = h('textarea.field.ly-paste', {
    rows: 14,
    spellcheck: false,
    placeholder: 'One line per sung line.\nA blank line between verses.',
  });
  area.value = existing;
  const save = async () => {
    const text = area.value.replace(/\r\n/g, '\n').trim();
    if (!text) { area.focus(); return; }
    closeModal();
    const result = await session?.saveText(text);
    if (result) toast('Lyrics saved', 'check');
    else toast(snapshot?.error?.message || 'Couldn’t save the lyrics', 'warn');
  };
  area.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); save(); }
  });
  const track = current();
  openModal(
    h('h2', null, existing ? 'Edit lyrics' : 'Paste lyrics'),
    h('p.sub', null, track ? `For “${track.title}”. Any timing made from the old words is dropped.` : 'Any timing made from the old words is dropped.'),
    area,
    h('div.modal-actions', null,
      h('button.pill', { onclick: closeModal }, 'Cancel'),
      h('button.pill.pill--primary', { onclick: save }, 'Save'),
    ),
  );
  setTimeout(() => area.focus(), 40);
}

/* ----------------------------------------------------- keys + full screen --- */

function onKey(event) {
  if (event.key !== 'Escape') return;
  const modal = document.getElementById('modal');
  if (modal && !modal.hidden) return;                 // the dialog closes first
  if (!dom.menu.hidden) { hideMenu(); event.stopPropagation(); return; }
  event.stopPropagation();
  closeLyrics();
}

function toggleFullscreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
  } else {
    document.documentElement.requestFullscreen?.({ navigationUI: 'hide' })
      .then(() => { enteredFullscreen = true; })
      .catch(() => toast('Full screen isn’t available here', 'warn'));
  }
}

function onFullscreen() {
  const on = Boolean(document.fullscreenElement);
  dom.full.replaceChildren(icon(on ? 'shrink' : 'expand'));
  dom.full.title = on ? 'Leave full screen' : 'Full screen';
  document.body.classList.toggle('ly-fullscreen', on);
  if (on) startIdleWatch();
  else { stopIdleWatch(); setIdle(false); }
}

/*
 * In full screen the controls (and the playbar) fade away while the mouse is
 * still. One listener that only stamps a time, one timer that checks it.
 */
function onMouseMove() {
  lastMove = performance.now();
  if (document.body.classList.contains('ly-idle')) setIdle(false);
  if (!idleTimer) idleTimer = setTimeout(checkIdle, IDLE_MS);
}

function checkIdle() {
  idleTimer = 0;
  const quiet = performance.now() - lastMove;
  if (quiet >= IDLE_MS - 20) {
    if (dom.menu.hidden && !dom.root.querySelector('.ly-head:hover')) setIdle(true);
    return;
  }
  idleTimer = setTimeout(checkIdle, IDLE_MS - quiet);
}

function startIdleWatch() {
  document.addEventListener('mousemove', onMouseMove, { passive: true });
  lastMove = performance.now();
  clearTimeout(idleTimer);
  idleTimer = setTimeout(checkIdle, IDLE_MS);
}

function stopIdleWatch() {
  document.removeEventListener('mousemove', onMouseMove);
  clearTimeout(idleTimer);
  idleTimer = 0;
}

function setIdle(on) {
  document.body.classList.toggle('ly-idle', on);
}
