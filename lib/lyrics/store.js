'use strict';
/**
 * The lyrics cache under data/lyrics/ (formats in design/LYRICS_PLAN.md):
 *
 *   <id>.text.json   where the words came from (text record)
 *   <id>.json        word timing from the engine (timed record)
 *
 * The record the view shows is built here from whichever of those exist:
 * word timing, else LRCLIB's line times, else plain text. A copy of a song
 * with nothing of its own borrows from its twin (the original it duplicates,
 * or another file of the same song within 1.5 s), so a library full of
 * "X - Copy" files doesn't need everything found and timed twice.
 */

const fsp = require('fs/promises');
const path = require('path');

const { plainFromSynced } = require('./text');

const TWIN_SECONDS = 1.5;
const round3 = (n) => Math.round(n * 1000) / 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Write-then-rename, so a reader (or a crash) never sees half a file. */
async function writeJsonAtomic(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(value));
  // On Windows a virus scanner or the indexer can hold the target for a moment.
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(tmp, file);
      return;
    } catch (err) {
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
        await fsp.unlink(tmp).catch(() => {});
        throw err;
      }
      await sleep(40 * (attempt + 1));
    }
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return null;   // missing, or unreadable: either way there's nothing to use
  }
}

function validText(rec) {
  if (!rec || typeof rec !== 'object' || typeof rec.source !== 'string') return null;
  return {
    ...rec,
    plain: typeof rec.plain === 'string' && rec.plain.trim() ? rec.plain : null,
    synced: Array.isArray(rec.synced) && rec.synced.length
      ? rec.synced.filter((l) => l && Number.isFinite(l.t)).map((l) => ({ t: l.t, text: String(l.text || '') }))
      : null,
    instrumental: Boolean(rec.instrumental),
    offsetMs: Number.isFinite(rec.offsetMs) ? rec.offsetMs : 0,
  };
}

function validTimed(rec) {
  if (!rec || typeof rec !== 'object' || !Array.isArray(rec.lines)) return null;
  if (!rec.lines.every((l) => l && typeof l.text === 'string')) return null;
  const hasWords = rec.lines.some((l) => Array.isArray(l.words));
  return {
    ...rec,
    version: rec.version || 1,
    timing: ['words', 'lines', 'none'].includes(rec.timing) ? rec.timing : (hasWords ? 'words' : 'lines'),
    offsetMs: Number.isFinite(rec.offsetMs) ? rec.offsetMs : 0,
  };
}

function textSummary(rec) {
  if (!rec) return null;
  return {
    source: rec.source,
    plain: Boolean(rec.plain),
    synced: Boolean(rec.synced && rec.synced.some((l) => l.text)),
    instrumental: Boolean(rec.instrumental),
    // Sources a "nothing found" couldn't ask (so a later batch asks again).
    retry: Array.isArray(rec.skipped) && rec.skipped.length ? rec.skipped.slice() : null,
  };
}

/** What a summary says is worth showing (a "none" record only says we looked). */
function usefulSummary(s) {
  if (!s) return false;
  if (s.timed) return true;
  return Boolean(s.text && (s.text.plain || s.text.synced || s.text.instrumental));
}

/** words | lines | text | none | missing, as counted in the overview. */
function kindOfSummary(s) {
  if (s && s.timed) return s.timed.timing === 'words' ? 'words' : s.timed.timing === 'lines' ? 'lines' : 'text';
  if (s && s.text) {
    if (s.text.synced) return 'lines';
    if (s.text.plain) return 'text';
    return 'none';
  }
  return 'missing';
}

/* ------------------------------------------------- building what to show --- */

/** How long a line may stay lit when nothing says where it ends. */
function maxLineSeconds(text) {
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.max(6, words * 0.7 + 2);
}

/** Stanza starts from plain text, when it lines up one-to-one with the synced lines. */
function stanzaStartsFromPlain(plain, count) {
  if (!plain) return null;
  const starts = new Set();
  let index = 0;
  let blank = false;
  for (const line of plain.split('\n')) {
    if (!line.trim()) { blank = true; continue; }
    if (blank && index > 0) starts.add(index);
    blank = false;
    index++;
  }
  return index === count ? starts : null;
}

