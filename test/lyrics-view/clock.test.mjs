/**
 * Position maths and the clock, in Node with a fake <audio> element and fake
 * timers. Run: node --test test/lyrics-view/
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalise, positionAt, nextBoundary, BEFORE, GAP_MIN } from '../../public/js/lyrics/timeline.js';
import { createClock, DRIFT } from '../../public/js/lyrics/clock.js';
import { wordsRecord, linesRecord, plainRecord } from './fixtures.mjs';

/* ------------------------------------------------------------ fakes --- */

/**
 * A fake world: a wall clock in ms, timers keyed to it, and an audio element
 * whose currentTime runs off the wall clock while playing (optionally a little
 * fast or slow, like a real sound card).
 */
function world({ skew = 1 } = {}) {
  let wall = 1000;
  let timers = [];
  let nextId = 1;
  const audio = new EventTarget();
  let media = 0;
  let mediaWall = wall;
  audio.paused = true;
  audio.seeking = false;
  audio.playbackRate = 1;
  Object.defineProperty(audio, 'currentTime', {
    get() {
      return audio.paused ? media : media + ((wall - mediaWall) / 1000) * audio.playbackRate * skew;
    },
    set(v) {
      media = v;
      mediaWall = wall;
      audio.dispatchEvent(new Event('seeking'));
      audio.dispatchEvent(new Event('seeked'));
    },
  });
  const freeze = () => { media = audio.currentTime; mediaWall = wall; };

  const api = {
    audio,
    now: () => wall,
    timers: {
      setTimeout(fn, ms) { const id = nextId++; timers.push({ id, at: wall + Math.max(0, ms), fn }); return id; },
      clearTimeout(id) { timers = timers.filter((t) => t.id !== id); },
    },
    get pendingTimers() { return timers.length; },
    play() { freeze(); audio.paused = false; audio.dispatchEvent(new Event('play')); audio.dispatchEvent(new Event('playing')); },
    pause() { freeze(); audio.paused = true; audio.dispatchEvent(new Event('pause')); },
    setRate(rate) { freeze(); audio.playbackRate = rate; audio.dispatchEvent(new Event('ratechange')); },
    seek(t) { audio.currentTime = t; },
    /** Advance the wall clock, firing timers in order; timeupdate every 250 ms like Chromium. */
    advance(ms, { timeupdate = true } = {}) {
      const end = wall + ms;
      let nextTick = Math.ceil(wall / 250) * 250 + 250;
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const t = timers[0];
        const nextAt = Math.min(t ? t.at : Infinity, timeupdate && !audio.paused ? nextTick : Infinity);
        if (nextAt > end) break;
        wall = nextAt;
        if (t && t.at === nextAt) {
          timers.shift();
          t.fn();
        } else {
          nextTick += 250;
          audio.dispatchEvent(new Event('timeupdate'));
        }
      }
      wall = end;
    },
  };
  return api;
}

/** A word-level reference: which word's [t, e) contains `time`, or -1. */
function wordContaining(model, time) {
  for (const line of model.lines) {
    if (!line.words) continue;
    for (let i = line.words.length - 1; i >= 0; i--) {
      const w = line.words[i];
      if (w.t <= time && time < w.e) return { line: line.index, word: i };
    }
  }
  return null;
}

/* ------------------------------------------------------------ timeline --- */

test('normalise: words record keeps every line, finds the intro and the break', () => {
  const record = wordsRecord();
  const model = normalise(record);
  assert.equal(model.timing, 'words');
  assert.equal(model.lines.length, record.lines.length);
  assert.ok(model.lines.every((l) => l.words && l.words.length));
  // Intro (0 -> 6.2) and the instrumental break before "Okay, look".
  assert.equal(model.gaps.length, 2);
  assert.equal(model.gaps[0].t, 0);
  assert.equal(model.gaps[0].before, 0);
  const okay = model.lines.findIndex((l) => l.text === 'Okay, look');
  assert.equal(model.gaps[1].before, okay);
  assert.ok(model.gaps[1].e - model.gaps[1].t >= GAP_MIN);
  // Items interleave gaps and lines in display order.
  assert.deepEqual(model.items.slice(0, 2), [{ kind: 'gap', index: 0 }, { kind: 'line', index: 0 }]);
  assert.equal(model.items.length, model.lines.length + model.gaps.length);
  // Lines stay in focus until the next thing starts.
  assert.equal(model.lines[0].until, model.lines[1].t);
  assert.equal(model.lines[okay - 1].until, model.gaps[1].t);
});

