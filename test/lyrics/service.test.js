'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { LyricsService } = require('../../lib/lyrics');
const { tempDir, fakeFetch, networkDown, makeTrack, fakeLibrary, fixture, until, readJsonLines, STUB_WORKER } = require('./_helpers');

const ROOT = path.join(__dirname, '..', '..');

const lrclibEntry = (over) => ({
  id: 7,
  trackName: 'Lucid Dreams',
  artistName: 'Juice WRLD',
  albumName: 'GBGR',
  duration: 239,
  instrumental: false,
  plainLyrics: 'one\ntwo\n\nthree',
  syncedLyrics: '[00:01.00]one\n[00:03.00]two\n[00:05.00]\n[00:08.00]three',
  ...over,
});

/**
 * A fake internet: LRCLIB knows the songs in `lrclib` (title -> entry),
 * Genius knows the songs in `genius` (title -> page html).
 */
function internet({ lrclib = {}, genius = {}, down = false } = {}) {
  return fakeFetch((url) => {
    if (down) networkDown();
    const u = new URL(url);
    if (u.hostname === 'lrclib.net') {
      if (u.pathname === '/api/get') {
        const e = lrclib[u.searchParams.get('track_name')];
        return e ? { body: e } : { status: 404, body: { code: 404 } };
      }
      const q = (u.searchParams.get('q') || u.searchParams.get('track_name') || '').toLowerCase();
      return { body: Object.entries(lrclib).filter(([title]) => q.startsWith(title.toLowerCase())).map(([, e]) => e) };
    }
    if (u.hostname === 'genius.com') {
      if (u.pathname === '/api/search/multi') {
        const q = u.searchParams.get('q').toLowerCase();
        const hits = Object.keys(genius).filter((title) => q.startsWith(title.toLowerCase())).map((title, i) => ({
          type: 'song',
          result: { id: i + 1, title, artist_names: 'Juice WRLD', url: 'https://genius.com/Juice-wrld-' + title.toLowerCase().replace(/\W+/g, '-') + '-lyrics', lyrics_state: 'complete' },
        }));
        return { body: { response: { sections: [{ type: 'song', hits }] } } };
      }
      const title = Object.keys(genius).find((tt) => u.pathname === '/Juice-wrld-' + tt.toLowerCase().replace(/\W+/g, '-') + '-lyrics');
      return title ? { body: genius[title] } : { status: 404 };
    }
    throw new Error('unexpected host ' + url);
  });
}

