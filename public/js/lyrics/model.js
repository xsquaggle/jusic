/**
 * Lyrics data for the view: the server API, and a "session" that follows one
 * track's lyrics while the view shows it (fetching, reacting to live events,
 * applying offsets, running the automatic find/time steps).
 *
 * The maths of the timed record itself lives in timeline.js, so the Node tests
 * can reach it without a DOM.
 */

import { normalise } from './timeline.js';
import { on } from './events.js';
import { store, onChange as onStoreChange } from '../store.js';

export { normalise };

/* ------------------------------------------------------------------ api --- */

async function call(path, { method = 'GET', body } = {}) {
  const options = { method, headers: {} };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const res = await fetch(path, options);
  let data = null;
  try { data = await res.json(); } catch { /* empty or not JSON */ }
  if (!res.ok) {
    const err = new Error(data?.message || data?.error || `${res.status} ${res.statusText}`);
    err.status = res.status;
    err.body = data;
    throw err;
  }
  return data;
}

const one = (id) => '/api/lyrics/' + encodeURIComponent(id);

/** Thin wrappers over the routes in design/LYRICS_PLAN.md ("Server API"). */
export const lyricsApi = {
  get: (id) => call(one(id)),
  find: (id, force = false) => call(one(id) + '/find', { method: 'POST', body: { force } }),
  time: (id) => call(one(id) + '/time', { method: 'POST', body: {} }),
  saveText: (id, plain) => call(one(id) + '/text', { method: 'PUT', body: { plain } }),
  setOffset: (id, offsetMs) => call(one(id) + '/offset', { method: 'PUT', body: { offsetMs } }),
  forget: (id) => call(one(id), { method: 'DELETE' }),
  overview: () => call('/api/lyrics'),
  batch: () => call('/api/lyrics/batch', { method: 'POST', body: { scope: 'all' } }),
  batchStop: () => call('/api/lyrics/batch/stop', { method: 'POST', body: {} }),
  installEngine: () => call('/api/lyrics/engine/install', { method: 'POST', body: {} }),
  checkEngine: () => call('/api/lyrics/engine'),
};

/* --------------------------------------------------------------- status --- */

export const STAGE_NAMES = {
  'load-separator': 'Loading the vocal splitter',
  separate: 'Separating the vocals',
  'load-whisper': 'Loading the word aligner',
  align: 'Lining up the words',
  transcribe: 'Listening for the words',
  write: 'Saving',
};

export const stageName = (stage) => STAGE_NAMES[stage] || (stage ? String(stage).replace(/-/g, ' ') : '');

/**
 * What the view should say about a track, in one object (renderers get it too).
 * kind: loading | searching | missing | instrumental | queued | timing | error | ready
 */
export function deriveStatus(state, model, { loading = false, error = null } = {}) {
  const engineInstalled = Boolean(state?.engine?.installed);
  const phase = state?.status?.phase || 'idle';
  const base = {
    kind: 'ready',
    timing: model?.timing || null,
    hasLyrics: Boolean(model),
    engineInstalled,
    stage: state?.status?.stage || null,
    position: Number.isFinite(state?.status?.position) ? state.status.position : null,
    message: state?.status?.message || null,
    source: state?.text?.source || null,
  };
  if (error && !state) return { ...base, kind: 'error', message: error.message || String(error) };
  if (!state) return { ...base, kind: 'loading' };
  if (phase === 'error') return { ...base, kind: 'error' };
  if (phase === 'timing') return { ...base, kind: 'timing' };
  if (phase === 'queued') return { ...base, kind: 'queued' };
  if (phase === 'searching') return { ...base, kind: 'searching' };
  if (model) return base;
  if (state.text?.instrumental) return { ...base, kind: 'instrumental' };
  if (loading || !state.text) return { ...base, kind: 'searching' };
  return { ...base, kind: 'missing' };
}

/* -------------------------------------------------------------- session --- */

/**
 * Follow one track's lyrics.
 * @param {string} trackId
 * @param {(snapshot: object) => void} onUpdate  called with
 *   { id, state, model, status, offsetMs, error, busy }
 * @returns session with actions (each resolves to the new LyricsState, or null
 *   on failure, with the error in the next snapshot); call close() when the
 *   view stops showing the track.
 */
