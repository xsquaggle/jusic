'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { LyricsStore, buildLyrics, linesFromSynced, writeJsonAtomic } = require('../../lib/lyrics/store');
const { tempDir, makeTrack, fakeLibrary } = require('./_helpers');

function setup(t, tracks) {
  const dir = path.join(tempDir(t), 'lyrics');
  const library = fakeLibrary(tracks);
  return { dir, library, store: new LyricsStore({ dir, library }) };
}

const wordsRecord = (id, over = {}) => ({
  version: 1,
  trackId: id,
  duration: 200,
  textSource: 'lrclib',
  timing: 'words',
  offsetMs: 0,
  lines: [{ t: 1, e: 2, text: 'hello there', words: [{ t: 1, e: 1.4, w: 'hello' }, { t: 1.5, e: 2, w: 'there' }], conf: 0.9, stanza: false }],
  engine: { separator: 'x', whisper: 'y', ms: 1 },
  createdAt: 1,
  ...over,
});

test('writeJsonAtomic leaves no temp files and replaces the old file', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'deep', 'a.json');
  await writeJsonAtomic(file, { a: 1 });
  await writeJsonAtomic(file, { a: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 2 });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['a.json']);
});

test('buildLyrics: words record, then LRCLIB lines, then plain text, then null', () => {
  const track = makeTrack({ title: 'Lucid Dreams', duration: 60 });
  const text = {
    source: 'lrclib',
    fetchedAt: 5,
    offsetMs: 120,
    plain: 'one\ntwo\n\nthree',
    synced: [{ t: 1, text: 'one' }, { t: 3, text: 'two' }, { t: 5.5, text: '' }, { t: 8, text: 'three' }],
  };
  const timed = wordsRecord(track.id);
  assert.equal(buildLyrics(text, timed, track), timed);

  const lines = buildLyrics(text, null, track);
  assert.equal(lines.timing, 'lines');
  assert.equal(lines.textSource, 'lrclib');
  assert.equal(lines.offsetMs, 120);
  assert.equal(lines.duration, 60);
  assert.deepEqual(lines.lines.map((l) => [l.t, l.e, l.text, l.stanza, l.words]), [
    [1, 3, 'one', false, null],
    [3, 5.5, 'two', false, null],       // the gap ends it
    [8, 14, 'three', true, null],       // last line: estimated length (6 s at least)
  ]);

  const plain = buildLyrics({ source: 'genius', plain: 'a\nb\n\nc', synced: null }, null, track);
  assert.equal(plain.timing, 'none');
  assert.deepEqual(plain.lines.map((l) => [l.t, l.e, l.text, l.stanza]), [[null, null, 'a', false], [null, null, 'b', false], [null, null, 'c', true]]);

  assert.equal(buildLyrics({ source: 'none', plain: null, synced: null }, null, track), null);
  assert.equal(buildLyrics({ source: 'lrclib', plain: null, synced: null, instrumental: true }, null, track), null);
  assert.equal(buildLyrics(null, null, track), null);
});

test('linesFromSynced: long gaps without a marker are capped; stanzas from plain when lines match', () => {
  const lines = linesFromSynced(
    [{ t: 0, text: 'short line' }, { t: 60, text: 'after a long break' }, { t: 62, text: 'end' }],
    'short line\n\nafter a long break\nend',
    100,
  );
  assert.equal(lines[0].e, 6, 'a short line stays lit for at most 6 s, not until 60 s');
  assert.equal(lines[1].e, 62);
  assert.deepEqual(lines.map((l) => l.stanza), [false, true, false]);
  // Plain that doesn't line up one-to-one is ignored for stanzas.
  const mismatched = linesFromSynced([{ t: 0, text: 'a' }, { t: 1, text: 'b' }], 'a\n\nb\n\nc', 10);
  assert.deepEqual(mismatched.map((l) => l.stanza), [false, false]);
  // The last line never ends before it starts, even past the known duration.
  assert.equal(linesFromSynced([{ t: 50, text: 'x' }], null, 40)[0].e, 56);
});

test('text and timed records round-trip; corrupt files read as missing', async (t) => {
  const track = makeTrack({ title: 'A' });
  const { store, dir } = setup(t, [track]);
  assert.equal(await store.readText(track.id), null);
  const rec = await store.writeText(track.id, { source: 'genius', url: 'https://genius.com/x', plain: 'hi', query: { title: 'A', artist: 'J', duration: 200 } });
  assert.equal(rec.version, 1);
  assert.equal(rec.trackId, track.id);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, track.id + '.text.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['fetchedAt', 'instrumental', 'plain', 'query', 'source', 'synced', 'trackId', 'url', 'version']);
  assert.equal((await store.readText(track.id)).plain, 'hi');

  fs.writeFileSync(path.join(dir, track.id + '.json'), '{"lines": [ broken');
  assert.equal(await store.readTimed(track.id), null);
  fs.writeFileSync(path.join(dir, track.id + '.json'), JSON.stringify({ lines: [{ t: 1 }] }));
  assert.equal(await store.readTimed(track.id), null, 'lines without text are not a record');

  await store.writeTimed(track.id, wordsRecord(track.id));
  assert.equal((await store.readTimed(track.id)).timing, 'words');
  await store.remove(track.id);
  assert.deepEqual(fs.readdirSync(dir), []);
  await store.remove(track.id);   // removing twice is fine
});