test('positionAt: before the first line, with and without an intro break', () => {
  const model = normalise(wordsRecord());
  const intro = positionAt(model, 0.5);
  assert.equal(intro.gap, 0);
  assert.equal(intro.dots, 1);
  assert.equal(intro.line, -1);
  assert.equal(positionAt(model, 2.1).dots, 2);   // 6.2 / 3 = 2.07
  assert.equal(positionAt(model, 4.2).dots, 3);

  // Shift the song so the first line starts at 2 s: too short for a break.
  const record = wordsRecord();
  const early = normalise(record, { offsetMs: -4200 });
  assert.equal(early.gaps.length, 1);
  assert.deepEqual(positionAt(early, 1), BEFORE);
  assert.deepEqual(positionAt(early, -10), BEFORE);
});

test('positionAt: inside a word, between words, in a break, past the end', () => {
  const model = normalise(wordsRecord());
  const line = model.lines[1];
  const w = line.words[3];

  const inside = positionAt(model, (w.t + w.e) / 2);
  assert.equal(inside.line, 1);
  assert.equal(inside.word, 3);
  assert.equal(inside.inWord, true);
  assert.equal(inside.item, line.item);

  const between = positionAt(model, w.e + 0.01);   // fixture words have 60 ms pauses
  assert.equal(between.word, 3);
  assert.equal(between.inWord, false);

  const gap = model.gaps[1];
  const mid = positionAt(model, gap.t + (gap.e - gap.t) * 0.5);
  assert.equal(mid.gap, 1);
  assert.equal(mid.dots, 2);
  assert.equal(mid.line, gap.before - 1);
  assert.equal(mid.item, gap.item);

  const last = model.lines[model.lines.length - 1];
  const after = positionAt(model, last.e + 5);
  assert.equal(after.done, true);
  assert.equal(after.item, model.items.length);
  assert.equal(after.line, last.index);
  assert.equal(nextBoundary(model, last.e + 5), Infinity);

  // Exactly on a boundary belongs to what starts there.
  assert.equal(positionAt(model, w.t).word, 3);
  assert.equal(positionAt(model, w.e).inWord, false);
});

test('normalise: overlapping, zero-length and unsorted words', () => {
  const record = {
    timing: 'words',
    lines: [{
      t: 10, e: 12, text: 'a b c d e',
      words: [
        { t: 10.0, e: 10.6, w: 'a' },
        { t: 10.4, e: 10.8, w: 'b' },   // overlaps a
        { t: 10.9, e: 10.9, w: 'c' },   // zero length
        { t: 11.5, e: 11.2, w: 'e' },   // backwards, and listed before d
        { t: 11.1, e: 11.4, w: 'd' },
        { t: 11.6, e: 11.9, w: '  ' },  // blank: dropped
      ],
    }],
  };
  const model = normalise(record);
  const words = model.lines[0].words;
  assert.deepEqual(words.map((w) => w.w), ['a', 'b', 'c', 'd', 'e']);
  assert.ok(words.every((w) => w.e > w.t), 'every word has a length');
  assert.equal(model.lines[0].text, 'a b c d e');

  // During the overlap, the word that started last is the current one.
  assert.equal(positionAt(model, 10.5).word, 1);
  assert.equal(positionAt(model, 10.5).inWord, true);
  // The zero-length word still gets its moment.
  const c = positionAt(model, 10.92);
  assert.equal(c.word, 2);
  assert.equal(c.inWord, true);
  assert.equal(positionAt(model, 11.55).word, 4);
});

test('normalise: offsets shift everything (positive = lyrics later)', () => {
  const base = normalise(wordsRecord());
  const shifted = normalise({ ...wordsRecord(), offsetMs: 250 }, { globalOffsetMs: -100 });
  assert.equal(shifted.shift, 0.15);
  assert.ok(Math.abs(shifted.lines[3].t - (base.lines[3].t + 0.15)) < 1e-9);
  assert.ok(Math.abs(shifted.lines[3].words[2].e - (base.lines[3].words[2].e + 0.15)) < 1e-9);
  // An unsaved nudge overrides the record's own offset.
  assert.equal(normalise({ ...wordsRecord(), offsetMs: 250 }, { offsetMs: 0 }).shift, 0);
  assert.equal(shifted.key, base.key, 'shifting time does not change the text key');
});

