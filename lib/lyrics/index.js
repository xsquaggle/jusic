'use strict';
/**
 * Lyrics: the server side (design/LYRICS_PLAN.md is the contract).
 *
 * Finds the words (LRCLIB, then Genius), keeps them under data/lyrics/, runs
 * the Python engine to time every word, and answers the /api/lyrics routes.
 * GPU work starts only when asked: Time on a song, "prepare every song", or
 * the (default off) setting to time songs as they're opened.
 */

const fs = require('fs');
const path = require('path');

const { LyricsStore } = require('./store');
const { Lrclib } = require('./lrclib');
const { Genius } = require('./genius');
const { Engine } = require('./engine');
const { TimingQueue } = require('./queue');
const { cleanTitle, splitArtists } = require('./match');
const { cleanLyricsText, plainFromSynced, sameLyrics } = require('./text');

// Albums that are really shelves in this archive; LRCLIB has never heard of them.
const NOT_AN_ALBUM = /\b(?:unreleased|sessions?|leaks?|snippets?|unknown|misc)\b/i;
const NETWORK_GIVE_UP = 5;          // consecutive failed lookups before a batch stops searching
const GENIUS_GIVE_UP = 3;           // consecutive Genius refusals before a batch stops asking it
const OFFSET_LIMIT_MS = 60000;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const timingOfKind = { words: 'words', lines: 'lines', text: 'none' };

/**
 * "Juice WRLD - Hemi" -> "Hemi": a file named "<artist> - <title>" with no title
 * tag keeps the artist in its title, and the lyric sites only know the title.
 */
function withoutArtistPrefix(title, artists) {
  const m = /^(.+?)\s+[-\u2013\u2014]\s+(.+)$/.exec(title);
  if (!m) return title;
  const head = splitArtists(m[1]);  // same normalisation as `artists`
  return head.length > 0 && head.every((a) => artists.includes(a)) ? m[2].trim() : title;
}

class LyricsService {
  /**
   * @param {object} o
   * @param {string} o.root            the jusic folder
   * @param {string} o.dataDir         data/ (records go in data/lyrics)
   * @param {object} o.library         the Library
   * @param {() => object} o.getSettings  state.settings
   * @param {(event: string, data: object) => void} o.emit  live events
   * @param {object} [o.config]        config.json (lyricsPython, lyricsLanguage, lyricsOptions)
   * @param {object} [o.env]
   * @param {Function} [o.fetch]
   * @param {object} [o.engine]        Engine options (tests)
   * @param {number} [o.gapMs]         pause between requests to one site
   */
  constructor({ root, dataDir, library, getSettings = () => ({}), emit = () => {}, config = {}, env = process.env, fetch = globalThis.fetch, engine = {}, gapMs }) {
    this.root = root;
    this.library = library;
    this.getSettings = getSettings;
    this.emit = emit;
    this.config = config;

    const gap = gapMs ?? (env.JUSIC_LYRICS_GAP_MS != null ? Number(env.JUSIC_LYRICS_GAP_MS) : null);
    this.store = new LyricsStore({ dir: path.join(dataDir, 'lyrics'), library });
    this.lrclib = new Lrclib({ fetch, base: env.JUSIC_LRCLIB_BASE || config.lyricsLrclibBase || undefined, ...(gap != null ? { gapMs: gap } : {}) });
    this.genius = new Genius({ fetch, base: env.JUSIC_GENIUS_BASE || config.lyricsGeniusBase || undefined, ...(gap != null ? { gapMs: gap * 3 } : {}) });
    this.engine = new Engine({
      root,
      env,
      python: config.lyricsPython || env.JUSIC_LYRICS_PYTHON || undefined,
      ...engine,
    });
    this.queue = new TimingQueue({
      engine: this.engine,
      buildJob: (id) => this.#buildJob(id),
      onJobFinished: (id, outcome) => this.#jobFinished(id, outcome),
      onTrackStatus: (id) => this.#emitTrack(id),
      onChange: () => this.#emitQueue(),
      options: () => (config.lyricsOptions && typeof config.lyricsOptions === 'object' ? config.lyricsOptions : {}),
    });

    this.status = new Map();        // owner id -> { phase: 'searching' | 'error', message }
    this.finding = new Map();       // owner id -> in-flight text lookup
    this.batch = null;
    this.closed = false;
    this.commonArtist = { for: null, value: null };
  }

