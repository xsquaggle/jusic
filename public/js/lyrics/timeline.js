/**
 * The maths of a timed lyrics record, with no DOM and no timers: turning the
 * server's record into a clean, sorted timeline, and answering "what is being
 * sung at time t" and "when does that next change". clock.js drives it from
 * the <audio> element; the Node tests drive it directly.
 *
 * A normalised model:
 *   {
 *     trackId, timing: 'words' | 'lines' | 'none', textSource,
 *     offsetMs, globalOffsetMs, shift,      // shift = both offsets, in seconds
 *     duration, key,                         // key changes only when the text does
 *     lines: [{ index, item, t, e, until, text, words: [{ t, e, w }] | null, stanza, conf }],
 *     gaps:  [{ index, item, t, e, before }], // instrumental breaks, `before` = next line
 *     items: [{ kind: 'line', index } | { kind: 'gap', index }],   // display order
 *   }
 * Every time is in the song's own clock with both offsets already added, so the
 * clock compares them straight against audio.currentTime.
 *
 * A position (what positionAt returns):
 *   { item, line, word, inWord, gap, dots, done }
 *   item   index into `items` of the thing in focus; -1 before the first line,
 *          items.length once the last line has finished
 *   line   the line being sung (or, in a gap / after the end, the last one sung); -1 before
 *   word   the last word of that line to have started; -1 if none yet (or no word timing)
 *   inWord true while time is inside that word's [t, e)
 *   gap    index into `gaps` while an instrumental break is on screen, else -1
 *   dots   1-3 lit dots in that break (one more at each third), else 0
 *   done   true once the last line has finished
 */

/** Silence between lines (seconds) that earns the three-dot marker. */
export const GAP_MIN = 4;

export const BEFORE = Object.freeze({ item: -1, line: -1, word: -1, inWord: false, gap: -1, dots: 0, done: false });

const finite = (n) => typeof n === 'number' && Number.isFinite(n);
const round3 = (n) => Math.round(n * 1000) / 1000;

/** Lines that carry no words: LRC break markers, music notes, stray dashes. */
const EMPTY_LINE = /^[\s♪♫♩♬~\-–—.·•*]*$/;

/** A rough guess at how long a line takes to sing, for records without word ends. */
function singingTime(text) {
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.min(8, Math.max(2.2, 0.5 * words + 1.4));
}

function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** Clean one line's words: sorted, no blanks, every word at least a sliver long. */
function cleanWords(raw, shift) {
  if (!Array.isArray(raw)) return null;
  const words = raw
    .filter((w) => w && typeof w.w === 'string' && w.w.trim())
    .map((w) => ({ t: finite(w.t) ? w.t + shift : NaN, e: finite(w.e) ? w.e + shift : NaN, w: w.w.trim() }));
  if (!words.length) return null;

  // A word with no start borrows the end of the one before it.
  for (let i = 0; i < words.length; i++) {
    if (!finite(words[i].t)) {
      const prev = words[i - 1];
      words[i].t = prev ? (finite(prev.e) ? prev.e : prev.t) : NaN;
    }
  }
  if (!words.every((w) => finite(w.t))) return null;

  words.sort((a, b) => a.t - b.t);   // stable: equal starts keep their order

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const nextT = words[i + 1]?.t;
    if (!finite(word.e) || word.e <= word.t) {
      // Zero or backwards durations: last until the next word, within reason.
      const room = finite(nextT) && nextT > word.t ? nextT - word.t : 0.25;
      word.e = word.t + Math.min(0.3, Math.max(0.08, room));
    }
    word.t = round3(word.t);
    word.e = round3(word.e);
  }
  return words;
}

/**
 * Turn a timed record from the server into the model the clock and renderers
 * use. Returns null when there is nothing to show.
 * @param {object} record   the `lyrics` part of a LyricsState
 * @param {{ globalOffsetMs?: number, offsetMs?: number }} options
 *   offsetMs overrides the record's own offset (a nudge not saved yet).
 */
