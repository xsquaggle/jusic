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

const RETRY_AFTER = 30 * 24 * 3600 * 1000;
const asking = new Map();          // track id -> the request in flight, so two callers share one
let misses = null;                 // track id -> when it was last asked about and not found

const bare = (s) => String(s || '').replace(/\s*[([].*?[)\]]/g, '').trim();
const key = (s) => bare(s).toLowerCase().normalize('NFKD').replace(/\p{M}+/gu, '').replace(/[^a-z0-9]+/g, ' ').trim();

/** The parsed answer, or undefined when the site could not be reached or did not answer properly. */
function getJson(url) {
  return new Promise((resolve) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Jusic (local music player)' }, timeout: 5000, signal: AbortSignal.timeout(10000) }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; if (body.length > 4e6) req.destroy(); });
      // Only a proper answer can say "nothing there": an error page, a redirect or half an answer means "ask again later".
      res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(body) : undefined); } catch { resolve(undefined); } });
      res.on('close', () => resolve(undefined));               // cut off part-way (does nothing after 'end')
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(undefined));
  });
}

async function search(track) {
  // A song can go by several names: its tag, its file name, and the names it is also known as.
  const names = [...new Set([track.tagTitle, track.title, ...(track.aka || [])].map(bare).filter(Boolean))].slice(0, 4);
  const keys = names.map(key);
  const artist = bare(track.artist).split(/\s*(?:,|;|&|\/|\bfeat\.?|\bft\.?|\bx\b)\s*/i)[0];     // the tag often lists the guests too
  const tries = artist
    ? [...names.map((name) => ({ track_name: name, artist_name: artist })), { q: names[0] + ' ' + artist }, { track_name: names[0] }]
    : names.map((name) => ({ track_name: name }));
  const who = key(artist);
  for (const query of tries) {
    const slack = query.artist_name || query.q ? 3 : 2;      // seconds; tighter when only the title vouches for the match
    const found = await getJson('https://lrclib.net/api/search?' + new URLSearchParams(query));
    if (found === undefined) return undefined;                 // not reachable: no point trying its other names
    const fits = (Array.isArray(found) ? found : [])
      .filter((r) => r && typeof r.syncedLyrics === 'string' && r.syncedLyrics.length < 1e5 && keys.includes(key(r.trackName)) && (!who || key(r.artistName).includes(who)) && (!track.duration || Math.abs(r.duration - track.duration) <= slack))
      .sort((a, b) => Math.abs(a.duration - track.duration) - Math.abs(b.duration - track.duration));
    if (fits.length) return fits[0].syncedLyrics;
  }
  return null;
}

/**
 * @param {object} track A library track (id, title, artist, duration).
 * @param {string} dir Where lyrics are kept (data/lyrics).
 * @returns {Promise<?string>} The saved .lrc file, or null when there are no timed lyrics for it.
 */
function fetchLyrics(track, dir) {
  if (asking.has(track.id)) return asking.get(track.id);
  const job = (async () => {
    const missFile = path.join(dir, 'not-found.json');
    if (!misses) { try { misses = JSON.parse(await fsp.readFile(missFile, 'utf8')); } catch { misses = {}; } }
    if (Date.now() - (misses[track.id] || 0) < RETRY_AFTER) return null;
    const text = await search(track);
    if (text === undefined) return null;           // offline: ask again next time
    await fsp.mkdir(dir, { recursive: true });
    if (!text) { misses[track.id] = Date.now(); fs.writeFileSync(missFile, JSON.stringify(misses)); return null; }
    const file = path.join(dir, track.id + '.lrc');
    await fsp.writeFile(file, text);
    return file;
  })().finally(() => asking.delete(track.id));
  asking.set(track.id, job);
  return job;
}

module.exports = { fetchLyrics };
