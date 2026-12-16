'use strict';
/**
 * Timed lyrics from lrclib.net: the one place Jusic talks to the internet, and only while the
 * "Find lyrics online" setting is on. A song is asked about once (its title and artist are sent);
 * what comes back is kept in data/lyrics, and a song with nothing there is left alone for a month.
 */
const fs = require('fs');
const fsp = require('fs/promises');
const https = require('https');
const path = require('path');

const DAY = 24 * 3600 * 1000;
const RETRY_AFTER = 30 * DAY;       // opening a song's lyrics asks about a miss again after this
const REFRESH_AFTER = 7 * DAY;      // "Refresh lyrics" asks again sooner
const asking = new Map();          // track id -> the request in flight, so two callers share one
let misses = null;                 // track id -> when it was last asked about and not found

const bare = (s) => String(s || '').replace(/\s*[([].*?[)\]]/g, '').trim();
const key = (s) => bare(s).toLowerCase().normalize('NFKD').replace(/\p{M}+/gu, '').replace(/[^a-z0-9]+/g, ' ').trim();

/** One request: { json }, or { wait } (seconds) when the site asks for a pause, or {} when it did not answer properly. */
function getJson(url) {
  return new Promise((resolve) => {
    const req = https.get(url, { headers: { 'User-Agent': 'LocalMusicPlayer/1.0' }, timeout: 5000, signal: AbortSignal.timeout(10000) }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; if (body.length > 4e6) req.destroy(); });
      res.on('end', () => {
        if (res.statusCode === 429 || res.statusCode === 503) { resolve({ wait: Math.min(600, Number(res.headers['retry-after']) || 5) }); return; }
        // Only a proper answer can say "nothing there": an error page or a redirect means "ask again later".
        try { resolve(res.statusCode === 200 ? { json: JSON.parse(body) } : {}); } catch { resolve({}); }
      });
      res.on('close', () => resolve({}));                      // cut off part-way (does nothing after 'end')
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({}));
  });
}

// The site's rules (lrclib.net/docs.md): one request at a time, about 90 a minute at most, and when it says
// "too many", wait as long as it says and a little more. One a second stays well inside that.
const GAP = 1000;
let free = 0;                      // when the next request may go out
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Asks in turn. A refresh is patient: it waits out a pause and tries a failed request again; a person opening a song is not kept waiting. */
async function ask(query, patient) {
  for (let tries = 0; ; tries++) {
    if (!patient && free - Date.now() > 2 * GAP) return undefined;
    while (free > Date.now()) { if (patient && refresh.stop) return undefined; await sleep(Math.min(500, free - Date.now())); }
    free = Date.now() + GAP;
    const answer = await getJson('https://lrclib.net/api/search?' + new URLSearchParams(query));
    if (answer.json) return answer.json;
    if (answer.wait) free = Date.now() + answer.wait * 1000 * (1 + Math.random() * 0.3);
    else free = Date.now() + 3 * GAP;
    if (!patient || tries === 3) return undefined;
  }
}

async function search(track, patient) {
  // A song can go by several names: its tag, its file name, and the names it is also known as.
  const names = [...new Set([track.tagTitle, track.title, ...(track.aka || [])].map(bare).filter(Boolean))].slice(0, 4);
  const keys = names.map(key);
  const artist = bare(track.artist).split(/\s*(?:,|;|&|\/|\bfeat\.?|\bft\.?|\bx\b)\s*/i)[0];     // the tag often lists the guests too
  const tries = names.map((name) => (artist ? { track_name: name, artist_name: artist } : { track_name: name }));
  const who = key(artist);
  for (const query of tries) {
    const slack = artist ? 3 : 2;      // seconds; tighter when only the title vouches for the match
    const found = await ask(query, patient);
    if (found === undefined) return undefined;                 // not reachable: no point trying its other names
    const fits = (Array.isArray(found) ? found : [])
      .filter((r) => r && typeof r.syncedLyrics === 'string' && r.syncedLyrics.length < 1e5 && keys.includes(key(r.trackName)) && (!who || key(r.artistName).includes(who)) && (!track.duration || Math.abs(r.duration - track.duration) <= slack))
      .sort((a, b) => Math.abs(a.duration - track.duration) - Math.abs(b.duration - track.duration));
    if (fits.length) return fits[0].syncedLyrics;
  }
  return null;
}

