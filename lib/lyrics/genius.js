'use strict';
/**
 * Genius: the fallback when LRCLIB has nothing. It has pages for a lot of
 * unreleased songs, but no lyrics API, so the text is read off the song page
 * (its `data-lyrics-container="true"` blocks). Genius gives no durations, so a
 * hit has to match the title almost exactly and the artist loosely.
 */

const { request, Gate, BROWSER_UA } = require('./http');
const { bestTitleScore, artistMatches } = require('./match');
const { parseHtml, findAll } = require('./html');
const { cleanLyricsText } = require('./text');

const TITLE_MIN = 0.9;
const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'button', 'img', 'iframe', 'form', 'input', 'select']);
const BLOCK_TAGS = new Set(['div', 'p', 'section', 'article', 'aside', 'header', 'footer', 'figure', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'tr', 'blockquote']);
// Ad slots are named like "InreadAd__Container" or "dfp-ad" on Genius. Kept
// narrow on purpose: the generated class hashes ("kUgSbL") must never match.
const AD_CLASS = /(?:^|\s)(?:[A-Za-z]*Ad(?:s|vert\w*)?__|(?:ad|ads|dfp)(?:[-_]|\s|$))/;

const isContainer = (n) => n.attrs && n.attrs['data-lyrics-container'] === 'true';

function skipElement(n) {
  if (SKIP_TAGS.has(n.tag)) return true;
  if (n.attrs['data-exclude-from-selection'] === 'true') return true;
  if (n.attrs['aria-hidden'] === 'true') return true;
  if (n.attrs.class && AD_CLASS.test(n.attrs.class)) return true;
  return false;
}

/** One container's text: <br> is a line break, blocks start new lines, nothing else does. */
function renderContainer(container) {
  let out = '';
  const newline = () => { if (out && !out.endsWith('\n')) out += '\n'; };
  const walk = (node) => {
    for (const c of node.children) {
      if (c.text != null) { out += c.text.replace(/\s+/g, ' '); continue; }
      if (c.tag === 'br') { out += '\n'; continue; }
      if (skipElement(c)) continue;
      if (BLOCK_TAGS.has(c.tag)) { newline(); walk(c); newline(); }
      else walk(c);
    }
  };
  walk(container);
  return out;
}

/**
 * Old page markup (and some caches) put the page header into the first
 * container as text: "42 ContributorsTranslationsDeutschSong Title Lyrics…".
 * Drop it, keeping anything after it on the same line.
 */
function stripHeaderJunk(text) {
  const lines = text.split('\n');
  const first = lines.findIndex((l) => l.trim() !== '');
  if (first !== -1) {
    const line = lines[first].trim();
    if (/^\d[\d,.]*\s*[KkMm]?\s*Contributors?/.test(line)) {
      let rest = '';
      const more = line.indexOf('Read More');
      if (more !== -1) rest = line.slice(more + 'Read More'.length);
      else {
        const m = /Lyrics/.exec(line);
        rest = m ? line.slice(m.index + 'Lyrics'.length) : '';
      }
      lines[first] = rest.trim();
    }
  }
  // Widget leftovers that can land inside the containers.
  const kept = lines.filter((l) => !/^\s*You might also like\s*$/i.test(l));
  for (let k = kept.length - 1; k >= 0; k--) {
    if (kept[k].trim() === '') continue;
    kept[k] = kept[k].replace(/\s*\d*\s*Embed\s*$/, '');
    break;
  }
  return kept.join('\n');
}

/**
 * @param {string} html A Genius song page.
 * @returns {{plain: ?string, instrumental: boolean}}
 */
function extractLyrics(html) {
  const root = parseHtml(String(html || ''));
  const containers = findAll(root, isContainer).filter((c) => {
    for (let p = c.parent; p; p = p.parent) if (isContainer(p)) return false;   // nested: counted via its parent
    return true;
  });
  if (!containers.length) {
    return { plain: null, instrumental: /This song is an instrumental/i.test(html) };
  }
  const raw = stripHeaderJunk(containers.map(renderContainer).join('\n'));
  return { plain: cleanLyricsText(raw), instrumental: false };
}