export function openSession(trackId, onUpdate) {
  let state = null;            // last LyricsState from the server
  let model = null;
  let error = null;
  let loading = true;
  let busy = '';               // an action in flight: 'find' | 'time' | 'text' | ''
  let pendingOffset = null;    // a nudge not saved yet (ms), shown straight away
  let closed = false;
  let triedFind = false;
  let triedTime = false;
  let refetchTimer = 0;
  let offsetTimer = 0;
  let request = 0;
  let globalOffset = Number(store.settings.lyricsOffsetMs) || 0;

  const ownOffset = () => (pendingOffset ?? state?.lyrics?.offsetMs ?? 0);

  function rebuild() {
    model = normalise(state?.lyrics, { globalOffsetMs: globalOffset, offsetMs: pendingOffset ?? undefined });
  }

  function publish() {
    if (closed) return;
    onUpdate({
      id: trackId,
      state,
      model,
      status: deriveStatus(state, model, { loading, error }),
      offsetMs: ownOffset(),
      globalOffsetMs: globalOffset,
      error,
      busy,
    });
  }

  function accept(next) {
    if (closed || !next) return;
    state = next;
    error = null;
    if (pendingOffset !== null && next.lyrics && next.lyrics.offsetMs === pendingOffset) pendingOffset = null;
    rebuild();
    publish();
    automatic();
  }

  async function load() {
    const token = ++request;
    try {
      const next = await lyricsApi.get(trackId);
      if (token !== request) return;
      loading = false;
      accept(next);
    } catch (err) {
      if (token !== request || closed) return;
      loading = false;
      error = err;
      publish();
    }
  }

  /** The steps that happen on their own: look for text once; time words if asked to. */
  function automatic() {
    if (!state || busy) return;
    const phase = state.status?.phase || 'idle';
    if (phase !== 'idle') return;
    if (!state.text && !triedFind) {
      triedFind = true;
      run('find', () => lyricsApi.find(trackId, false));
      return;
    }
    const hasText = state.text && state.text.source !== 'none' && !state.text.instrumental;
    if (store.settings.lyricsAutoTime && state.engine?.installed && hasText &&
        state.lyrics?.timing !== 'words' && !triedTime) {
      triedTime = true;
      run('time', () => lyricsApi.time(trackId));
    }
  }

  async function run(kind, action) {
    busy = kind;
    error = null;
    publish();
    try {
      const next = await action();
      busy = '';
      if (next && next.id !== undefined) accept(next);
      else { publish(); load(); }
      return next;
    } catch (err) {
      busy = '';
      error = err;
      publish();
      return null;              // the error is in the snapshot; callers needn't catch
    }
  }

  // Live updates: refetch when the server says this track changed. A burst of
  // stage events collapses into one request.
  const offLive = on('lyrics', (data) => {
    if (closed || !data || data.id !== trackId) return;
    clearTimeout(refetchTimer);
    refetchTimer = setTimeout(load, 120);
  });

  const offSettings = onStoreChange((what) => {
    if (what !== 'settings' || closed) return;
    const next = Number(store.settings.lyricsOffsetMs) || 0;
    if (next === globalOffset) return;
    globalOffset = next;
    rebuild();
    publish();
  });

  load();
  queueMicrotask(publish);      // "loading", once the caller holds the session

  return {
    id: trackId,
    get state() { return state; },
    get model() { return model; },

    refresh: load,
    find: (force = true) => run('find', () => lyricsApi.find(trackId, force)),
    time: () => run('time', () => lyricsApi.time(trackId)),
    saveText: (plain) => run('text', () => lyricsApi.saveText(trackId, plain)),
    forget: () => run('forget', async () => { await lyricsApi.forget(trackId); triedFind = true; return null; }),

    /** Nudge this song's offset; shown at once, saved after a short pause. */
    nudgeOffset(deltaMs) { this.setOffset(ownOffset() + deltaMs); },
    setOffset(ms) {
      if (!state?.lyrics) return;
      pendingOffset = Math.max(-10000, Math.min(10000, Math.round(ms)));
      rebuild();
      publish();
      clearTimeout(offsetTimer);
      const value = pendingOffset;
      offsetTimer = setTimeout(async () => {
        try {
          accept(await lyricsApi.setOffset(trackId, value));
        } catch (err) {
          error = err;
          publish();
        }
      }, 450);
    },

    close() {
      closed = true;
      request++;
      clearTimeout(refetchTimer);
      // A nudge still waiting to be saved goes now rather than being lost.
      if (offsetTimer && pendingOffset !== null) {
        clearTimeout(offsetTimer);
        lyricsApi.setOffset(trackId, pendingOffset).catch(() => {});
      }
      offLive();
      offSettings();
    },
  };
}