export function normalise(record, { globalOffsetMs = 0, offsetMs } = {}) {
  if (!record || !Array.isArray(record.lines)) return null;

  const ownOffset = finite(offsetMs) ? offsetMs : (finite(record.offsetMs) ? record.offsetMs : 0);
  const global = finite(globalOffsetMs) ? globalOffsetMs : 0;
  const shift = (ownOffset + global) / 1000;

  let timing = ['words', 'lines', 'none'].includes(record.timing) ? record.timing : 'none';
  const timed = timing !== 'none';

  // 1. Lines with text, in order. Empty timed lines are kept only as the moment
  //    the line before them ended (that's what LRC files use them for).
  const raw = record.lines.map((line, order) => ({ line, order }));
  if (timed) raw.sort((a, b) => (finite(a.line.t) ? a.line.t : Infinity) - (finite(b.line.t) ? b.line.t : Infinity) || a.order - b.order);

  const lines = [];
  let breakPending = false;
  for (const { line } of raw) {
    const text = typeof line.text === 'string' ? line.text.trim() : '';
    if (!text || EMPTY_LINE.test(text)) {
      const prev = lines[lines.length - 1];
      if (timed && prev && finite(line.t)) {
        const at = line.t + shift;
        if (!finite(prev.e) || at < prev.e) prev.e = at;
        prev.endKnown = true;
      }
      breakPending = lines.length > 0;
      continue;
    }

    const words = timing === 'words' ? cleanWords(line.words, shift) : null;
    let t = finite(line.t) ? line.t + shift : NaN;
    let e = finite(line.e) ? line.e + shift : NaN;
    if (words) {
      t = words[0].t;                                   // the words are the better clock
      e = Math.max(finite(e) ? e : -Infinity, words[words.length - 1].e);
    }
    lines.push({
      t, e, text,
      words,
      stanza: Boolean(line.stanza) || breakPending,
      conf: finite(line.conf) ? line.conf : null,
      endKnown: Boolean(words) || finite(line.e),
    });
    breakPending = false;
  }

  if (!lines.length) return null;

  // A timed record whose lines have no usable times can only be read, not followed.
  if (timed && !lines.some((l) => finite(l.t))) timing = 'none';

  const model = {
    trackId: record.trackId || null,
    timing,
    textSource: record.textSource || null,
    offsetMs: ownOffset,
    globalOffsetMs: global,
    shift,
    duration: finite(record.duration) ? record.duration : null,
    key: '',
    lines: [],
    gaps: [],
    items: [],
  };

  if (timing === 'none') {
    lines.forEach((line, index) => {
      model.lines.push({ index, item: index, t: null, e: null, until: null, text: line.text, words: null, stanza: line.stanza && index > 0, conf: null });
      model.items.push({ kind: 'line', index });
    });
    model.key = hash('none|' + model.lines.map((l) => l.text).join('\n'));
    return model;
  }

  // 2. Fill holes in the times: a line with no start takes the previous line's.
  for (let i = 0; i < lines.length; i++) {
    if (!finite(lines[i].t)) lines[i].t = i ? lines[i - 1].t : 0;
  }

  // 3. Ends. Word-timed lines end with their last word. Line-timed records
  //    (LRC) only say when each line starts, so an end that is just "where the
  //    next line begins" is a guess: keep the line lit until then, unless the
  //    wait is much longer than the line takes to sing, in which case it's an
  //    instrumental break and the line ends a little after its guessed length.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const next = lines[i + 1];
    const trusted = line.words || (finite(line.e) && line.endKnown && !(next && line.e >= next.t - 0.01));
    if (!trusted) {
      const sing = singingTime(line.text) + 1;
      const limit = next ? next.t : (finite(line.e) ? line.e : line.t + sing);
      line.e = limit - line.t >= sing + GAP_MIN ? line.t + sing : limit;
    }
    if (next && line.e > next.t && !line.words) line.e = next.t;
    if (line.e <= line.t) line.e = line.t + 0.05;
    line.t = round3(line.t);
    line.e = round3(line.e);
  }

  // 4. Breaks, and the display order of lines and breaks.
  let prevEnd = Math.min(0, lines[0].t);
  lines.forEach((line, index) => {
    if (line.t - prevEnd >= GAP_MIN) {
      const gap = { index: model.gaps.length, item: model.items.length, t: round3(prevEnd), e: line.t, before: index };
      model.gaps.push(gap);
      model.items.push({ kind: 'gap', index: gap.index });
    }
    model.lines.push({
      index,
      item: model.items.length,
      t: line.t,
      e: line.e,
      until: line.e,            // filled in below
      text: line.words ? line.words.map((w) => w.w).join(' ') : line.text,
      words: line.words,
      stanza: line.stanza && index > 0,
      conf: line.conf,
    });
    model.items.push({ kind: 'line', index });
    prevEnd = Math.max(prevEnd, line.e);
  });

  // A line stays in focus until the next thing does: the break after it, or the
  // next line (a short pause between lines keeps the old one lit).
  const gapBefore = new Map(model.gaps.map((g) => [g.before, g]));
  model.lines.forEach((line, i) => {
    const next = model.lines[i + 1];
    if (!next) line.until = line.e;
    else line.until = gapBefore.get(i + 1)?.t ?? next.t;
    if (line.until < line.t) line.until = line.t;
  });

  model.key = hash(timing + '|' + model.lines.map((l) => (l.words ? l.words.length + ':' : '') + l.text).join('\n'));
  prepare(model);
  return model;
}

