'use strict';
/**
 * Small HTTP helpers for the lyrics sources: timeouts, pacing, and a clear
 * line between "the site says there is nothing" and "we couldn't ask".
 *
 * The second kind (no network, a timeout, a 5xx, being rate limited) must
 * never be saved as "no lyrics", or one bad evening offline would mark the
 * whole library as lyric-less until someone forces a refresh.
 */

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36';
const JUSIC_UA = 'jusic (local music player)';

/** We couldn't get an answer; try again later. */
class TryLater extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'TryLater';
    this.tryLater = true;
    if (cause) this.cause = cause;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One request at a time per site, with a pause after each, so a library-wide
 * batch is gentle and a single lookup slots in behind at most one request.
 */
class Gate {
  constructor(gapMs) {
    this.gapMs = gapMs;
    this.tail = Promise.resolve();
    this.lastEnd = 0;
  }

  run(fn) {
    const job = this.tail.then(async () => {
      const wait = this.lastEnd + this.gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        return await fn();
      } finally {
        this.lastEnd = Date.now();
      }
    });
    this.tail = job.catch(() => {});
    return job;
  }
}

/**
 * GET a URL. Resolves with `{ status, body }` for any answer the site gave on
 * purpose (2xx, 404, other 4xx); throws TryLater when there was no usable
 * answer. `as` is 'json' or 'text'; a JSON body that doesn't parse is a TryLater
 * (usually an error page from a proxy or a challenge page).
 */
async function request(url, { fetch, headers = {}, timeoutMs = 12000, as = 'json', site = 'the site' }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  let body;
  try {
    res = await fetch(url, { headers, signal: controller.signal, redirect: 'follow' });
    body = await res.text();
  } catch (err) {
    const why = err && err.name === 'AbortError' ? 'timed out' : (err && err.message) || 'failed';
    throw new TryLater(`Couldn't reach ${site} (${why})`, err);
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 429) throw new TryLater(`${site} asked us to slow down`);
  if (res.status >= 500) throw new TryLater(`${site} had a problem (${res.status})`);
  // Cloudflare-style challenge pages come back as 403 and clear on their own.
  if (res.status === 403) throw new TryLater(`${site} refused the request (403)`);
  if (res.status < 200 || res.status >= 300) return { status: res.status, body: null };

  if (as === 'json') {
    try {
      return { status: res.status, body: JSON.parse(body) };
    } catch {
      throw new TryLater(`${site} sent something that isn't JSON`);
    }
  }
  return { status: res.status, body };
}

module.exports = { request, Gate, TryLater, sleep, BROWSER_UA, JUSIC_UA };
