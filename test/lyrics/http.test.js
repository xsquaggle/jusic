'use strict';
/**
 * End to end: the real server.js on a free port, its own data folder
 * (JUSIC_DATA_DIR), a few generated mp3s, a local stand-in for LRCLIB and
 * Genius, and the stub worker as the "python" (JUSIC_LYRICS_PYTHON).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { tempDir, fixture, until, readJsonLines, STUB_WORKER } = require('./_helpers');

const ROOT = path.join(__dirname, '..', '..');
const HAVE_FFMPEG = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

/** A port in 4900–4999 that nothing is listening on. */
async function freePort(skip = []) {
  for (let port = 4900 + Math.floor(Math.random() * 50); port < 5000; port++) {
    if (skip.includes(port)) continue;
    const ok = await new Promise((resolve) => {
      const s = http.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) return port;
  }
  throw new Error('no free port in 4900-4999');
}

function makeMp3(file, { seconds, title, artist, freq = 440 }) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${seconds}`,
    '-ac', '1', '-ar', '22050', '-b:a', '48k', '-id3v2_version', '3'];
  if (title) args.push('-metadata', 'title=' + title);
  if (artist) args.push('-metadata', 'artist=' + artist);
  args.push(file);
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('ffmpeg failed: ' + r.stderr);
}

/** Stand-in for lrclib.net and genius.com, on 127.0.0.1. */
function fakeSites(port) {
  const requests = [];
  const lucid = {
    id: 11, trackName: 'Lucid Dreams', artistName: 'Juice WRLD', albumName: 'GBGR', duration: 3, instrumental: false,
    plainLyrics: 'I still hear the static\nin my room',
    syncedLyrics: '[00:00.50]I still hear the static\n[00:01.50]in my room\n[00:02.60]',
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    requests.push({ path: u.pathname + u.search, ua: req.headers['user-agent'] });
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/lrclib/api/get') {
      return u.searchParams.get('track_name') === 'Lucid Dreams' ? json(200, lucid) : json(404, { code: 404, name: 'TrackNotFound' });
    }
    if (u.pathname === '/lrclib/api/search') {
      const q = (u.searchParams.get('q') || u.searchParams.get('track_name') || '').toLowerCase();
      return json(200, q.startsWith('lucid dreams') ? [lucid] : []);
    }
    if (u.pathname === '/genius/api/search/multi') {
      const q = u.searchParams.get('q').toLowerCase();
      const hits = q.startsWith('hemi') ? [{ type: 'song', result: { id: 1, title: 'Hemi', artist_names: 'Juice WRLD', url: `http://127.0.0.1:${port}/genius/Juice-wrld-hemi-lyrics`, lyrics_state: 'complete' } }] : [];
      return json(200, { response: { sections: [{ type: 'song', hits }] } });
    }
    if (u.pathname === '/genius/Juice-wrld-hemi-lyrics') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(fixture('genius-page.html'));
      return;
    }
    json(404, {});
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, requests })));
}

function api(port, method, route, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: '/api/' + route, headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {} }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, body: json, raw: data });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Collects every event from /api/live. */
function listen(port) {
  const events = [];
  let buffer = '';
  const req = http.get({ host: '127.0.0.1', port, path: '/api/live' }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const ev = /^event: (.+)$/m.exec(block);
        const data = /^data: (.+)$/m.exec(block);
        if (ev && data) events.push({ event: ev[1], data: JSON.parse(data[1]) });
      }
    });
  });
  req.on('error', () => {});
  return { events, close: () => req.destroy() };
}