function setup(t, { tracks, fetch = internet(), settings = {}, engine = 'stub', stubEnv = {} } = {}) {
  const dir = tempDir(null);
  const music = path.join(dir, 'music');
  const library = fakeLibrary(tracks, music);
  const events = [];
  const home = path.join(dir, 'engine');
  const log = path.join(dir, 'stub-log.jsonl');
  const engineOptions = engine === 'stub'
    ? { home, python: process.execPath, worker: STUB_WORKER, env: { ...process.env, STUB_DELAY_MS: '5', STUB_LOG: log, ...stubEnv } }
    : { home, python: path.join(home, 'missing-python') };
  const service = new LyricsService({
    root: ROOT,
    dataDir: path.join(dir, 'data'),
    library,
    getSettings: () => settings,
    emit: (event, data) => events.push({ event, data }),
    fetch,
    gapMs: 0,
    env: {},
    engine: engineOptions,
  });
  // Stop everything the service started before its folder goes away.
  t.after(() => {
    service.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { service, library, events, settings, dir, log, fetch };
}

const lucid = () => makeTrack({ title: 'Lucid Dreams', file: 'Juice WRLD - Lucid Dreams.mp3', duration: 239.4 });
const hemi = () => makeTrack({ title: 'Hemi', file: 'Hemi (prod. Nick Mira).mp3', duration: 180, artist: null });

test('find: LRCLIB synced lyrics become a lines record; live events say so', async (t) => {
  const track = lucid();
  const { service, events, fetch } = setup(t, { tracks: [track], fetch: internet({ lrclib: { 'Lucid Dreams': lrclibEntry() } }) });
  const before = await service.state(track.id);
  assert.equal(before.lyrics, null);
  assert.equal(before.text, null);
  assert.deepEqual(before.status, { phase: 'idle' });
  assert.equal(before.engine.installed, true);

  const s = await service.find(track.id);
  assert.equal(s.text.source, 'lrclib');
  assert.deepEqual(s.text.query, { title: 'Lucid Dreams', artist: 'Juice WRLD', duration: 239.4 });
  assert.equal(s.lyrics.timing, 'lines');
  assert.deepEqual(s.lyrics.lines.map((l) => [l.t, l.e, l.text, l.stanza]), [[1, 3, 'one', false], [3, 5, 'two', false], [8, 14, 'three', true]]);
  assert.deepEqual(s.status, { phase: 'idle' });
  const lyricEvents = events.filter((e) => e.event === 'lyrics').map((e) => e.data);
  assert.deepEqual(lyricEvents, [
    { id: track.id, phase: 'searching', timing: null },
    { id: track.id, phase: 'idle', timing: 'lines' },
  ]);

  // Found once: opening it again doesn't search again.
  const calls = fetch.calls.length;
  await service.find(track.id);
  assert.equal(fetch.calls.length, calls);
});

test('find: Genius when LRCLIB has nothing, unless the setting turns Genius off', async (t) => {
  const track = hemi();
  const other = makeTrack({ title: 'Lonely Leak', file: 'leak.mp3' });
  const settings = {};
  const { service, fetch } = setup(t, {
    tracks: [track, other, makeTrack({ title: 'Filler', file: 'a.mp3' }), makeTrack({ title: 'Filler 2', file: 'b.mp3' })],
    fetch: internet({ genius: { Hemi: fixture('genius-page.html'), 'Lonely Leak': fixture('genius-page.html') } }),
    settings,
  });
  const s = await service.find(track.id);
  assert.equal(s.text.source, 'genius');
  assert.equal(s.text.url, 'https://genius.com/Juice-wrld-hemi-lyrics');
  assert.equal(s.lyrics.timing, 'none');
  assert.equal(s.lyrics.lines[0].text, 'Yeah, yeah');
  // No artist tag: the library's most common artist is used.
  assert.ok(fetch.calls.some((c) => c.url.includes('artist_name=Juice%20WRLD')));

  settings.lyricsGenius = false;
  const n = await service.find(other.id);
  assert.equal(n.text.source, 'none');
  assert.equal(n.lyrics, null);
  assert.ok(!fetch.calls.some((c) => c.url.includes('genius.com') && c.url.includes('Lonely')));
});

test('find: a network failure is "try later", never saved as "no lyrics"', async (t) => {
  const track = lucid();
  const fetch = internet({ down: true });
  const { service, dir } = setup(t, { tracks: [track], fetch });
  const s = await service.find(track.id);
  assert.equal(s.status.phase, 'error');
  assert.match(s.status.message, /Couldn't reach LRCLIB.*Try again later/);
  assert.equal(s.text, null);
  assert.ok(!fs.existsSync(path.join(dir, 'data', 'lyrics', track.id + '.text.json')));
  assert.equal((await service.overview()).counts.missing, 1);
});

test('find: Genius refusing us still counts as searched (LRCLIB answered); it is asked again later', async (t) => {
  const track = hemi();
  let geniusUp = false;
  const fetch = fakeFetch((url) => {
    const u = new URL(url);
    if (u.hostname === 'lrclib.net') return u.pathname === '/api/get' ? { status: 404 } : { body: [] };
    if (!geniusUp) return { status: 403, body: 'Just a moment...' };
    if (u.pathname === '/api/search/multi') {
      return { body: { response: { sections: [{ hits: [{ type: 'song', result: { id: 1, title: 'Hemi', artist_names: 'Juice WRLD', url: 'https://genius.com/Juice-wrld-hemi-lyrics' } }] }] } } };
    }
    return { body: fixture('genius-page.html') };
  });
  const { service } = setup(t, { tracks: [track], fetch });
  const s = await service.find(track.id);
  assert.equal(s.text.source, 'none');
  assert.deepEqual(s.text.skipped, ['genius']);
  assert.deepEqual(s.status, { phase: 'idle' });

  // Opening it again asks Genius again (only Genius was missing)...
  const calls = fetch.calls.length;
  geniusUp = true;
  const again = await service.find(track.id);
  assert.ok(fetch.calls.length > calls);
  assert.equal(again.text.source, 'genius');
  // ...and once it has an answer, it stops asking.
  const settled = fetch.calls.length;
  await service.find(track.id);
  assert.equal(fetch.calls.length, settled);
});

test('find with force: refetches, drops timing made from other words, keeps text when nothing is found', async (t) => {
  const track = lucid();
  const songs = { 'Lucid Dreams': lrclibEntry() };
  const { service } = setup(t, { tracks: [track], fetch: internet({ lrclib: songs }) });
  await service.find(track.id);
  await service.store.writeTimed(track.id, { version: 1, timing: 'words', textSource: 'lrclib', lines: [{ t: 1, e: 2, text: 'one', words: [] }] });

  // Same words again: the timing stays.
  assert.equal((await service.find(track.id, { force: true })).lyrics.timing, 'words');
  // Corrected words upstream: the old timing goes.
  songs['Lucid Dreams'] = lrclibEntry({ plainLyrics: 'one\ntwo\n\nthree!', syncedLyrics: '[00:01.00]one\n[00:03.00]two\n[00:08.00]three!' });
  const changed = await service.find(track.id, { force: true });
  assert.equal(changed.lyrics.timing, 'lines');
  assert.equal(changed.lyrics.lines[2].text, 'three!');
  // Gone upstream: a forced retry that finds nothing keeps what we had.
  delete songs['Lucid Dreams'];
  const kept = await service.find(track.id, { force: true });
  assert.equal(kept.text.source, 'lrclib');
});

test('concurrent finds for one song share a single lookup', async (t) => {
  const track = lucid();
  const fetch = internet({ lrclib: { 'Lucid Dreams': lrclibEntry() } });
  const { service } = setup(t, { tracks: [track], fetch });
  const [a, b] = await Promise.all([service.find(track.id), service.find(track.id)]);
  assert.equal(a.text.source, 'lrclib');
  assert.equal(b.text.source, 'lrclib');
  assert.equal(fetch.calls.length, 1);
});

test('a copy shares its original: lookups and edits go to the original', async (t) => {
  const original = lucid();
  const copy = makeTrack({ title: 'Lucid Dreams', file: 'Juice WRLD - Lucid Dreams - Copy.mp3', duration: 239.4, duplicateOf: original.id, isCopy: true });
  const { service, events } = setup(t, { tracks: [original, copy], fetch: internet({ lrclib: { 'Lucid Dreams': lrclibEntry() } }) });
  const s = await service.find(copy.id);
  assert.equal(s.sharedFrom, original.id);
  assert.equal(s.lyrics.timing, 'lines');
  assert.ok(fs.existsSync(service.store.textPath(original.id)));
  assert.ok(!fs.existsSync(service.store.textPath(copy.id)));
  // Both ids hear about it.
  assert.ok(events.some((e) => e.event === 'lyrics' && e.data.id === copy.id && e.data.timing === 'lines'));

  const edited = await service.setText(copy.id, '[Verse]\nmy words\r\n');
  assert.equal(edited.text.source, 'manual');
  assert.equal(edited.text.plain, 'my words');
  assert.equal((await service.state(original.id)).text.plain, 'my words');

  const offset = await service.setOffset(copy.id, 250.4);
  assert.equal(offset.lyrics.offsetMs, 250);
  assert.equal((await service.state(original.id)).lyrics.offsetMs, 250);

  assert.deepEqual(await service.remove(copy.id), { ok: true });
  assert.equal((await service.state(original.id)).lyrics, null);
});

test('offsets and text are validated', async (t) => {
  const track = lucid();
  const { service } = setup(t, { tracks: [track] });
  await assert.rejects(service.setOffset(track.id, 'abc'), (e) => e.status === 400);
  await assert.rejects(service.setOffset(track.id, null), (e) => e.status === 400);
  await assert.rejects(service.setOffset(track.id, 100), (e) => e.status === 404, 'nothing to shift yet');
  await assert.rejects(service.setText(track.id, 42), (e) => e.status === 400);
  await assert.rejects(service.state('ffffffffffff'), (e) => e.status === 404);
  await service.setText(track.id, 'a');
  assert.equal((await service.setOffset(track.id, 99999999)).lyrics.offsetMs, 60000, 'clamped');
});

test('manual text keeps timing only when the words are the same', async (t) => {
  const track = lucid();
  const { service } = setup(t, { tracks: [track] });
  await service.setText(track.id, 'one\ntwo');
  await service.store.writeTimed(track.id, { version: 1, timing: 'words', textSource: 'manual', lines: [{ t: 1, e: 2, text: 'one', words: [] }] });
  assert.equal((await service.setText(track.id, 'one\r\ntwo\n')).lyrics.timing, 'words');
  assert.equal((await service.setText(track.id, 'one\ntwo!')).lyrics.timing, 'none');
});

test('time: needs the engine (409), then queues at the front and shows word timing when done', async (t) => {
  const track = lucid();
  const missing = setup(t, { tracks: [track], engine: 'missing' });
  await assert.rejects(missing.service.time(track.id), (e) => e.status === 409 && /not installed/.test(e.message));

  const failing = setup(t, { tracks: [track], stubEnv: { STUB_CHECK_FAIL: '1' } });
  await assert.rejects(failing.service.time(track.id), (e) => e.status === 409 && /torch is not installed/.test(e.message));

  const { service, events, log } = setup(t, { tracks: [track], fetch: internet({ lrclib: { 'Lucid Dreams': lrclibEntry() } }) });
  const s = await service.time(track.id);
  // It looked for words first, so the engine aligns real text.
  assert.equal(s.text.source, 'lrclib');
  assert.ok(['queued', 'timing'].includes(s.status.phase));
  await service.queue.idle();
  const done = await service.state(track.id);
  assert.equal(done.lyrics.timing, 'words');
  assert.equal(done.lyrics.textSource, 'lrclib');
  assert.deepEqual(done.status, { phase: 'idle' });
  const run = readJsonLines(log).find((l) => l.cmd === 'run');
  assert.equal(run.jobs[0].text, 'one\ntwo\n\nthree');
  assert.deepEqual(run.jobs[0].synced.map((l) => l.text), ['one', 'two', 'three'], 'gaps are not sent to the engine');
  assert.equal(run.jobs[0].audio, path.join(service.library.root, track.file));
  assert.equal(run.jobs[0].out, service.store.timedPath(track.id));
  const phases = events.filter((e) => e.event === 'lyrics').map((e) => e.data.phase);
  assert.ok(phases.includes('timing'));
  assert.deepEqual(events.filter((e) => e.event === 'lyrics').pop().data, { id: track.id, phase: 'idle', timing: 'words' });
  assert.ok(events.some((e) => e.event === 'lyrics-queue' && e.data.running && e.data.current));
  assert.equal((await service.overview()).counts.words, 1);
});

test('time: a job error shows on the song; words changed mid-run discard the stale timing', async (t) => {
  const track = lucid();
  const { service } = setup(t, { tracks: [track], stubEnv: { STUB_FAIL_IDS: track.id } });
  await service.setText(track.id, 'hello');
  await service.time(track.id);
  await service.queue.idle();
  const s = await service.state(track.id);
  assert.deepEqual(s.status, { phase: 'error', message: 'No vocals found' });

  const other = makeTrack({ title: 'Other', file: 'other.mp3' });
  const slow = setup(t, { tracks: [other], stubEnv: { STUB_DELAY_MS: '60' } });
  await slow.service.setText(other.id, 'first words');
  await slow.service.time(other.id);
  await until(() => slow.service.queue.statusOf(other.id)?.stage === 'separate', 3000, 'separation');
  await slow.service.setText(other.id, 'second words');
  await slow.service.queue.idle();
  const after = await slow.service.state(other.id);
  assert.equal(after.lyrics.timing, 'none', 'timing of the first words was dropped');
  assert.equal(after.text.plain, 'second words');
});

test('auto-time: off by default; on, opening a song finds text and queues it', async (t) => {
  const track = lucid();
  const settings = {};
  const { service } = setup(t, { tracks: [track], settings, fetch: internet({ lrclib: { 'Lucid Dreams': lrclibEntry() } }) });
  await service.state(track.id);
  assert.equal(service.queue.has(track.id), false);
  assert.equal(service.queue.overview().running, false);

  settings.lyricsAutoTime = true;
  await service.state(track.id);
  await until(() => service.queue.overview().done === 1, 5000, 'auto timing');
  const s = await service.state(track.id);
  assert.equal(s.lyrics.timing, 'words');
  // Timed: opening it again queues nothing.
  await service.state(track.id);
  assert.equal(service.queue.has(track.id), false);
});

test('batch: text for every song (copies and covered twins skipped), then timing; overview counts', async (t) => {
  const a = lucid();
  const aCopy = makeTrack({ title: 'Lucid Dreams', file: 'Lucid Dreams - Copy.mp3', duration: 239.4, duplicateOf: a.id });
  const aTwin = makeTrack({ title: 'Lucid Dreams', file: 'Lucid Dreams (CDQ).mp3', duration: 240 });
  const b = hemi();
  const c = makeTrack({ title: 'Unknown Leak', file: 'leak.mp3' });
  const d = makeTrack({ title: 'Beat', file: 'beat.mp3', qualifiers: ['Instrumental'] });
  const fetch = internet({
    lrclib: { 'Lucid Dreams': lrclibEntry(), Beat: lrclibEntry({ trackName: 'Beat', duration: 200, instrumental: true, plainLyrics: null, syncedLyrics: null }) },
    genius: { Hemi: fixture('genius-page.html') },
  });
  const { service, log, events } = setup(t, { tracks: [a, aCopy, aTwin, b, c, d], fetch });

  const before = await service.overview();
  assert.deepEqual(before.counts, { words: 0, lines: 0, text: 0, none: 0, missing: 5 }, 'the copy is not counted');
  assert.equal(before.engine.installed, true);

  const started = await service.startBatch({ scope: 'all' });
  assert.equal(started.queue.batch.phase, 'text');
  assert.equal((await service.startBatch()).queue.batch.startedAt, started.queue.batch.startedAt, 'a second press joins');
  await until(() => service.batch && !service.batch.active, 5000, 'the text phase');
  await service.queue.idle();

  const batch = service.batch;
  assert.equal(batch.phase, 'timing');
  assert.equal(batch.total, 5);
  assert.equal(batch.found, 3, 'Lucid Dreams, Hemi, Beat');
  assert.equal(batch.notFound, 1, 'Unknown Leak');
  assert.equal(batch.queued, 3, 'Lucid Dreams, Hemi, and the leak (transcribed); not the twin, not the instrumental');
  assert.ok(!fetch.calls.some((c2) => c2.url.includes('CDQ')));
  const lucidLookups = fetch.calls.filter((c2) => c2.url.includes('lrclib') && c2.url.includes('Lucid')).length;
  assert.equal(lucidLookups, 1, 'the twin borrowed the first lookup');

  const runs = readJsonLines(log).filter((l) => l.cmd === 'run');
  assert.deepEqual(runs.flatMap((r) => r.ids).sort(), [a.id, b.id, c.id].sort());
  const leakJob = runs.flatMap((r) => r.jobs).find((j) => j.id === c.id);
  assert.equal(leakJob.text, null);

  const after = await service.overview();
  assert.deepEqual(after.counts, { words: 4, lines: 0, text: 0, none: 1, missing: 0 }, 'the twin shows the original\'s timing');
  assert.equal(after.queue.done, 3);
  assert.ok(events.some((e) => e.event === 'lyrics-queue' && e.data.batch && e.data.batch.phase === 'text'));
});

test('batch: stop during the text phase; an unreachable internet stops the search early', async (t) => {
  const tracks = Array.from({ length: 12 }, (_, i) => makeTrack({ title: 'Song ' + i, file: 's' + i + '.mp3' }));
  const slowNet = fakeFetch(() => ({ body: [], delayMs: 30 }));
  const { service } = setup(t, { tracks, fetch: slowNet });
  await service.startBatch();
  await until(() => service.batch.done >= 1, 3000, 'first lookups');
  const ov = await service.stopBatch();
  assert.equal(ov.queue.batch.phase, 'stopped');
  assert.equal(ov.queue.pending, 0);
  await until(() => !service.batch.active, 3000, 'the batch to wind down');
  assert.ok(service.batch.done < 12);
  const queuedBeforeStop = service.batch.queued;
  await service.queue.idle();
  // Songs searched before the stop were already being transcribed; nothing after it.
  assert.equal(service.queue.overview().done + service.queue.overview().failed, queuedBeforeStop);
  assert.ok(queuedBeforeStop < 12);

  const down = setup(t, { tracks, fetch: internet({ down: true }) });
  await down.service.startBatch();
  await until(() => !down.service.batch.active, 5000, 'the batch to give up');
  assert.equal(down.service.batch.failed, 5);
  assert.match(down.service.batch.message, /can't be reached/);
  assert.equal(down.service.batch.queued, 0, 'songs that could not be looked up are not transcribed');
  assert.equal(down.service.queue.overview().running, false);
});

test('batch: songs that already have words start timing before the lookups finish', async (t) => {
  const ready = makeTrack({ title: 'Has Words', file: 'ready.mp3' });
  const others = Array.from({ length: 6 }, (_, i) => makeTrack({ title: 'Slow ' + i, file: 'slow' + i + '.mp3' }));
  const { service } = setup(t, { tracks: [ready, ...others], fetch: fakeFetch(() => ({ body: [], delayMs: 40 })) });
  await service.setText(ready.id, 'already here');
  await service.startBatch();
  await until(() => service.queue.overview().done >= 1, 5000, 'the first song to be timed');
  assert.equal(service.batch.active, true, 'lookups are still going');
  assert.equal((await service.state(ready.id)).lyrics.timing, 'words');
  await service.stopBatch();
  await service.queue.idle();
  // The lookup that was in flight still finishes; let it before tearing down.
  await until(() => !service.batch.active, 5000, 'the stopped batch to end');
  assert.equal(service.batch.phase, 'stopped');
  assert.ok(service.batch.done < 6, 'the stop ended the lookups early');
});

test('batch: a Genius that keeps refusing is skipped; those songs are transcribed, then re-found and re-timed next time', async (t) => {
  const tracks = Array.from({ length: 6 }, (_, i) => makeTrack({ title: 'Leak ' + i, file: 'leak' + i + '.mp3' }));
  let geniusUp = false;
  const fetch = fakeFetch((url) => {
    const u = new URL(url);
    if (u.hostname === 'lrclib.net') return u.pathname === '/api/get' ? { status: 404 } : { body: [] };
    if (!geniusUp) return { status: 403, body: 'challenge' };
    if (u.pathname === '/api/search/multi') {
      const title = u.searchParams.get('q').replace(/ Juice WRLD$/, '');
      return { body: { response: { sections: [{ hits: [{ type: 'song', result: { id: 1, title, artist_names: 'Juice WRLD', url: 'https://genius.com/' + title.replace(/ /g, '-') } }] }] } } };
    }
    return { body: '<div data-lyrics-container="true">[Verse]<br>words of ' + u.pathname.slice(1).replace(/-/g, ' ') + '</div>' };
  });
  const { service, log } = setup(t, { tracks, fetch });

  await service.startBatch();
  await until(() => !service.batch.active, 5000, 'first batch');
  await service.queue.idle();
  assert.equal(service.batch.notFound, 6);
  assert.equal(service.batch.failed, 0);
  assert.match(service.batch.message, /Genius isn't answering/);
  const geniusAsked = fetch.calls.filter((c) => c.url.includes('genius.com')).length;
  assert.equal(geniusAsked, 3, 'three refusals, then Genius is left alone for the rest of the run');
  for (const tr of tracks) {
    const st = await service.state(tr.id);
    assert.equal(st.lyrics.timing, 'words');
    assert.equal(st.lyrics.textSource, 'transcribed');
  }

  // Genius is back: the next run asks it for those songs, and times the real words.
  geniusUp = true;
  await service.startBatch();
  await until(() => !service.batch.active, 5000, 'second batch');
  await service.queue.idle();
  assert.equal(service.batch.found, 6);
  for (const tr of tracks) {
    const st = await service.state(tr.id);
    assert.equal(st.text.source, 'genius');
    assert.equal(st.lyrics.timing, 'words');
    assert.equal(st.lyrics.textSource, 'genius');
    assert.equal(st.lyrics.lines[0].text, 'words of ' + tr.title);
  }
  assert.equal(readJsonLines(log).filter((l) => l.cmd === 'run').flatMap((l) => l.ids).length, 12);
});

test('batch without the engine only looks for text', async (t) => {
  const track = lucid();
  const { service } = setup(t, { tracks: [track], engine: 'missing', fetch: internet({ lrclib: { 'Lucid Dreams': lrclibEntry() } }) });
  await service.startBatch();
  await until(() => !service.batch.active, 3000, 'batch');
  assert.equal(service.batch.found, 1);
  assert.match(service.batch.message, /not installed/);
  assert.equal(service.batch.phase, 'done');
});

test('batch: stop during timing empties the queue, the running batch finishes', async (t) => {
  const tracks = Array.from({ length: 12 }, (_, i) => makeTrack({ title: 'Song ' + i, file: 's' + i + '.mp3' }));
  const { service, log } = setup(t, { tracks, stubEnv: { STUB_DELAY_MS: '25' } });
  for (const tr of tracks) await service.setText(tr.id, 'words for ' + tr.title);
  await service.startBatch();
  await until(() => service.queue.overview().running, 5000, 'timing to start');
  assert.equal(service.queue.overview().pending, 4, 'eight in the first batch, four waiting');
  const ov = await service.stopBatch();
  assert.equal(ov.queue.pending, 0);
  assert.equal(ov.queue.running, true);
  await service.queue.idle();
  assert.equal(readJsonLines(log).filter((l) => l.cmd === 'run').length, 1);
  assert.equal((await service.overview()).counts.words, 8);
});

test('shutdown: a lookup still in flight writes nothing afterwards', async (t) => {
  const track = lucid();
  const { service, dir } = setup(t, { tracks: [track], fetch: fakeFetch(() => ({ body: [], delayMs: 60 })) });
  const finding = service.find(track.id);
  await until(() => service.finding.size === 1, 2000, 'the lookup to start');
  service.shutdown();
  await finding.catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(fs.existsSync(path.join(dir, 'data', 'lyrics', track.id + '.text.json')), false);
});

test('a title that starts with "<artist> - " is searched without the artist', (t) => {
  const a = makeTrack({ title: 'Test Artist - Night Static', artist: 'Test Artist', file: 'Test Artist - Night Static.mp3', duration: 70 });
  const b = makeTrack({ title: 'Someone Else - Night Static', artist: 'Test Artist', file: 'Someone Else - Night Static.mp3', duration: 70 });
  const { service } = setup(t, { tracks: [a, b] });
  assert.equal(service.query(a).title, 'Night Static');
  assert.equal(service.query(b).title, 'Someone Else - Night Static', 'only the track\'s own artist is dropped');
});