const missFile = (dir) => path.join(dir, 'not-found.json');
async function loadMisses(dir) {
  if (!misses) { try { misses = JSON.parse(await fsp.readFile(missFile(dir), 'utf8')); } catch { misses = {}; } }
}
function saveMisses(dir) { fs.writeFileSync(missFile(dir), JSON.stringify(misses)); }

/**
 * @param {object} track A library track (id, title, artist, duration).
 * @param {string} dir Where lyrics are kept (data/lyrics).
 * @returns {Promise<string|null|undefined>} The saved .lrc file, null when there are no timed
 *   lyrics for it, undefined when the site could not be reached.
 */
function fetchLyrics(track, dir, retryAfter = RETRY_AFTER, patient = false) {
  if (asking.has(track.id)) return asking.get(track.id);
  const job = (async () => {
    await loadMisses(dir);
    if (Date.now() - (misses[track.id] || 0) < retryAfter) return null;
    const text = await search(track, patient);
    if (text === undefined) return undefined;      // offline: ask again next time
    await fsp.mkdir(dir, { recursive: true });
    if (!text) { misses[track.id] = Date.now(); saveMisses(dir); return null; }
    const file = path.join(dir, track.id + '.lrc');
    await fsp.writeFile(file, text);
    if (misses[track.id]) { delete misses[track.id]; saveMisses(dir); }
    return file;
  })().finally(() => asking.delete(track.id));
  asking.set(track.id, job);
  return job;
}

/* "Refresh lyrics": every song without lyrics is asked about, one at a time, songs never asked about first. */
const refresh = { running: false, stop: false, done: 0, total: 0, found: 0, offline: false };

/** How far the refresh has got (or how the last one ended), and the songs known to have no lyrics. */
async function lyricsStatus(dir) {
  await loadMisses(dir);
  const { stop, ...rest } = refresh;
  return { ...rest, missing: Object.keys(misses).filter((id) => !fs.existsSync(path.join(dir, id + '.json'))) };
}

/** @param {function(object): string[]} places Where a track's lyrics could already be. */
async function refreshLyrics(tracks, dir, places) {
  if (refresh.running) return;
  Object.assign(refresh, { running: true, stop: false, done: 0, total: 0, found: 0, offline: false });
  try {
    await loadMisses(dir);
    const exists = (file) => fsp.access(file).then(() => true, () => false);
    const todo = [];
    for (const track of tracks) {
      let has = false;
      for (const file of places(track)) if (await exists(file)) { has = true; break; }
      if (has) delete misses[track.id];            // a file was added by hand since
      else if (Date.now() - (misses[track.id] || 0) >= REFRESH_AFTER) todo.push(track);
    }
    todo.sort((a, b) => (misses[a.id] || 0) - (misses[b.id] || 0));
    refresh.total = todo.length;
    for (const track of todo) {
      if (refresh.stop) break;
      const file = await fetchLyrics(track, dir, REFRESH_AFTER, true);
      if (file === undefined) { refresh.offline = !refresh.stop; break; }
      if (file) refresh.found++;
      refresh.done++;
    }
  } finally { refresh.running = false; }
}
const stopRefresh = () => { refresh.stop = true; };

/** The words of a .lrc file without their times, for the engine to find in the song; null when there is no file. */
function plainWords(file) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.replace(/\[[^\]]*\]|<[\d:.]+>/g, '').trim()).filter(Boolean).join('\n') || null; } catch { return null; }
}

/** A song's words turned up another way: it no longer counts as one without lyrics. */
function found(id) { if (misses?.[id]) delete misses[id]; }

module.exports = { found, plainWords, fetchLyrics, refreshLyrics, stopRefresh, lyricsStatus };