test('index summarises what exists and counts kinds', async (t) => {
  const a = makeTrack({ title: 'A' });
  const b = makeTrack({ title: 'B' });
  const c = makeTrack({ title: 'C' });
  const d = makeTrack({ title: 'D' });
  const e = makeTrack({ title: 'E' });
  const { store, dir, library } = setup(t, [a, b, c, d, e]);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, a.id + '.json'), JSON.stringify(wordsRecord(a.id)));
  fs.writeFileSync(path.join(dir, b.id + '.text.json'), JSON.stringify({ source: 'lrclib', plain: 'x', synced: [{ t: 1, text: 'x' }] }));
  fs.writeFileSync(path.join(dir, c.id + '.text.json'), JSON.stringify({ source: 'genius', plain: 'x', synced: null }));
  fs.writeFileSync(path.join(dir, d.id + '.text.json'), JSON.stringify({ source: 'none', plain: null, synced: null }));
  fs.writeFileSync(path.join(dir, 'junk.tmp'), 'x');
  await store.index();
  assert.deepEqual(library.tracks.map((tr) => store.kindOf(tr)), ['words', 'lines', 'text', 'none', 'missing']);
});

test('twins: a copy borrows its original; a same-song file within 1.5 s borrows too; farther does not', async (t) => {
  const original = makeTrack({ title: 'Hemi', file: 'Hemi.mp3', duration: 180 });
  const copy = makeTrack({ title: 'Hemi', file: 'Hemi - Copy.mp3', duration: 180, duplicateOf: original.id });
  const close = makeTrack({ title: 'Hemi', file: 'Hemi (v2).mp3', duration: 181.2 });
  const far = makeTrack({ title: 'Hemi', file: 'Hemi (long).mp3', duration: 190 });
  const other = makeTrack({ title: 'Other', duration: 180 });
  const { store } = setup(t, [original, copy, close, far, other]);
  await store.writeText(original.id, { source: 'lrclib', plain: 'words', synced: [{ t: 1, text: 'words' }] });

  for (const tr of [copy, close]) {
    const r = await store.resolve(tr);
    assert.equal(r.from, original.id, tr.file);
    assert.equal(r.lyrics.timing, 'lines');
    assert.equal(r.lyrics.trackId, tr.id, 'built for the track asked about');
  }
  assert.equal((await store.resolve(far)).lyrics, null);
  assert.equal((await store.resolve(other)).lyrics, null);
  assert.equal(store.ownerId(copy), original.id, 'a copy writes to its original');
  assert.equal(store.ownerId(close), close.id);

  // Its own useful files win over the twin's.
  await store.writeTimed(close.id, wordsRecord(close.id));
  assert.equal((await store.resolve(close)).from, close.id);
  // A twin with word timing beats one with... nothing; the original borrows from its copy too.
  await store.remove(original.id);
  assert.equal((await store.resolve(original)).from, close.id);
  assert.equal(store.kindOf(original), 'words');

  // "Searched, nothing found" on a twin counts as searched (no second lookup), but shows nothing.
  await store.remove(close.id);
  await store.writeText(close.id, { source: 'none' });
  assert.equal(store.kindOf(original), 'none');
  assert.equal((await store.resolve(original)).lyrics, null);
  assert.deepEqual(store.relatedIds(original.id).sort(), [original.id, copy.id, close.id].sort());
});

test('a twin file deleted behind the store\'s back is noticed', async (t) => {
  const original = makeTrack({ title: 'Hemi', file: 'Hemi.mp3' });
  const copy = makeTrack({ title: 'Hemi', file: 'Hemi - Copy.mp3', duplicateOf: original.id });
  const { store } = setup(t, [original, copy]);
  await store.writeText(original.id, { source: 'genius', plain: 'x' });
  fs.unlinkSync(store.textPath(original.id));
  const r = await store.resolve(copy);
  assert.equal(r.lyrics, null);
  assert.equal(r.from, copy.id);
});

test('manual text drops word timing; offsets land on the record being shown', async (t) => {
  const track = makeTrack({ title: 'A' });
  const { store } = setup(t, [track]);
  await store.writeText(track.id, { source: 'lrclib', plain: 'x', synced: [{ t: 1, text: 'x' }] });
  await store.setOffset(track.id, 300);
  assert.equal((await store.resolve(track)).lyrics.offsetMs, 300, 'lines record carries the text offset');

  await store.writeTimed(track.id, wordsRecord(track.id));
  await store.setOffset(track.id, -150);
  const r = await store.resolve(track);
  assert.equal(r.lyrics.timing, 'words');
  assert.equal(r.lyrics.offsetMs, -150);
  assert.equal(r.text.offsetMs, 300, 'the text record keeps its own');

  await store.setManualText(track.id, 'my own words');
  const after = await store.resolve(track);
  assert.equal(after.timed, null);
  assert.equal(after.text.source, 'manual');
  assert.equal(after.lyrics.timing, 'none');

  await store.setManualText(track.id, null);
  const cleared = await store.resolve(track);
  assert.equal(cleared.text.instrumental, true, 'empty text means "no words"');
  assert.equal(cleared.lyrics, null);
});
