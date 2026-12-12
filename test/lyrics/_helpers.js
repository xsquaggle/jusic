'use strict';
/** Shared bits for the lyrics tests. Nothing here touches the network. */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const FIXTURES = path.join(__dirname, 'fixtures');
const STUB_WORKER = path.join(__dirname, '_stub-worker.js');

function fixture(name) {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8');
}

/** A fresh temp folder, removed when the test finishes (pass the test context). */
function tempDir(t, prefix = 'jusic-lyrics-') {
  const base = process.env.JUSIC_TEST_TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  if (t && t.after) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A fetch stand-in. `handler(url, init)` returns `{ status, body, delayMs }`
 * (body: string or object), or throws to simulate a network failure.
 * Every call is recorded in `fetch.calls`.
 */
function fakeFetch(handler) {
  const fetch = async (url, init = {}) => {
    fetch.calls.push({ url: String(url), headers: init.headers || {} });
    const answer = await handler(String(url), init);
    if (answer && answer.delayMs) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, answer.delayMs);
        if (init.signal) {
          init.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            const err = new Error('This operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }
      });
    }
    const status = answer && answer.status != null ? answer.status : 200;
    const body = answer && answer.body != null ? answer.body : '';
    return {
      status,
      ok: status >= 200 && status < 300,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  };
  fetch.calls = [];
  return fetch;
}

/** A network failure, the way undici reports one. */
function networkDown() {
  const err = new TypeError('fetch failed');
  err.cause = { code: 'ENOTFOUND' };
  throw err;
}

function makeTrack(over = {}) {
  const title = over.title || 'Song';
  const id = over.id || crypto.createHash('sha1').update(over.file || title).digest('hex').slice(0, 12);
  return {
    id,
    file: over.file || title + '.mp3',
    title,
    tagTitle: null,
    artist: 'Juice WRLD',
    albumArtist: null,
    album: null,
    aka: [],
    features: [],
    qualifiers: [],
    version: null,
    dedupeKey: title.toLowerCase().replace(/[^a-z0-9]/g, ''),
    duration: 200,
    ...over,
    id,
  };
}

/**
 * Just enough of lib/library.js for the lyrics code: tracks, get(id),
 * absPath(track) and scannedAt. With `root`, each track gets a small file.
 */
function fakeLibrary(tracks, root = null) {
  if (root) {
    for (const t of tracks) {
      const full = path.join(root, t.file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      if (!fs.existsSync(full)) fs.writeFileSync(full, 'not really audio');
    }
  }
  return {
    root,
    tracks,
    scannedAt: 1,
    get(id) { return tracks.find((t) => t.id === id) || null; },
    absPath(t) { return root ? path.join(root, t.file) : null; },
  };
}

/** Wait until `test()` is truthy, polling; fails after `ms`. */
async function until(test, ms = 5000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await test();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for ' + what);
}

function readJsonLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

module.exports = { FIXTURES, STUB_WORKER, fixture, tempDir, fakeFetch, networkDown, makeTrack, fakeLibrary, until, readJsonLines };