/* -------------------------------------------------------------- lookup --- */

/** Index of the last entry of a sorted array that is <= value, or -1. */
export function lastAtOrBefore(sorted, value) {
  let lo = 0;
  let hi = sorted.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= value) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

/** Index of the first entry of a sorted array that is > value, or length. */
function firstAfter(sorted, value) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= value) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** Precompute the sorted arrays the lookups binary-search. */
function prepare(model) {
  const starts = new Float64Array(model.lines.length);
  model.lines.forEach((line, i) => { starts[i] = line.t; });
  // Overlapping lines can leave starts out of order only if the input lied;
  // the sort above means they're already ascending.

  const gapStarts = new Float64Array(model.gaps.length);
  model.gaps.forEach((gap, i) => { gapStarts[i] = gap.t; });

  const bounds = [];
  for (const line of model.lines) {
    bounds.push(line.t, line.until);
    if (line.words) {
      line.wordStarts = new Float64Array(line.words.length);
      line.words.forEach((w, i) => { line.wordStarts[i] = w.t; bounds.push(w.t, w.e); });
    }
  }
  for (const gap of model.gaps) {
    const third = (gap.e - gap.t) / 3;
    bounds.push(gap.t, gap.t + third, gap.t + third * 2, gap.e);
  }
  const unique = [...new Set(bounds.map(round3))].sort((a, b) => a - b);

  Object.defineProperties(model, {
    starts: { value: starts, enumerable: false },
    gapStarts: { value: gapStarts, enumerable: false },
    bounds: { value: Float64Array.from(unique), enumerable: false },
  });
}

/** What is being sung at `time` (seconds, the audio element's clock). */
export function positionAt(model, time) {
  if (!model || model.timing === 'none' || !model.lines.length || !Number.isFinite(time)) return BEFORE;

  const g = lastAtOrBefore(model.gapStarts, time);
  if (g >= 0) {
    const gap = model.gaps[g];
    if (time < gap.e) {
      const progress = (time - gap.t) / (gap.e - gap.t);
      return {
        item: gap.item,
        line: gap.before - 1,
        word: -1,
        inWord: false,
        gap: g,
        dots: Math.min(3, 1 + Math.floor(progress * 3 + 1e-9)),
        done: false,
      };
    }
  }

  const li = lastAtOrBefore(model.starts, time);
  if (li < 0) return BEFORE;
  const line = model.lines[li];

  if (li === model.lines.length - 1 && time >= line.until) {
    return { item: model.items.length, line: li, word: line.words ? line.words.length - 1 : -1, inWord: false, gap: -1, dots: 0, done: true };
  }

  let word = -1;
  let inWord = false;
  if (line.words) {
    word = lastAtOrBefore(line.wordStarts, time);
    inWord = word >= 0 && time < line.words[word].e;
  }
  return { item: line.item, line: li, word, inWord, gap: -1, dots: 0, done: false };
}

/** The next moment after `time` at which positionAt can change; Infinity if none. */
export function nextBoundary(model, time) {
  if (!model?.bounds?.length) return Infinity;
  const i = firstAfter(model.bounds, time + 1e-6);
  return i < model.bounds.length ? model.bounds[i] : Infinity;
}

export function samePosition(a, b) {
  return Boolean(a && b) && a.item === b.item && a.line === b.line && a.word === b.word &&
    a.inWord === b.inWord && a.gap === b.gap && a.dots === b.dots && a.done === b.done;
}