test('the server answers every lyrics route and streams lyrics events', { skip: !HAVE_FFMPEG && 'ffmpeg is not installed', timeout: 60000 }, async (t) => {
  const dir = tempDir(t, 'jusic-http-');
  const music = path.join(dir, 'music');
  const data = path.join(dir, 'data');
  const engineHome = path.join(dir, 'engine');
  const stubLog = path.join(dir, 'stub.jsonl');
  fs.mkdirSync(music, { recursive: true });
  makeMp3(path.join(music, 'Juice WRLD - Lucid Dreams.mp3'), { seconds: 3, title: 'Lucid Dreams', artist: 'Juice WRLD' });
  fs.copyFileSync(path.join(music, 'Juice WRLD - Lucid Dreams.mp3'), path.join(music, 'Juice WRLD - Lucid Dreams - Copy.mp3'));
  makeMp3(path.join(music, 'Hemi (prod. Nick Mira) v2.mp3'), { seconds: 2, title: 'Hemi', artist: 'Juice WRLD', freq: 330 });
  makeMp3(path.join(music, 'Unknown Leak.mp3'), { seconds: 2, freq: 550 });

  const sitesPort = await freePort();
  const sites = await fakeSites(sitesPort);
  t.after(() => sites.server.close());
  const port = await freePort([sitesPort]);

  const child = spawn(process.execPath, [path.join(ROOT, 'server.js'), music, '--port', String(port), '--no-open'], {
    cwd: ROOT,
    env: {
      ...process.env,
      JUSIC_DATA_DIR: data,
      JUSIC_LRCLIB_BASE: `http://127.0.0.1:${sitesPort}/lrclib`,
      JUSIC_GENIUS_BASE: `http://127.0.0.1:${sitesPort}/genius`,
      JUSIC_LYRICS_HOME: engineHome,
      JUSIC_LYRICS_PYTHON: STUB_WORKER,    // executable, speaks worker.py's protocol
      JUSIC_LYRICS_GAP_MS: '0',
      STUB_DELAY_MS: '5',
      STUB_LOG: stubLog,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (c) => { output += c; });
  child.stderr.on('data', (c) => { output += c; });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  t.after(async () => {
    if (child.exitCode == null) { child.kill('SIGTERM'); await exited; }
  });

  await until(() => /ready:|indexed/.test(output), 15000, 'the server to start:\n' + output);
  const live = listen(port);
  t.after(() => live.close());
  await until(() => live.events.some((e) => e.event === 'hello'), 3000, 'the live stream');

  // The library is untouched by any of this.
  const lib = await api(port, 'GET', 'library');
  assert.equal(lib.status, 200);
  assert.equal(lib.body.count, 4);
  const byFile = Object.fromEntries(lib.body.tracks.map((tr) => [tr.file, tr]));
  const lucid = byFile['Juice WRLD - Lucid Dreams.mp3'];
  const copy = byFile['Juice WRLD - Lucid Dreams - Copy.mp3'];
  const hemi = byFile['Hemi (prod. Nick Mira) v2.mp3'];
  const leak = byFile['Unknown Leak.mp3'];
  assert.equal(copy.duplicateOf, lucid.id);
  assert.equal(hemi.title, 'Hemi');

  // Overview.
  let r = await api(port, 'GET', 'lyrics');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.counts, { words: 0, lines: 0, text: 0, none: 0, missing: 3 });
  assert.equal(r.body.engine.installed, true);
  assert.equal(r.body.queue.running, false);

  // A song with nothing yet.
  r = await api(port, 'GET', 'lyrics/' + lucid.id);
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['engine', 'id', 'lyrics', 'sharedFrom', 'status', 'text']);
  assert.equal(r.body.lyrics, null);
  assert.deepEqual(r.body.status, { phase: 'idle' });

  // Find: LRCLIB, line-synced.
  r = await api(port, 'POST', 'lyrics/' + lucid.id + '/find', { force: false });
  assert.equal(r.status, 200);
  assert.equal(r.body.text.source, 'lrclib');
  assert.equal(r.body.lyrics.timing, 'lines');
  assert.equal(r.body.lyrics.lines[0].text, 'I still hear the static');
  assert.equal(r.body.lyrics.lines[1].e, 2.6);
  assert.ok(sites.requests.some((q) => q.path.startsWith('/lrclib/api/get') && q.ua === 'jusic (local music player)'));
  await until(() => live.events.some((e) => e.event === 'lyrics' && e.data.id === copy.id && e.data.timing === 'lines'), 3000, 'the copy to hear about it');
  assert.ok(live.events.some((e) => e.event === 'lyrics' && e.data.id === lucid.id && e.data.phase === 'searching'));
  assert.ok(fs.existsSync(path.join(data, 'lyrics', lucid.id + '.text.json')), 'records go under JUSIC_DATA_DIR');

  // The copy shares it.
  r = await api(port, 'GET', 'lyrics/' + copy.id);
  assert.equal(r.body.sharedFrom, lucid.id);
  assert.equal(r.body.lyrics.timing, 'lines');

  // Find: Genius (no LRCLIB entry), with its title cleaned of "(prod. …) v2".
  r = await api(port, 'POST', 'lyrics/' + hemi.id + '/find', {});
  assert.equal(r.body.text.source, 'genius');
  assert.equal(r.body.lyrics.timing, 'none');
  assert.ok(sites.requests.some((q) => q.path.startsWith('/genius/api/search/multi?q=Hemi%20Juice%20WRLD') && /Mozilla/.test(q.ua)));

  // Nothing anywhere for the leak.
  r = await api(port, 'POST', 'lyrics/' + leak.id + '/find');
  assert.equal(r.body.text.source, 'none');
  assert.equal(r.body.lyrics, null);

  // Offset.
  r = await api(port, 'PUT', 'lyrics/' + lucid.id + '/offset', { offsetMs: 250 });
  assert.equal(r.status, 200);
  assert.equal(r.body.lyrics.offsetMs, 250);
  r = await api(port, 'PUT', 'lyrics/' + lucid.id + '/offset', { offsetMs: 'soon' });
  assert.equal(r.status, 400);

  // Manual text.
  r = await api(port, 'PUT', 'lyrics/' + leak.id + '/text', { plain: '[Hook]\nmy own words\n\nsecond verse' });
  assert.equal(r.status, 200);
  assert.equal(r.body.text.source, 'manual');
  assert.deepEqual(r.body.lyrics.lines.map((l) => [l.text, l.stanza]), [['my own words', false], ['second verse', true]]);

  // Engine check.
  r = await api(port, 'GET', 'lyrics/engine');
  assert.equal(r.status, 200);
  assert.equal(r.body.installed, true);
  assert.equal(r.body.gpu, 'Stub GPU');
  assert.ok(fs.existsSync(path.join(engineHome, 'engine.json')));

  // Time one song: front of the queue, words when done, live events throughout.
  r = await api(port, 'POST', 'lyrics/' + lucid.id + '/time');
  assert.equal(r.status, 200);
  assert.ok(['queued', 'timing'].includes(r.body.status.phase));
  await until(() => live.events.some((e) => e.event === 'lyrics' && e.data.id === lucid.id && e.data.timing === 'words'), 10000, 'word timing');
  r = await api(port, 'GET', 'lyrics/' + lucid.id);
  assert.equal(r.body.lyrics.timing, 'words');
  assert.equal(r.body.lyrics.textSource, 'lrclib');
  assert.ok(live.events.some((e) => e.event === 'lyrics' && e.data.id === lucid.id && e.data.phase === 'timing' && e.data.stage));
  assert.ok(live.events.some((e) => e.event === 'lyrics-queue' && e.data.current && e.data.current.stage));
  const firstRun = readJsonLines(stubLog).find((l) => l.cmd === 'run');
  assert.equal(firstRun.jobs[0].audio, path.join(music, 'Juice WRLD - Lucid Dreams.mp3'));
  assert.equal(firstRun.jobs[0].out, path.join(data, 'lyrics', lucid.id + '.json'));

  // Prepare every song: Hemi and the leak still need timing; the copy is skipped.
  r = await api(port, 'POST', 'lyrics/batch', { scope: 'all' });
  assert.equal(r.status, 200);
  assert.ok(r.body.queue.batch);
  await until(async () => (await api(port, 'GET', 'lyrics')).body.counts.words === 3, 10000, 'the batch');
  r = await api(port, 'GET', 'lyrics');
  assert.deepEqual(r.body.counts, { words: 3, lines: 0, text: 0, none: 0, missing: 0 });
  assert.equal(r.body.queue.done, 3);
  const timedIds = readJsonLines(stubLog).filter((l) => l.cmd === 'run').flatMap((l) => l.ids);
  assert.deepEqual(timedIds.sort(), [lucid.id, hemi.id, leak.id].sort());
  r = await api(port, 'POST', 'lyrics/batch/stop');
  assert.equal(r.status, 200);
  assert.equal(r.body.queue.pending, 0);
  r = await api(port, 'POST', 'lyrics/batch', { scope: 'some' });
  assert.equal(r.status, 400);

  // Install is Windows-only.
  r = await api(port, 'POST', 'lyrics/engine/install');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /only works on Windows/);

  // Delete forgets both files (the copy loses them too).
  r = await api(port, 'DELETE', 'lyrics/' + lucid.id);
  assert.deepEqual(r.body, { ok: true });
  assert.ok(!fs.existsSync(path.join(data, 'lyrics', lucid.id + '.json')));
  assert.equal((await api(port, 'GET', 'lyrics/' + copy.id)).body.lyrics, null);

  // Errors.
  assert.equal((await api(port, 'GET', 'lyrics/ffffffffffff')).status, 404);
  assert.equal((await api(port, 'GET', 'lyrics/' + lucid.id + '/nope')).status, 404);
  assert.equal((await api(port, 'PATCH', 'lyrics/' + lucid.id)).status, 405);
  assert.equal((await api(port, 'PUT', 'lyrics/' + lucid.id + '/text', '{not json')).status, 400);
  assert.equal((await api(port, 'PUT', 'lyrics/' + lucid.id + '/text', { plain: 5 })).status, 400);

  // Auto-time setting, through the existing state route: opening the song queues it.
  assert.equal((await api(port, 'PUT', 'state', { settings: { lyricsAutoTime: true } })).status, 200);
  r = await api(port, 'GET', 'lyrics/' + lucid.id);
  await until(async () => (await api(port, 'GET', 'lyrics/' + lucid.id)).body.lyrics?.timing === 'words', 10000, 'auto timing');

  // The rest of the server still works, and nothing was written to the repo's data folder.
  assert.equal((await api(port, 'GET', 'scan')).status, 200);
  assert.equal((await api(port, 'GET', 'nope')).status, 404);
  assert.ok(fs.existsSync(path.join(data, 'index.json')));

  // Quitting stops the server cleanly.
  assert.equal((await api(port, 'POST', 'quit')).status, 200);
  const code = await exited;
  assert.equal(code, 0);
});