function linesFromSynced(synced, plain, duration) {
  const entries = [];
  let gapBefore = false;
  let anyGapStanza = false;
  for (const l of synced) {
    if (!l.text.trim()) {
      const prev = entries[entries.length - 1];
      if (prev && prev.gapAt == null) prev.gapAt = l.t;
      if (entries.length) gapBefore = true;
      continue;
    }
    entries.push({ t: l.t, text: l.text.trim(), stanza: gapBefore, gapAt: null });
    if (gapBefore) anyGapStanza = true;
    gapBefore = false;
  }
  if (!anyGapStanza) {
    const starts = stanzaStartsFromPlain(plain, entries.length);
    if (starts) entries.forEach((e, i) => { e.stanza = starts.has(i); });
  }

  return entries.map((entry, i) => {
    const cap = entry.t + maxLineSeconds(entry.text);
    const next = entries[i + 1];
    let e;
    if (entry.gapAt != null) e = entry.gapAt;
    else if (next) e = Math.min(next.t, cap);
    else e = duration > entry.t ? Math.min(duration, cap) : cap;
    return {
      t: round3(entry.t),
      e: round3(Math.max(entry.t, e)),
      text: entry.text,
      words: null,
      conf: null,
      stanza: entry.stanza,
    };
  });
}

function linesFromPlain(plain) {
  const out = [];
  let blank = false;
  for (const raw of plain.split('\n')) {
    const text = raw.trim();
    if (!text) { blank = true; continue; }
    out.push({ t: null, e: null, text, words: null, conf: null, stanza: blank && out.length > 0 });
    blank = false;
  }
  return out;
}

/**
 * The best record to show for a track: word timing, else LRCLIB line times,
 * else plain text, else null. Pure: nothing is read or written.
 */
function buildLyrics(textRec, timedRec, track) {
  if (timedRec) return timedRec;
  if (!textRec) return null;
  const base = {
    version: 1,
    trackId: track ? track.id : textRec.trackId,
    duration: track && track.duration ? track.duration : (textRec.query && textRec.query.duration) || null,
    textSource: textRec.source,
    offsetMs: textRec.offsetMs || 0,
    engine: null,
    createdAt: textRec.fetchedAt || null,
  };
  if (textRec.synced && textRec.synced.some((l) => l.text.trim())) {
    return { ...base, timing: 'lines', lines: linesFromSynced(textRec.synced, textRec.plain, base.duration) };
  }
  const plain = textRec.plain || plainFromSynced(textRec.synced);
  if (plain) return { ...base, timing: 'none', lines: linesFromPlain(plain) };
  return null;
}

/* --------------------------------------------------------------- the store --- */

class LyricsStore {
  /**
   * @param {{dir: string, library: {get(id): ?object, tracks: object[]}}} options
   */
  constructor({ dir, library }) {
    this.dir = dir;
    this.library = library;
    this.summaries = null;        // id -> { text, timed }, loaded on first need
    this.loading = null;
    this.twinIndex = null;        // dedupeKey -> tracks, rebuilt when the library rescans
    this.twinIndexFor = null;
  }

  textPath(id) { return path.join(this.dir, id + '.text.json'); }
  timedPath(id) { return path.join(this.dir, id + '.json'); }

  /* ----- summaries: what exists, without rereading every file each time --- */

  /**
   * Load the summary of every record once. Text records are small and read in
   * full; timed records are only listed (they're big, and only the engine
   * writes them, always with word timing). Reading one corrects its summary.
   */
  index() {
    if (this.summaries) return Promise.resolve(this.summaries);
    if (!this.loading) {
      this.loading = (async () => {
        const map = new Map();
        let names = [];
        try { names = await fsp.readdir(this.dir); } catch { /* nothing cached yet */ }
        const entry = (id) => {
          if (!map.has(id)) map.set(id, { text: null, timed: null });
          return map.get(id);
        };
        for (const name of names) {
          let m = /^([A-Za-z0-9]+)\.text\.json$/.exec(name);
          if (m) {
            const rec = validText(await readJson(path.join(this.dir, name)));
            if (rec) entry(m[1]).text = textSummary(rec);
            continue;
          }
          m = /^([A-Za-z0-9]+)\.json$/.exec(name);
          if (m) entry(m[1]).timed = { timing: 'words' };
        }
        this.summaries = map;
        this.loading = null;
        return map;
      })();
    }
    return this.loading;
  }

