'use strict';
/**
 * LRC parsing (LRCLIB's `syncedLyrics`, and .lrc files in general).
 *
 *   [ar:Juice WRLD]            metadata tag, kept in `meta`
 *   [offset:+250]              shifts every time; positive = lyrics sooner
 *   [00:12.34]Line one         one timestamp
 *   [00:40.00][01:20.50]Chorus one line sung at several times
 *   [00:59.10]                 empty: the previous line ends here (a gap)
 *   [00:12.34]<00:12.34>Word   enhanced LRC word stamps are dropped (we time words ourselves)
 */

const { isSectionHeader } = require('./text');

const TAG = /^\[([^\]]*)\]/;
const STAMP = /^(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?$/;
const HOUR_STAMP = /^(\d{1,2}):(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?$/;

function fraction(digits) {
  if (!digits) return 0;
  // ".5" is half a second, ".05" a twentieth, ".050" the same.
  return Number(digits) / Math.pow(10, digits.length);
}

function parseStamp(s) {
  let m = STAMP.exec(s.trim());
  if (m) return Number(m[1]) * 60 + Number(m[2]) + fraction(m[3]);
  m = HOUR_STAMP.exec(s.trim());
  if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + fraction(m[4]);
  return null;
}

const round3 = (n) => Math.round(n * 1000) / 1000;

/**
 * @param {string} text LRC source.
 * @returns {{ lines: {t: number, text: string}[], offsetMs: number, meta: Object<string,string> }}
 *   `lines` is sorted by time. An empty `text` marks a gap (an instrumental
 *   stretch or the end of a stanza). Times have the offset tag applied.
 */
function parseLrc(text) {
  const meta = {};
  let offsetMs = 0;
  const raw = [];
  let order = 0;

  for (const sourceLine of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    let rest = sourceLine.trim();
    const stamps = [];
    let m;
    while ((m = TAG.exec(rest))) {
      const inner = m[1];
      const t = parseStamp(inner);
      if (t != null) {
        stamps.push(t);
      } else {
        const kv = /^([a-z#]+)\s*:(.*)$/i.exec(inner);
        if (kv && stamps.length === 0) {
          const key = kv[1].toLowerCase();
          const value = kv[2].trim();
          if (key === 'offset') {
            const n = Number(value.replace(/^\+/, ''));
            if (Number.isFinite(n)) offsetMs = n;
          } else {
            meta[key] = value;
          }
        } else {
          // Not a tag we know (a lyric that starts with "[Chorus]" after its
          // stamp, say): leave it as text.
          break;
        }
      }
      rest = rest.slice(m[0].length).trimStart();
    }
    if (!stamps.length) continue;

    const words = rest
      .replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    // A stamped "[Chorus]" carries no sung words: treat it like a gap.
    const lineText = isSectionHeader(words) ? '' : words;
    for (const t of stamps) raw.push({ t, text: lineText, order: order++ });
  }

  const shift = offsetMs / 1000;
  raw.sort((a, b) => a.t - b.t || a.order - b.order);

  const lines = [];
  for (const r of raw) {
    const t = round3(Math.max(0, r.t - shift));
    if (!r.text) {
      // Leading gaps and runs of gaps say nothing.
      if (!lines.length || lines[lines.length - 1].text === '') continue;
    }
    lines.push({ t, text: r.text });
  }
  return { lines, offsetMs, meta };
}

module.exports = { parseLrc, parseStamp };
