'use strict';
/**
 * LRCLIB (https://lrclib.net): free, keyless, and often has line-synced lyrics.
 *
 * Order of asking, stopping at the first good match:
 *   1. /api/get with title, artist, album and duration (LRCLIB's own exact lookup)
 *   2. /api/search?q=<title> <artist>
 *   3. /api/search?track_name=<title> when (2) came back empty (artist spelt differently)
 *   4. /api/search?q=<alternate name> <artist> when the file carries one
 * Every answer is checked here too: title alike, artist alike, duration within
 * 4 s (within 2 s preferred), synced lyrics preferred.
 */

const { request, Gate, TryLater, JUSIC_UA } = require('./http');
const { bestTitleScore, artistMatches } = require('./match');
const { parseLrc } = require('./lrc');
const { cleanLyricsText, plainFromSynced } = require('./text');

const TITLE_MIN = 0.8;
const DURATION_GOOD = 2;
const DURATION_MAX = 4;

function nonEmpty(s) {
  return typeof s === 'string' && s.trim() !== '';
}

/**
 * Score one LRCLIB entry against what we know about the track.
 * @returns {null|{entry: object, rank: number[], titleScore: number, durationDiff: ?number}}
 */
function evaluate(entry, query) {
  if (!entry || typeof entry !== 'object') return null;
  const hasSynced = nonEmpty(entry.syncedLyrics);
  const hasPlain = nonEmpty(entry.plainLyrics);
  if (!hasSynced && !hasPlain && !entry.instrumental) return null;

  const titleScore = bestTitleScore(query.titles, entry.trackName || entry.name || '');
  if (titleScore < TITLE_MIN) return null;
  if (!artistMatches(query.artists, entry.artistName || '')) return null;

  let durationDiff = null;
  if (query.duration > 0 && entry.duration > 0) {
    durationDiff = Math.abs(query.duration - entry.duration);
    if (durationDiff > DURATION_MAX) return null;
  }
  // Lower sorts first: a vocal entry for a vocal track, then a close duration,
  // then synced lines, then the closer title, then the closer duration.
  const tier = durationDiff == null ? 1 : durationDiff <= DURATION_GOOD ? 0 : 2;
  const instrumentalMismatch = entry.instrumental && !query.instrumental ? 1 : 0;
  const rank = [instrumentalMismatch, tier, hasSynced ? 0 : 1, -titleScore, durationDiff == null ? 99 : durationDiff];
  return { entry, rank, titleScore, durationDiff };
}

function compareRank(a, b) {
  for (let i = 0; i < a.rank.length; i++) {
    if (a.rank[i] !== b.rank[i]) return a.rank[i] - b.rank[i];
  }
  return 0;
}

function pickBest(entries, query) {
  const scored = (Array.isArray(entries) ? entries : []).map((e) => evaluate(e, query)).filter(Boolean);
  scored.sort(compareRank);
  return scored[0] || null;
}

/** Turn an accepted entry into the text-record fields. */
function toResult(match, base) {
  const e = match.entry;
  let synced = null;
  if (nonEmpty(e.syncedLyrics)) {
    synced = parseLrc(e.syncedLyrics).lines;
    if (!synced.some((l) => l.text)) synced = null;
  }
  const plain = cleanLyricsText(e.plainLyrics) || plainFromSynced(synced);
  return {
    source: 'lrclib',
    url: e.id != null ? `${base}/api/get/${encodeURIComponent(e.id)}` : null,
    plain,
    synced,
    instrumental: Boolean(e.instrumental) && !plain && !synced,
    match: {
      title: e.trackName || e.name || null,
      artist: e.artistName || null,
      album: e.albumName || null,
      duration: e.duration || null,
      titleScore: match.titleScore,
      durationDiff: match.durationDiff == null ? null : Math.round(match.durationDiff * 10) / 10,
    },
  };
}

class Lrclib {
  /**
   * @param {{fetch?: Function, base?: string, gapMs?: number, timeoutMs?: number}} options
   */
  constructor({ fetch = globalThis.fetch, base = 'https://lrclib.net', gapMs = 350, timeoutMs = 15000 } = {}) {
    this.fetch = fetch;
    this.base = base.replace(/\/+$/, '');
    this.gate = new Gate(gapMs);
    this.timeoutMs = timeoutMs;
  }

  #get(pathAndQuery) {
    return this.gate.run(() => request(this.base + pathAndQuery, {
      fetch: this.fetch,
      headers: { 'User-Agent': JUSIC_UA, Accept: 'application/json' },
      timeoutMs: this.timeoutMs,
      site: 'LRCLIB',
    }));
  }

  /**
   * @param {{title: string, titles: string[], artist: ?string, artists: string[],
   *          album: ?string, duration: ?number, instrumental?: boolean}} query
   * @returns {Promise<{status: 'found', result: object} | {status: 'notfound'}>}
   * @throws {TryLater} when nothing was found and at least one request failed.
   */
  async find(query) {
    let failure = null;
    const attempt = async (pathAndQuery, single) => {
      try {
        const { status, body } = await this.#get(pathAndQuery);
        if (status !== 200 || body == null) return { empty: true, match: null };
        const entries = single ? [body] : body;
        return { empty: !Array.isArray(entries) || entries.length === 0, match: pickBest(entries, query) };
      } catch (err) {
        if (!err.tryLater) throw err;
        failure = failure || err;
        return { empty: true, match: null, failed: true };
      }
    };

    const qs = (params) => '?' + Object.entries(params)
      .filter(([, v]) => v != null && v !== '')
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('&');

    // 1. Exact lookup (LRCLIB needs an artist for this one).
    if (query.artist) {
      const r = await attempt('/api/get' + qs({
        track_name: query.title,
        artist_name: query.artist,
        album_name: query.album,
        duration: query.duration > 0 ? Math.round(query.duration) : null,
      }), true);
      if (r.match) return { status: 'found', result: toResult(r.match, this.base) };
    }

    // 2. Full-text search on title and artist.
    const q = [query.title, query.artist].filter(Boolean).join(' ');
    const searched = await attempt('/api/search' + qs({ q }), false);
    if (searched.match) return { status: 'found', result: toResult(searched.match, this.base) };

    // 3. Nothing at all for that pair: the artist may be spelt another way there.
    if (searched.empty && !searched.failed && query.artist) {
      const r = await attempt('/api/search' + qs({ track_name: query.title }), false);
      if (r.match) return { status: 'found', result: toResult(r.match, this.base) };
    }

    // 4. The song may be out under its other name.
    const alternate = query.titles.find((t) => t && t !== query.title);
    if (alternate) {
      const r = await attempt('/api/search' + qs({ q: [alternate, query.artist].filter(Boolean).join(' ') }), false);
      if (r.match) return { status: 'found', result: toResult(r.match, this.base) };
    }

    if (failure) throw failure;
    return { status: 'notfound' };
  }
}

module.exports = { Lrclib, evaluate, pickBest, TryLater };