  /* -------------------------------------------------------------- helpers --- */

  #settings() {
    const s = this.getSettings();
    return s && typeof s === 'object' ? s : {};
  }

  #track(id) {
    const track = typeof id === 'string' ? this.library.get(id) : null;
    if (!track) throw httpError(404, 'Unknown track');
    return track;
  }

  /** The track whose files a track's writes go to (a copy's original). */
  #owner(track) {
    return this.library.get(this.store.ownerId(track)) || track;
  }

  /** The most common artist in the library: the stand-in for untagged leaks. */
  #mostCommonArtist() {
    if (this.commonArtist.for === this.library.scannedAt && this.commonArtist.size === this.library.tracks.length) {
      return this.commonArtist.value;
    }
    const counts = new Map();
    for (const t of this.library.tracks) {
      const a = t.artist || t.albumArtist;
      if (a) counts.set(a, (counts.get(a) || 0) + 1);
    }
    let best = null;
    for (const [a, n] of counts) if (!best || n > best[1]) best = [a, n];
    this.commonArtist = { for: this.library.scannedAt, size: this.library.tracks.length, value: best ? best[0] : null };
    return this.commonArtist.value;
  }

  /** What to search for. */
  query(track) {
    const artistTag = track.artist || track.albumArtist || this.#mostCommonArtist() || null;
    // "Juice WRLD, Marshmello": search with the lead artist, accept any of them.
    const lead = artistTag ? artistTag.split(/\s*(?:,|;|\/|&|\bfeat\.?|\bft\.?)\s*/i).filter(Boolean)[0] || artistTag : null;
    const artists = [...new Set([...splitArtists(artistTag || ''), ...(track.features || []).flatMap(splitArtists)])];
    const title = cleanTitle(withoutArtistPrefix(track.title || '', artists));
    const titles = [title];
    for (const alt of [track.tagTitle, ...(track.aka || [])]) {
      const c = alt ? cleanTitle(alt) : '';
      if (c && !titles.includes(c)) titles.push(c);
    }
    const album = track.album && !NOT_AN_ALBUM.test(track.album) && !/^\(.*\)$/.test(track.album) ? track.album : null;
    return {
      title,
      titles,
      artist: lead,
      artists,
      album,
      duration: track.duration > 0 ? track.duration : null,
      instrumental: (track.qualifiers || []).some((q) => /instrumental/i.test(q)),
    };
  }

  /* --------------------------------------------------------------- status --- */

  #statusOf(track) {
    const owner = this.store.ownerId(track);
    const q = this.queue.statusOf(owner) || (owner !== track.id ? this.queue.statusOf(track.id) : null);
    if (q) return q;
    const s = this.status.get(owner) || this.status.get(track.id);
    return s ? { ...s } : { phase: 'idle' };
  }

  #engineState() {
    const info = this.engine.info();
    // Never checked this interpreter (first run after an install, say): check
    // once in the background. It doesn't touch the GPU and it's remembered.
    if (info.installed && !info.checked && !this.engine.checking) {
      this.engine.check().then(() => this.#emitQueue()).catch(() => {});
    }
    return info;
  }

  #emitTrack(id) {
    for (const rid of this.store.relatedIds(id)) {
      const track = this.library.get(rid);
      if (!track) continue;
      const status = this.#statusOf(track);
      const data = { id: rid, phase: status.phase, timing: timingOfKind[this.store.kindOf(track)] || null };
      if (status.stage) data.stage = status.stage;
      if (status.message) data.message = status.message;
      this.emit('lyrics', data);
    }
  }

  #emitQueue() {
    this.emit('lyrics-queue', this.#queueOverview());
  }

  #queueOverview() {
    const q = this.queue.overview();
    q.batch = this.batch ? { ...this.batch } : null;
    return q;
  }

  /* ---------------------------------------------------------------- state --- */

  async #stateOf(track) {
    const resolved = await this.store.resolve(track);
    return {
      id: track.id,
      lyrics: resolved.lyrics,
      text: resolved.text,
      status: this.#statusOf(track),
      engine: { installed: this.#engineState().installed },
      sharedFrom: resolved.from !== track.id ? resolved.from : null,
    };
  }

  /** GET /api/lyrics/:id. With the auto-time setting on, also queues the song. */
  async state(id) {
    const track = this.#track(id);
    const state = await this.#stateOf(track);
    if (this.#settings().lyricsAutoTime === true) this.#autoTime(track, state);
    return state;
  }

  #autoTime(track, state) {
    if (state.lyrics && state.lyrics.timing === 'words') return;
    if (state.text && state.text.instrumental) return;
    const owner = this.#owner(track);
    if (this.queue.has(owner.id) || this.status.get(owner.id)?.phase === 'error') return;
    if (!this.engine.info().installed) return;
    (async () => {
      if (!this.engine.info().checked) {
        await this.engine.check();
        if (!this.engine.info().installed) return;
      }
      if (!state.text) await this.#findText(owner);
      if (!this.queue.has(owner.id)) this.queue.enqueue([owner.id], { front: true });
    })().catch((err) => console.error('lyrics: auto-time failed:', err));
  }

  /* ----------------------------------------------------------------- text --- */

  /**
   * Try LRCLIB, then Genius.
   * @returns {Promise<{result: ?object, skipped: string[]}>} `skipped` names a
   *   source that couldn't be asked. Only LRCLIB failing makes the whole lookup
   *   "try later" (it throws): when Genius alone is unreachable or blocks us,
   *   the song still counts as searched, so it can be transcribed, and the
   *   note lets a later lookup ask Genius again.
   */
  async #lookup(query, { genius = true } = {}) {
    let lrclibFailure = null;
    try {
      const r = await this.lrclib.find(query);
      if (r.status === 'found') return { result: r.result, skipped: [] };
    } catch (err) {
      if (!err.tryLater) throw err;
      lrclibFailure = err;
    }
    const skipped = [];
    if (this.#settings().lyricsGenius !== false) {
      if (!genius) skipped.push('genius');
      else {
        try {
          const r = await this.genius.find(query);
          if (r.status === 'found') return { result: r.result, skipped: [] };
        } catch (err) {
          if (!err.tryLater) throw err;
          skipped.push('genius');
          if (lrclibFailure) throw lrclibFailure;
        }
      }
    }
    if (lrclibFailure) throw lrclibFailure;
    return { result: null, skipped };
  }

  /**
   * Look for a track's text and save what's found. Concurrent calls for the
   * same track share one lookup.
   * @param {{genius?: boolean}} [opts] genius: false skips Genius (a batch
   *   that keeps being refused there)
   * @returns {Promise<{outcome: 'found'|'notfound'|'trylater'|'failed', skipped: string[]}>}
   */
  #findText(owner, opts = {}) {
    if (this.finding.has(owner.id)) return this.finding.get(owner.id);
    const job = (async () => {
      this.status.set(owner.id, { phase: 'searching' });
      this.#emitTrack(owner.id);
      const query = this.query(owner);
      const asked = { title: query.title, artist: query.artist, duration: query.duration };
      try {
        const { result, skipped } = await this.#lookup(query, opts);
        // The server is closing (or a test is tearing down): a lookup that
        // answers now must not write into a data folder that may be gone.
        if (this.closed) return { outcome: 'failed', skipped };
        const old = await this.store.readText(owner.id);
        if (result) {
          const fresh = await this.store.writeText(owner.id, { ...result, query: asked });
          const before = old ? old.plain || plainFromSynced(old.synced) : null;
          const after = fresh.plain || plainFromSynced(fresh.synced);
          // Word timing shows the words it was made from: new words, old timing goes.
          if (!sameLyrics(before, after)) await this.store.remove(owner.id, { text: false, timed: true });
          this.status.delete(owner.id);
          return { outcome: 'found', skipped };
        }
        // Nothing anywhere. A forced retry that comes up empty keeps the text we had.
        if (!old || old.source === 'none') {
          await this.store.writeText(owner.id, { source: 'none', query: asked, skipped });
        }
        this.status.delete(owner.id);
        return { outcome: 'notfound', skipped };
      } catch (err) {
        if (err.tryLater) {
          this.status.set(owner.id, { phase: 'error', message: err.message + '. Try again later.' });
          return { outcome: 'trylater', skipped: [] };
        }
        console.error('lyrics: lookup failed:', err);
        this.status.set(owner.id, { phase: 'error', message: 'Looking for lyrics failed: ' + err.message });
        return { outcome: 'failed', skipped: [] };
      } finally {
        this.finding.delete(owner.id);
        this.#emitTrack(owner.id);
      }
    })();
    this.finding.set(owner.id, job);
    return job;
  }

  /** A "nothing found" that couldn't ask every source: worth asking again. */
  #worthRetrying(text) {
    return Boolean(text && text.source === 'none' && Array.isArray(text.skipped) && text.skipped.length &&
      !(text.skipped.length === 1 && text.skipped[0] === 'genius' && this.#settings().lyricsGenius === false));
  }

  /** POST /api/lyrics/:id/find */
  async find(id, { force = false } = {}) {
    const track = this.#track(id);
    if (!force) {
      const resolved = await this.store.resolve(track);
      if (resolved.text && !this.#worthRetrying(resolved.text)) return this.#stateOf(track);
    }
    await this.#findText(this.#owner(track));
    return this.#stateOf(track);
  }

  /** PUT /api/lyrics/:id/text: the owner's own words. */
  async setText(id, plain) {
    if (typeof plain !== 'string') throw httpError(400, 'Expected { "plain": "…" }');
    if (plain.length > 200000) throw httpError(413, 'That is a lot of lyrics');
    const owner = this.#owner(this.#track(id));
    const cleaned = cleanLyricsText(plain);
    const [old, timed] = await Promise.all([this.store.readText(owner.id), this.store.readTimed(owner.id)]);
    const before = old ? old.plain || plainFromSynced(old.synced) : null;
    const keepTiming = Boolean(timed && old && cleaned && sameLyrics(before, cleaned) && timed.textSource !== 'transcribed');
    await this.store.setManualText(owner.id, cleaned, { keepTiming });
    this.status.delete(owner.id);
    this.#emitTrack(owner.id);
    return this.#stateOf(this.#track(id));
  }

  /** PUT /api/lyrics/:id/offset */
  async setOffset(id, offsetMs) {
    const n = Number(offsetMs);
    if (offsetMs == null || offsetMs === '' || !Number.isFinite(n)) throw httpError(400, 'Expected { "offsetMs": <number> }');
    const value = Math.round(Math.max(-OFFSET_LIMIT_MS, Math.min(OFFSET_LIMIT_MS, n)));
    const track = this.#track(id);
    const resolved = await this.store.resolve(track);
    if (!resolved.lyrics) throw httpError(404, 'There are no lyrics to shift yet');
    await this.store.setOffset(resolved.from, value);
    this.#emitTrack(resolved.from);
    return this.#stateOf(track);
  }

  /** DELETE /api/lyrics/:id: forget the words and the timing. */
  async remove(id) {
    const track = this.#track(id);
    const owner = this.#owner(track);
    await this.store.index();
    for (const tid of new Set([owner.id, track.id])) {
      await this.store.remove(tid);
      this.status.delete(tid);
    }
    this.#emitTrack(owner.id);
    return { ok: true };
  }

  /* --------------------------------------------------------------- timing --- */

  async #engineReady() {
    if (this.engine.info().installed && !this.engine.info().checked) await this.engine.check();
    return this.engine.info().installed;
  }

  /** POST /api/lyrics/:id/time: to the front of the queue. */
  async time(id) {
    const track = this.#track(id);
    if (!(await this.#engineReady())) {
      const info = this.engine.info();
      throw httpError(409, info.error && info.error !== 'not installed'
        ? 'The lyrics engine is not working: ' + info.error
        : 'The lyrics engine is not installed. Install it from Settings first.');
    }
    const owner = this.#owner(track);
    const resolved = await this.store.resolve(track);
    // Text first, if nobody has looked yet: aligning known words beats guessing them.
    if (!resolved.text) await this.#findText(owner);
    this.status.delete(owner.id);
    this.queue.enqueue([owner.id], { front: true });
    return this.#stateOf(track);
  }

  async #buildJob(id) {
    const track = this.library.get(id);
    if (!track) return null;
    const audio = this.library.absPath(track);
    if (!audio || !fs.existsSync(audio)) throw new Error('The audio file is missing');
    const { text } = await this.store.resolve(track);
    const plain = text && !text.instrumental ? text.plain || plainFromSynced(text.synced) : null;
    const settings = this.#settings();
    return {
      id,
      audio,
      out: this.store.timedPath(id),
      text: plain,
      // Gaps are ours (they end a line); the engine only needs sung lines.
      synced: plain && text.synced ? text.synced.filter((l) => l.text.trim()) : null,
      textSource: plain ? text.source : null,
      language: settings.lyricsLanguage || this.config.lyricsLanguage || null,
      duration: track.duration || null,
    };
  }

  async #jobFinished(id, outcome) {
    if (outcome.ok) {
      await this.store.refresh(id);
      const timed = await this.store.readTimed(id);
      const own = await this.store.readText(id);
      if (!timed) {
        this.status.set(id, { phase: 'error', message: 'The engine finished but its lyrics file is missing or unreadable' });
      } else if (own && outcome.job && !sameLyrics(own.plain || plainFromSynced(own.synced), outcome.job.text)) {
        // The words changed while this ran (pasted, or found): the timing shows the old ones.
        await this.store.remove(id, { text: false, timed: true });
        this.status.delete(id);
      } else {
        this.status.delete(id);
      }
    } else {
      this.status.set(id, { phase: 'error', message: outcome.message || 'The engine could not time this song' });
    }
    this.#emitTrack(id);
  }

  /* ------------------------------------------------------------- overview --- */

  async overview() {
    await this.store.index();
    const counts = { words: 0, lines: 0, text: 0, none: 0, missing: 0 };
    for (const t of this.library.tracks) {
      if (t.duplicateOf && this.library.get(t.duplicateOf)) continue;   // shares its original's
      counts[this.store.kindOf(t)]++;
    }
    return { engine: this.#engineState(), queue: this.#queueOverview(), counts };
  }

  /** GET /api/lyrics/engine: check again and report. */
  async checkEngine() {
    await this.engine.check();
    this.#emitQueue();
    return this.engine.info();
  }

  /** POST /api/lyrics/engine/install (Windows). Runs in the background. */
  async install() {
    const running = this.engine.install((progress) => this.emit('lyrics-engine', progress));
    running.then(() => this.#emitQueue()).catch(() => {});
    return this.overview();
  }

  /* ---------------------------------------------------------------- batch --- */

  /** POST /api/lyrics/batch: text for every song, then word timing for every song. */
  async startBatch() {
    if (this.batch && this.batch.active) return this.overview();
    this.batch = {
      active: true,
      phase: 'text',
      total: 0,
      done: 0,
      found: 0,
      notFound: 0,
      failed: 0,
      queued: 0,
      stopped: false,
      message: null,
      startedAt: Date.now(),
    };
    this.#runBatch(this.batch).catch((err) => {
      console.error('lyrics: batch failed:', err);
      this.batch.message = 'Preparing lyrics stopped: ' + err.message;
    }).finally(() => {
      this.batch.active = false;
      if (this.batch.phase === 'text') this.batch.phase = this.batch.stopped ? 'stopped' : 'done';
      this.#emitQueue();
    });
    return this.overview();
  }

  /**
   * Songs that already have words are queued for timing straight away, and
   * every other song as soon as its lookup is done, so the GPU starts working
   * while the (deliberately slow) lookups carry on.
   */
  async #runBatch(batch) {
    await this.store.index();
    const tracks = this.library.tracks.filter((t) => !(t.duplicateOf && this.library.get(t.duplicateOf)));
    const engineReady = await this.#engineReady();
    if (!engineReady) batch.message = 'The lyrics engine is not installed, so only the text is being looked up.';

    const queueIfNeeded = (t) => {
      if (!engineReady || batch.stopped || !this.#needsTiming(t)) return;
      if (this.queue.enqueue([t.id])) batch.queued++;
    };

    const needsLookup = (t) => {
      if (this.store.kindOf(t) === 'missing') return true;
      const own = this.store.summary(t.id).text;
      return Boolean(own && own.retry && this.#worthRetrying({ source: own.source, skipped: own.retry }));
    };
    const needText = tracks.filter(needsLookup);
    const waitingForText = new Set(needText.map((t) => t.id));
    for (const t of tracks) if (!waitingForText.has(t.id)) queueIfNeeded(t);
    batch.total = needText.length;
    this.#emitQueue();

    let failuresInARow = 0;
    let geniusRefusals = 0;
    for (const track of needText) {
      if (batch.stopped) return;
      // A twin searched earlier in this batch may already cover it.
      if (needsLookup(track)) {
        const { outcome, skipped } = await this.#findText(track, { genius: geniusRefusals < GENIUS_GIVE_UP });
        if (outcome === 'found') batch.found++;
        else if (outcome === 'notfound') batch.notFound++;
        else batch.failed++;
        failuresInARow = outcome === 'trylater' ? failuresInARow + 1 : 0;
        if (geniusRefusals < GENIUS_GIVE_UP) geniusRefusals = skipped.includes('genius') ? geniusRefusals + 1 : 0;
        if (geniusRefusals === GENIUS_GIVE_UP && !batch.geniusSkipped) {
          batch.geniusSkipped = true;
          batch.message = [batch.message, "Genius isn't answering, so this run only asks LRCLIB. Those songs will be tried on Genius again next time."].filter(Boolean).join(' ');
        }
      }
      // Songs whose lookup couldn't run are not timed: they wait for a later
      // batch, so they get aligned to real words once the sites answer again.
      queueIfNeeded(track);
      batch.done++;
      this.#emitQueue();
      if (failuresInARow >= NETWORK_GIVE_UP) {
        batch.message = [batch.message, "The lyrics sites can't be reached right now, so the search stopped early."].filter(Boolean).join(' ');
        break;
      }
    }
    if (batch.stopped) return;
    batch.phase = batch.queued && engineReady ? 'timing' : 'done';
  }

  /**
   * Whether "prepare every song" should time a track. Songs with no text are
   * included (transcribing is the point for leaks); songs never searched,
   * instrumentals, songs with word timing, and songs showing a twin's lyrics
   * (the twin gets timed, this one borrows it) are not.
   */
  #needsTiming(t) {
    if (this.queue.has(t.id)) return false;
    if (this.store.sourceIdSync(t) !== t.id) return false;
    const s = this.store.summary(t.id);
    if (!s.text && !s.timed) return false;
    if (s.timed && s.timed.timing === 'words') return false;
    if (s.text && s.text.instrumental && !s.text.plain && !s.text.synced) return false;
    return true;
  }

  /** POST /api/lyrics/batch/stop */
  async stopBatch() {
    if (this.batch && this.batch.active) {
      this.batch.stopped = true;
      this.batch.phase = 'stopped';
    } else if (this.batch && this.batch.phase === 'timing') {
      this.batch.phase = 'stopped';
    }
    this.queue.stop();
    return this.overview();
  }

  /** Server shutdown: no worker or installer outlives the server. */
  shutdown() {
    this.closed = true;
    if (this.batch && this.batch.active) this.batch.stopped = true;
    this.queue.kill();
    this.engine.stopAll();
  }
}

module.exports = { LyricsService, httpError };