test('normalise: line timing, plain text, empty LRC lines', () => {
  const lines = normalise(linesRecord());
  assert.equal(lines.timing, 'lines');
  assert.ok(lines.lines.every((l) => l.words === null));
  // Each line ends where the next starts in LRC; a long one is cut to a guess,
  // so the instrumental still shows as a break.
  assert.equal(lines.gaps.length, 2);
  const p = positionAt(lines, lines.lines[2].t + 0.3);
  assert.equal(p.line, 2);
  assert.equal(p.word, -1);

  const plain = normalise(plainRecord());
  assert.equal(plain.timing, 'none');
  assert.deepEqual(positionAt(plain, 20), BEFORE);
  assert.equal(nextBoundary(plain, 0), Infinity);

  const lrc = normalise({
    timing: 'lines',
    lines: [
      { t: 5, e: null, text: 'one' },
      { t: 8, e: null, text: '' },       // the singer stops here
      { t: 20, e: null, text: 'two' },
      { t: 22, e: null, text: '♪' },
    ],
  });
  assert.equal(lrc.lines.length, 2);
  assert.equal(lrc.lines[0].e, 8);
  assert.equal(lrc.lines[1].stanza, true);
  assert.equal(lrc.gaps.length, 2);   // intro 0-5 and 8-20
  assert.equal(lrc.lines[1].e, 22);

  assert.equal(normalise(null), null);
  assert.equal(normalise({ timing: 'words', lines: [{ text: ' ' }] }), null);
});

/* --------------------------------------------------------------- clock --- */

function runClock(w, model) {
  const calls = [];
  const clock = createClock(w.audio, {
    now: w.now,
    timers: w.timers,
    doc: null,
    onChange: (pos, meta) => calls.push({ pos, meta, audioTime: w.audio.currentTime, clockTime: clock.time() }),
  });
  clock.setModel(model);
  return { clock, calls };
}

test('clock: follows a whole song word by word, only calling back on change', () => {
  const w = world();
  const model = normalise(wordsRecord());
  const { clock, calls } = runClock(w, model);
  clock.start();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].meta.instant, true);
  w.play();
  w.advance(70_000);

  // Every callback describes the moment it fired.
  for (const call of calls) {
    assert.deepEqual(call.pos, positionAt(model, call.meta.time));
    assert.ok(Math.abs(call.meta.time - call.audioTime) <= 0.001, 'reported within 1 ms of the audio clock');
  }
  // Never twice in a row with the same position.
  for (let i = 1; i < calls.length; i++) assert.notDeepEqual(calls[i].pos, calls[i - 1].pos);

  // Every word was current at some point, with its callback within 1 ms of its start.
  const words = model.lines.flatMap((l) => l.words.map((wd, i) => ({ line: l.index, i, t: wd.t })));
  for (const wd of words) {
    const hit = calls.find((c) => c.pos.line === wd.line && c.pos.word === wd.i && c.pos.inWord);
    assert.ok(hit, `word ${wd.line}:${wd.i} was never current`);
    assert.ok(Math.abs(hit.audioTime - wd.t) < 0.0015, `word ${wd.line}:${wd.i} late by ${(hit.audioTime - wd.t) * 1000} ms`);
  }
  assert.equal(calls[calls.length - 1].pos.done, true);
  assert.equal(w.pendingTimers, 0, 'nothing left to wait for after the last line');
  clock.stop();
});

test('clock: playbackRate 1.25 wakes at the right wall-clock moments', () => {
  const w = world();
  const model = normalise(wordsRecord());
  const { clock, calls } = runClock(w, model);
  clock.start();
  w.setRate(1.25);
  w.play();
  w.advance(20_000);    // 25 s of song
  const ticks = calls.filter((c) => c.meta.reason === 'tick');
  assert.ok(ticks.length > 40);
  for (const call of ticks) {
    assert.ok(Math.abs(call.meta.time - call.audioTime) <= 0.001);
    const truth = positionAt(model, call.meta.time);
    assert.equal(call.pos.word, truth.word);
    assert.equal(call.pos.line, truth.line);
  }
  assert.ok(Math.abs(w.audio.currentTime - 25) < 0.01);
  clock.stop();
});

