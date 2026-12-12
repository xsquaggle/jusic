'use strict';
/**
 * Title and artist matching for lyrics lookups.
 *
 * The library is mostly leaks with scraped filenames, so a title can carry a
 * version ("v2"), a producer note ("(prod. Nick Mira)"), features, site junk
 * and alternate names. Lyrics sites list the clean release title instead. Both
 * sides go through the same normalisation and are then compared loosely, with
 * the duration (on LRCLIB) as the second witness.
 */

const SCRAPE_JUNK = /\s*[-–]?\s*(?:NEW[\s-]GRAIL|Leaked|\d*Naijamuzic[-.\s]?com|Hippopcharts[-.\s]?com|Official[\s-](?:Audio|Video|Music\s+Video|Lyric\s+Video))\s*/gi;

// A bracket group that is a part number or a remix changes which song (or
// which lyrics) it is, so it stays. Everything else in brackets is a note.
const KEEP_GROUP = /^(?:pt\.?|part)\s*\d+$|\bremix\b/i;

// A " - something" suffix that only describes the release.
const DASH_SUFFIX = /\s+[-–—]\s+(?:.*\b(?:remaster(?:ed)?|version|edit|live|demo|mono|stereo|explicit|clean|feat\.?|ft\.?|with|prod\.?|from)\b.*)$/i;

function fold(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '');
}

function collapse(s) {
  return s.replace(/\s+/g, ' ').replace(/^[\s\-–—,.]+|[\s\-–—,]+$/g, '').trim();
}

/** Remove top-level bracket groups, keeping the ones KEEP_GROUP protects. */
function stripGroups(s) {
  let out = '';
  let depth = 0;
  let group = '';
  const open = '([{';
  const close = ')]}';
  for (const ch of s) {
    if (open.includes(ch)) {
      if (depth > 0) group += ch;
      depth++;
    } else if (close.includes(ch) && depth > 0) {
      depth--;
      if (depth === 0) {
        const g = group.trim();
        if (KEEP_GROUP.test(g)) out += ' (' + g + ')';
        out += ' ';
        group = '';
      } else {
        group += ch;
      }
    } else if (depth > 0) {
      group += ch;
    } else {
      out += ch;
    }
  }
  // An unclosed group ("Do It (ATTDI") is a note too.
  return out;
}

/**
 * A title fit for a search query: the song's name and nothing else.
 * "Juice WRLD - Hemi (prod. Nick Mira) v2 [NEW GRAIL] - Copy" -> "Hemi"
 * (the artist prefix itself is the filename parser's job).
 */
function cleanTitle(raw) {
  let s = String(raw || '').replace(/_/g, ' ');
  s = s.replace(/\s*-\s*Copy\s*$/i, '').replace(/\s*\(\d{1,2}\)\s*$/, '');
  s = s.replace(SCRAPE_JUNK, ' ');
  s = stripGroups(s);
  // Unbracketed credits run to the end of the title.
  s = s.replace(/\s+(?:feat\.?|ft\.?|featuring|prod\.?|produced\s+by|w\/)\s.*$/i, '');
  s = s.replace(DASH_SUFFIX, '');
  // Bare version tokens: "v2", "V1.1", "v3b", "1.0rl".
  s = s.replace(/(^|\s)v\.?\s?\d+(?:\.\d+)*[a-z]?(?=\s|$)/gi, ' ');
  s = s.replace(/(^|\s)\d+\.\d+\s?rl(?=\s|$)/gi, ' ');
  s = collapse(s);
  return s || collapse(String(raw || ''));
}

/** Comparison form: lower case, plain letters and digits, single spaces. */
function normTitle(raw) {
  let s = fold(cleanTitle(raw)).toLowerCase();
  s = s.replace(/\b(?:pt\.?|part)\s*(\d+)\b/g, 'part $1');
  s = s.replace(/&/g, ' and ').replace(/['’`]/g, '');
  s = s.replace(/[^a-z0-9]+/g, ' ').trim();
  return s;
}

function bigrams(s) {
  const t = s.replace(/ /g, '');
  const out = new Map();
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}

function dice(a, b) {
  let total = 0;
  let common = 0;
  for (const n of a.values()) total += n;
  for (const n of b.values()) total += n;
  for (const [g, n] of a) common += Math.min(n, b.get(g) || 0);
  return total ? (2 * common) / total : 0;
}

/**
 * How alike two titles are, 0..1. 1 means equal after normalisation.
 * Word overlap catches reordered or dropped words; letter pairs catch typos.
 */
function titleScore(a, b) {
  const na = normTitle(a);
  const nb = normTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const wa = new Map(na.split(' ').map((w) => [w, 1]));
  const wb = new Map(nb.split(' ').map((w) => [w, 1]));
  const words = dice(wa, wb);
  const letters = dice(bigrams(na), bigrams(nb));
  let score = Math.max(words, letters * 0.95);
  // A remix has different verses: never mistake one for the original.
  if (/\bremix\b/.test(na) !== /\bremix\b/.test(nb)) score *= 0.7;
  // Different part numbers are different songs.
  const pa = (na.match(/\bpart (\d+)\b/) || [])[1];
  const pb = (nb.match(/\bpart (\d+)\b/) || [])[1];
  if (pa !== pb && (pa || pb)) score *= 0.7;
  return Math.round(score * 1000) / 1000;
}

/** Best score of any of our names (title, alternate names) against theirs. */
function bestTitleScore(ours, theirs) {
  let best = 0;
  for (const t of ours) best = Math.max(best, titleScore(t, theirs));
  return best;
}

function normArtist(s) {
  return fold(s).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** "Juice WRLD & Marshmello feat. Polo G" -> ["juicewrld", "marshmello", "polog"] */
function splitArtists(raw) {
  return fold(String(raw || ''))
    .split(/\s*(?:,|&|\+|\/|;|\bx\b|\band\b|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b|\bvs\.?)\s*/i)
    .map(normArtist)
    .filter(Boolean);
}

/**
 * Loose artist comparison: any one of our artists appearing among theirs is
 * enough ("Juice WRLD" matches "Juice WRLD & Halsey" and "JuiceWRLD").
 * With no artist of our own to compare, anything passes.
 */
function artistMatches(ourArtists, theirs) {
  const ours = ourArtists.map(normArtist).filter(Boolean);
  if (!ours.length) return true;
  const parts = splitArtists(theirs);
  const whole = normArtist(theirs);
  if (!whole) return false;
  for (const a of ours) {
    if (parts.includes(a)) return true;
    if (a.length >= 4 && whole.includes(a)) return true;
    for (const p of parts) if (p.length >= 4 && a.includes(p)) return true;
  }
  return false;
}

module.exports = {
  cleanTitle,
  normTitle,
  titleScore,
  bestTitleScore,
  splitArtists,
  normArtist,
  artistMatches,
};