/** Song hits from a /api/search/multi answer, in the order Genius ranked them. */
function songHits(body) {
  const sections = body && body.response && Array.isArray(body.response.sections) ? body.response.sections : [];
  const seen = new Set();
  const out = [];
  for (const section of sections) {
    for (const hit of Array.isArray(section.hits) ? section.hits : []) {
      const r = hit && hit.result;
      if (!r || (hit.type !== 'song' && hit.index !== 'song') || seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(r);
    }
  }
  return out;
}

function hitArtists(r) {
  const names = [];
  if (r.artist_names) names.push(r.artist_names);
  if (r.primary_artist && r.primary_artist.name) names.push(r.primary_artist.name);
  for (const a of r.primary_artists || []) if (a && a.name) names.push(a.name);
  for (const a of r.featured_artists || []) if (a && a.name) names.push(a.name);
  return names;
}

function rankHits(hits, query, base) {
  const scored = [];
  hits.forEach((r, order) => {
    if (typeof r.url !== 'string' || !r.url.startsWith(base + '/')) return;
    const names = hitArtists(r);
    // Translation and romanisation pages are "by" Genius itself.
    if (names.some((n) => /^Genius\b/i.test(n))) return;
    if (!names.some((n) => artistMatches(query.artists, n))) return;
    const titleScore = Math.max(
      bestTitleScore(query.titles, r.title || ''),
      bestTitleScore(query.titles, r.title_with_featured || ''),
    );
    if (titleScore < TITLE_MIN) return;
    scored.push({ r, titleScore, order, complete: r.lyrics_state === 'complete' ? 0 : 1 });
  });
  scored.sort((a, b) => b.titleScore - a.titleScore || a.complete - b.complete || a.order - b.order);
  return scored;
}

class Genius {
  constructor({ fetch = globalThis.fetch, base = 'https://genius.com', gapMs = 1200, timeoutMs = 15000 } = {}) {
    this.fetch = fetch;
    this.base = base.replace(/\/+$/, '');
    this.gate = new Gate(gapMs);
    this.timeoutMs = timeoutMs;
  }

  #get(url, as) {
    return this.gate.run(() => request(url, {
      fetch: this.fetch,
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: as === 'json' ? 'application/json' : 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      timeoutMs: this.timeoutMs,
      as,
      site: 'Genius',
    }));
  }

  /**
   * @returns {Promise<{status: 'found', result: object} | {status: 'notfound'}>}
   * @throws {TryLater}
   */
  async find(query) {
    const q = [query.title, query.artist].filter(Boolean).join(' ');
    const { status, body } = await this.#get(`${this.base}/api/search/multi?q=${encodeURIComponent(q)}`, 'json');
    if (status !== 200 || !body) return { status: 'notfound' };

    const ranked = rankHits(songHits(body), query, this.base);
    // Two pages at most: the second only when the first had no lyrics on it.
    for (const { r, titleScore } of ranked.slice(0, 2)) {
      const match = { title: r.title || null, artist: r.artist_names || (r.primary_artist && r.primary_artist.name) || null, titleScore };
      if (r.instrumental === true) {
        return { status: 'found', result: { source: 'genius', url: r.url, plain: null, synced: null, instrumental: true, match } };
      }
      const page = await this.#get(r.url, 'text');
      if (page.status !== 200 || !page.body) continue;
      const { plain, instrumental } = extractLyrics(page.body);
      if (plain || instrumental) {
        return { status: 'found', result: { source: 'genius', url: r.url, plain, synced: null, instrumental: !plain && instrumental, match } };
      }
    }
    return { status: 'notfound' };
  }
}

module.exports = { Genius, extractLyrics, songHits, rankHits, stripHeaderJunk };