test('clock: seeking into a break, before the first line, and past the end', () => {
  const w = world();
  const model = normalise(wordsRecord());
  const { clock, calls } = runClock(w, model);
  clock.start();
  w.play();
  w.advance(1000);

  const gap = model.gaps[1];
  w.seek(gap.t + (gap.e - gap.t) * 0.7);
  let last = calls[calls.length - 1];
  assert.equal(last.meta.reason, 'seek');
  assert.equal(last.pos.gap, 1);
  assert.equal(last.pos.dots, 3);
  w.advance((gap.e - w.audio.currentTime) * 1000 + 5);
  last = calls[calls.length - 1];
  assert.equal(last.pos.line, gap.before);
  assert.equal(last.pos.gap, -1);

  w.seek(2);
  assert.equal(calls[calls.length - 1].pos.gap, 0);
  assert.equal(calls[calls.length - 1].pos.dots, 1);

  w.seek(80);
  assert.equal(calls[calls.length - 1].pos.done, true);
  w.advance(500);
  assert.equal(w.pendingTimers, 0);
  clock.stop();
});

test('clock: nothing scheduled while paused, stopped or waiting', () => {
  const w = world();
  const model = normalise(wordsRecord());
  const { clock, calls } = runClock(w, model);
  clock.start();
  assert.equal(w.pendingTimers, 0, 'paused at start: no timer');
  w.play();
  assert.equal(w.pendingTimers, 1, 'exactly one timer while playing');
  w.advance(9000);
  assert.equal(w.pendingTimers, 1);
  w.pause();
  assert.equal(w.pendingTimers, 0, 'pausing clears the timer');
  const before = calls.length;
  w.advance(5000);
  assert.equal(calls.length, before, 'silence while paused');

  w.play();
  w.audio.dispatchEvent(new Event('waiting'));
  assert.equal(w.pendingTimers, 0, 'buffering: no timer');
  w.audio.dispatchEvent(new Event('playing'));
  assert.equal(w.pendingTimers, 1);

  clock.stop();
  assert.equal(w.pendingTimers, 0, 'stop clears the timer');
  const after = calls.length;
  w.seek(30);
  w.advance(3000);
  assert.equal(calls.length, after, 'stop removes every listener');
});

test('clock: re-syncs when the sound card clock drifts', () => {
  const w = world({ skew: 1.004 });     // audio runs 0.4 % fast
  const model = normalise(wordsRecord());
  const { clock, calls } = runClock(w, model);
  clock.start();
  w.play();
  w.advance(50_000);
  const syncs = calls.filter((c) => c.meta.reason === 'sync');
  for (const call of calls) {
    assert.ok(Math.abs(call.clockTime - call.audioTime) <= DRIFT + 0.01, `drift ${call.clockTime - call.audioTime}`);
  }
  // The estimate was pulled back at least once (or the drift stayed tiny).
  assert.ok(syncs.length >= 1 || Math.abs(clock.time() - w.audio.currentTime) < DRIFT);
  clock.stop();
});

test('clock: line timing and plain text', () => {
  const w = world();
  const lines = normalise(linesRecord());
  const { clock, calls } = runClock(w, lines);
  clock.start();
  w.play();
  w.advance(70_000);
  const seen = new Set(calls.map((c) => c.pos.line));
  for (const line of lines.lines) assert.ok(seen.has(line.index));
  assert.ok(calls.every((c) => c.pos.word === -1));
  clock.stop();

  const w2 = world();
  const plain = normalise(plainRecord());
  const run = runClock(w2, plain);
  run.clock.start();
  w2.play();
  w2.advance(20_000);
  assert.equal(run.calls.length, 1, 'a static page is announced once');
  assert.equal(w2.pendingTimers, 0);
  run.clock.stop();
});

test('clock: a new model is announced instantly', () => {
  const w = world();
  const { clock, calls } = runClock(w, normalise(wordsRecord()));
  clock.start();
  w.play();
  w.advance(10_000);
  clock.setModel(normalise({ ...wordsRecord(), offsetMs: 500 }));
  const last = calls[calls.length - 1];
  assert.equal(last.meta.reason, 'model');
  assert.equal(last.meta.instant, true);
  w.audio.dispatchEvent(new Event('emptied'));
  assert.equal(calls[calls.length - 1].meta.reason, 'reset');
  clock.stop();
});