  summary(id) {
    return (this.summaries && this.summaries.get(id)) || { text: null, timed: null };
  }

  #setSummary(id, part, value) {
    if (!this.summaries) return;
    const s = this.summaries.get(id) || { text: null, timed: null };
    s[part] = value;
    if (!s.text && !s.timed) this.summaries.delete(id);
    else this.summaries.set(id, s);
  }

  /* ----------------------------------------------------- reading/writing --- */

  async readText(id) {
    const rec = validText(await readJson(this.textPath(id)));
    this.#setSummary(id, 'text', textSummary(rec));
    return rec;
  }

  async readTimed(id) {
    const rec = validTimed(await readJson(this.timedPath(id)));
    this.#setSummary(id, 'timed', rec ? { timing: rec.timing } : null);
    return rec;
  }

  /** Re-read both records from disk, e.g. after the engine wrote one. */
  async refresh(id) {
    await this.index();
    await Promise.all([this.readText(id), this.readTimed(id)]);
    return this.summary(id);
  }

  async writeText(id, fields) {
    const rec = {
      version: 1,
      trackId: id,
      source: fields.source,
      url: fields.url || null,
      fetchedAt: fields.fetchedAt || Date.now(),
      query: fields.query || null,
      plain: fields.plain || null,
      synced: fields.synced || null,
      instrumental: Boolean(fields.instrumental),
    };
    if (fields.match) rec.match = fields.match;
    if (Array.isArray(fields.skipped) && fields.skipped.length) rec.skipped = fields.skipped;
    if (fields.offsetMs) rec.offsetMs = fields.offsetMs;
    await writeJsonAtomic(this.textPath(id), rec);
    this.#setSummary(id, 'text', textSummary(validText(rec)));
    return validText(rec);
  }

  async writeTimed(id, rec) {
    await writeJsonAtomic(this.timedPath(id), rec);
    const valid = validTimed(rec);
    this.#setSummary(id, 'timed', valid ? { timing: valid.timing } : null);
    return valid;
  }

  async remove(id, { text = true, timed = true } = {}) {
    const gone = async (file) => {
      try { await fsp.unlink(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    };
    if (text) { await gone(this.textPath(id)); this.#setSummary(id, 'text', null); }
    if (timed) { await gone(this.timedPath(id)); this.#setSummary(id, 'timed', null); }
  }

  /* ------------------------------------------------------------- twins --- */

  #twins() {
    const lib = this.library;
    if (this.twinIndex && this.twinIndexFor === lib.scannedAt && this.twinIndexSize === lib.tracks.length) {
      return this.twinIndex;
    }
    const byKey = new Map();
    const copiesOf = new Map();
    for (const t of lib.tracks) {
      if (t.dedupeKey) {
        if (!byKey.has(t.dedupeKey)) byKey.set(t.dedupeKey, []);
        byKey.get(t.dedupeKey).push(t);
      }
      if (t.duplicateOf) {
        if (!copiesOf.has(t.duplicateOf)) copiesOf.set(t.duplicateOf, []);
        copiesOf.get(t.duplicateOf).push(t.id);
      }
    }
    this.twinIndex = { byKey, copiesOf };
    this.twinIndexFor = lib.scannedAt;
    this.twinIndexSize = lib.tracks.length;
    return this.twinIndex;
  }

  /**
   * Where writes for a track go: a marked copy writes to its original (the
   * same audio, so the same lyrics and the same timing); anything else to itself.
   */
  ownerId(track) {
    if (track.duplicateOf && this.library.get(track.duplicateOf)) return track.duplicateOf;
    return track.id;
  }

  /**
   * Tracks whose lyrics this one may borrow, best first: the original it is a
   * copy of, then copies of the same song (same dedupeKey) whose length is
   * within 1.5 s, closest first.
   */
  twinIds(track) {
    const { byKey, copiesOf } = this.#twins();
    const out = [];
    const add = (id) => { if (id && id !== track.id && !out.includes(id)) out.push(id); };
    if (track.duplicateOf) add(track.duplicateOf);
    for (const id of copiesOf.get(track.id) || []) add(id);
    if (track.dedupeKey && track.duration > 0) {
      const near = (byKey.get(track.dedupeKey) || [])
        .filter((t) => t.id !== track.id && t.duration > 0 && Math.abs(t.duration - track.duration) <= TWIN_SECONDS)
        .sort((a, b) => Math.abs(a.duration - track.duration) - Math.abs(b.duration - track.duration));
      for (const t of near) add(t.id);
    }
    return out;
  }

  /** Ids that show the same lyrics as `id` (for live events). */
  relatedIds(id) {
    const track = this.library.get(id);
    const out = [id];
    if (!track) return out;
    for (const other of this.twinIds(track)) {
      if (!out.includes(other)) out.push(other);
    }
    return out;
  }

  /** Which id's records a track shows: its own when they're useful, else a twin's. */
  async sourceIdFor(track) {
    await this.index();
    if (usefulSummary(this.summary(track.id))) return track.id;
    for (const id of this.twinIds(track)) {
      if (usefulSummary(this.summary(id))) return id;
    }
    return track.id;
  }

  /**
   * The id a track's lyrics come from, without reading any file (the index
   * must be loaded); mirrors sourceIdFor. When nothing is useful anywhere, a
   * twin that was searched without success counts as searched for this one
   * too, so the same lookup isn't repeated for every copy of a song.
   */
  sourceIdSync(track) {
    const own = this.summary(track.id);
    if (usefulSummary(own)) return track.id;
    let searched = null;
    for (const id of this.twinIds(track)) {
      const s = this.summary(id);
      if (usefulSummary(s)) return id;
      if (!searched && s.text) searched = id;
    }
    return own.text || own.timed ? track.id : searched || track.id;
  }

  sourceSummary(track) {
    return this.summary(this.sourceIdSync(track));
  }

  /** words | lines | text | none | missing for one track, from the summaries alone. */
  kindOf(track) {
    return kindOfSummary(this.sourceSummary(track));
  }

  /**
   * Everything about one track's lyrics.
   * @returns {Promise<{from: string, text: ?object, timed: ?object, lyrics: ?object}>}
   *   `from` is the id whose files were used (the track's own, or a twin's).
   */
  async resolve(track) {
    const from = await this.sourceIdFor(track);
    const [text, timed] = await Promise.all([this.readText(from), this.readTimed(from)]);
    // The summary may have been stale (a file removed by hand): settle on what's really there.
    if (from !== track.id && !text && !timed) return this.resolve(track);
    return { from, text, timed, lyrics: buildLyrics(text, timed, track) };
  }

  /* ------------------------------------------------------ edits ---------- */

  /**
   * Save the owner's own text. Timing made from older text no longer matches
   * the words, so it goes (unless the text didn't actually change).
   */
  async setManualText(id, plain, { keepTiming = false } = {}) {
    const rec = await this.writeText(id, {
      source: 'manual',
      plain: plain || null,
      synced: null,
      instrumental: !plain,
    });
    if (!keepTiming) await this.remove(id, { text: false, timed: true });
    return rec;
  }

  /** Store a lyrics offset on whichever record is being shown. */
  async setOffset(from, offsetMs) {
    const timed = await this.readTimed(from);
    if (timed) {
      await this.writeTimed(from, { ...timed, offsetMs });
      return true;
    }
    const text = await this.readText(from);
    if (text) {
      await writeJsonAtomic(this.textPath(from), { ...text, offsetMs });
      this.#setSummary(from, 'text', textSummary(text));
      return true;
    }
    return false;
  }
}

module.exports = {
  LyricsStore,
  buildLyrics,
  linesFromSynced,
  linesFromPlain,
  writeJsonAtomic,
  usefulSummary,
  kindOfSummary,
  TWIN_SECONDS,
};
