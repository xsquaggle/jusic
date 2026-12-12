'use strict';
/**
 * Lyrics text conventions shared by every source.
 *
 * The stored `plain` form (see design/LYRICS_PLAN.md) is one sung line per
 * line, a single blank line between stanzas, and no section headers such as
 * "[Chorus]". Genius, LRCLIB and pasted text all arrive in slightly different
 * shapes, so they all pass through cleanLyricsText before being saved.
 */

// A line that is nothing but a bracketed label: "[Chorus]", "[Verse 2: Juice WRLD]".
// Ad-libs in round brackets are sung, so those stay.
const SECTION_HEADER = /^\[[^[\]]{1,80}\]$/;

function isSectionHeader(line) {
  return SECTION_HEADER.test(line);
}

/** @returns {string|null} the cleaned text, or null when nothing is left. */
function cleanLyricsText(raw) {
  if (raw == null) return null;
  const lines = String(raw)
    .replace(/\r\n?/g, '\n')
    .replace(/[   ]/g, ' ')
    .replace(/[​-‍⁠﻿]/g, '')
    .split('\n')
    .map((l) => l.replace(/[ \t\f\v]+/g, ' ').trim());

  const out = [];
  for (const line of lines) {
    // A header starts a new stanza even when the source didn't leave a blank line.
    if (line === '' || isSectionHeader(line)) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      continue;
    }
    out.push(line);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.length ? out.join('\n') : null;
}

/** Plain text from synced lines; an empty synced line (a gap) becomes a stanza break. */
function plainFromSynced(synced) {
  if (!Array.isArray(synced)) return null;
  const out = [];
  for (const l of synced) {
    const text = String(l.text || '').trim();
    if (!text) {
      if (out.length && out[out.length - 1] !== '') out.push('');
    } else {
      out.push(text);
    }
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.length ? out.join('\n') : null;
}

/**
 * Whether two texts are the same lyrics once cleaned. Strict on purpose: word
 * timing shows the words it was made from, so even a fixed comma means the
 * timing would show the old line.
 */
function sameLyrics(a, b) {
  return (cleanLyricsText(a) || '') === (cleanLyricsText(b) || '');
}

module.exports = { cleanLyricsText, plainFromSynced, isSectionHeader, sameLyrics };
