'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { Engine, createLineReader, summarizeError, defaultHome, defaultPython } = require('../../lib/lyrics/engine');
const { TimingQueue } = require('../../lib/lyrics/queue');
const { tempDir, STUB_WORKER, until, readJsonLines } = require('./_helpers');

const ROOT = path.join(__dirname, '..', '..');

function stubEngine(t, env = {}, extra = {}) {
  const home = tempDir(t, 'jusic-engine-');
  const log = path.join(home, 'stub-log.jsonl');
  const engine = new Engine({
    root: ROOT,
    home,
    python: process.execPath,      // node runs the stub, which stands in for worker.py
    worker: STUB_WORKER,
    env: { ...process.env, STUB_LOG: log, STUB_DELAY_MS: '5', ...env },
    ...extra,
  });
  return { engine, home, log };
}

/* --------------------------------------------------------- line reading --- */

test('line reader: split chunks, multi-byte characters, CRLF and junk', () => {
  const got = [];
  const junk = [];
  const reader = createLineReader((o) => got.push(o), (l) => junk.push(l));
  const bytes = Buffer.from('{"event":"start","n":2}\r\nnot json\n{"event":"stage","stage":"sépare"}\n[1,2]\n{"broken":\n\n{"event":"end"}');
  // Feed one byte at a time: worst case for splitting "é" and lines.
  for (let i = 0; i < bytes.length; i++) reader.push(bytes.subarray(i, i + 1));
  reader.end();
  assert.deepEqual(got, [{ event: 'start', n: 2 }, { event: 'stage', stage: 'sépare' }, { event: 'end' }]);
  assert.deepEqual(junk, ['not json', '[1,2]', '{"broken":']);
});

test('summarizeError picks the Python exception line', () => {
  assert.equal(summarizeError('Traceback (most recent call last):\n  File "x.py"\ntorch.OutOfMemoryError: CUDA out of memory\n'), 'torch.OutOfMemoryError: CUDA out of memory');
  assert.equal(summarizeError('warning: a\nsomething went wrong\n'), 'something went wrong');
  assert.equal(summarizeError(''), '');
});

test('engine home and interpreter follow the contract', () => {
  assert.equal(defaultHome({ JUSIC_LYRICS_HOME: '/x/y' }, 'linux'), path.resolve('/x/y'));
  assert.equal(defaultHome({ LOCALAPPDATA: 'C:/Users/me/AppData/Local' }, 'win32'), path.join('C:/Users/me/AppData/Local', 'jusic', 'lyrics'));
  assert.match(defaultHome({}, 'linux'), /\.local[\\/]share[\\/]jusic[\\/]lyrics$/);
  assert.equal(defaultPython('/h', 'win32'), path.join('/h', 'venv', 'Scripts', 'python.exe'));
  assert.equal(defaultPython('/h', 'linux'), path.join('/h', 'venv', 'bin', 'python'));
  const e = new Engine({ root: ROOT, env: { JUSIC_LYRICS_HOME: '/nowhere/jusic' }, platform: 'linux' });
  assert.equal(e.python, path.join('/nowhere/jusic', 'venv', 'bin', 'python'));
  assert.equal(e.info().installed, false);
  assert.equal(e.info().error, 'not installed');
});

/* ---------------------------------------------------------------- check --- */

test('check runs the worker, ignores noise, and remembers the answer', async (t) => {
  const { engine, home } = stubEngine(t);
  assert.equal(engine.info().installed, true, 'interpreter present and never checked: assumed fine');
  assert.equal(engine.info().checked, false);
  const result = await engine.check();
  assert.equal(result.ok, true);
  assert.equal(result.gpu, 'Stub GPU');
  const info = engine.info();
  assert.equal(info.installed, true);
  assert.equal(info.cuda, true);
  assert.ok(info.checkedAt > 0);
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'engine.json'), 'utf8'));
  assert.equal(saved.gpu, 'Stub GPU');
  // A new Engine for the same interpreter reads the remembered check.
  const again = new Engine({ root: ROOT, home, python: process.execPath, worker: STUB_WORKER });
  assert.equal(again.info().checked, true);
  // ...but one for another interpreter doesn't trust it.
  const other = new Engine({ root: ROOT, home, python: STUB_WORKER, worker: STUB_WORKER });
  assert.equal(other.info().checked, false);
});

test('a failing check marks the engine as not installed, with the reason', async (t) => {
  const { engine } = stubEngine(t, { STUB_CHECK_FAIL: '1' });
  await engine.check();
  assert.equal(engine.info().installed, false);
  assert.equal(engine.info().error, 'torch is not installed');

  const broken = stubEngine(t, { STUB_DIE_AT_START: '1' }, { worker: path.join(__dirname, 'no-such-worker.py') });
  const r = await broken.engine.check();
  assert.equal(r.ok, false);
  assert.match(r.error, /check failed/);
});

/* ---------------------------------------------------------------- queue --- */

function makeQueue(engine, outDir, { texts = {}, batchSize } = {}) {
  const finished = [];
  const statuses = [];
  let changes = 0;
  const queue = new TimingQueue({
    engine,
    batchSize,
    buildJob: async (id) => (id.startsWith('gone') ? null : {
      id,
      audio: '/music/' + id + '.mp3',
      out: path.join(outDir, id + '.json'),
      text: texts[id] === undefined ? 'line one\nline two' : texts[id],
      synced: null,
      textSource: texts[id] === null ? null : 'lrclib',
      language: null,
      duration: 100,
    }),
    onJobFinished: async (id, outcome) => { finished.push({ id, ...outcome }); },
    onTrackStatus: (id, status) => statuses.push({ id, status }),
    onChange: () => { changes++; },
    options: () => ({ whisper: 'large-v3' }),
  });
  return { queue, finished, statuses, changes: () => changes };
}

test('queue: a batch succeeds, writes timed records, and reports progress', async (t) => {
  const { engine, log } = stubEngine(t);
  const out = tempDir(t);
  const { queue, finished, statuses } = makeQueue(engine, out, { texts: { b: null } });
  assert.deepEqual(queue.overview(), { running: false, current: null, pending: 0, inBatch: 0, done: 0, failed: 0, error: null });

  queue.enqueue(['a']);
  queue.enqueue(['b', 'c']);
  assert.deepEqual(queue.statusOf('b'), { phase: 'queued', position: 2 });
  await until(() => queue.overview().running, 2000, 'the batch to start');
  assert.equal(queue.statusOf('a').phase, 'timing');
  await queue.idle();

  assert.deepEqual(finished.map((f) => [f.id, f.ok]), [['a', true], ['b', true], ['c', true]]);
  assert.equal(finished[0].event.event, 'done');
  assert.equal(finished[0].job.audio, '/music/a.mp3');
  for (const id of ['a', 'b', 'c']) assert.ok(fs.existsSync(path.join(out, id + '.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'b.json'))).textSource, 'transcribed');
  const ov = queue.overview();
  assert.equal(ov.running, false);
  assert.equal(ov.done, 3);
  assert.equal(ov.failed, 0);
  assert.equal(queue.statusOf('a'), null);

  const runs = readJsonLines(log).filter((l) => l.cmd === 'run');
  assert.equal(runs.length, 1, 'one worker process for songs queued together');
  assert.deepEqual(runs[0].options, { whisper: 'large-v3' });
  assert.ok(runs[0].models.endsWith('models') && runs[0].work.endsWith('work'));
  assert.equal(runs[0].jobs[1].text, null);
  // Stages were seen per track along the way.
  assert.ok(statuses.some((s) => s.id === 'a' && s.status && s.status.stage === 'separate'));
  assert.ok(statuses.some((s) => s.id === 'b' && s.status && s.status.stage === 'transcribe'));
});

test('queue: one failing job is reported, the rest finish', async (t) => {
  const { engine } = stubEngine(t, { STUB_FAIL_IDS: 'b' });
  const out = tempDir(t);
  const { queue, finished } = makeQueue(engine, out);
  queue.enqueue(['a', 'b', 'c', 'gone-1']);
  await queue.idle();
  const byId = Object.fromEntries(finished.map((f) => [f.id, f]));
  assert.equal(byId.a.ok, true);
  assert.equal(byId.b.ok, false);
  assert.equal(byId.b.message, 'No vocals found');
  assert.equal(byId.c.ok, true);
  assert.equal(byId['gone-1'].ok, false, 'a vanished track is failed, not sent to the worker');
  assert.equal(queue.overview().failed, 2);
  assert.equal(queue.overview().done, 2);
  assert.equal(queue.overview().error, null);
});

test('queue: a crash mid-batch fails the unfinished jobs with the reason, and does not loop', async (t) => {
  const { engine, log } = stubEngine(t, { STUB_CRASH_AFTER: '1' });
  const out = tempDir(t);
  const { queue, finished } = makeQueue(engine, out, { batchSize: 3 });
  queue.enqueue(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']);
  await queue.idle();

  const runs = readJsonLines(log).filter((l) => l.cmd === 'run');
  // Batch 1 crashes after one song; batch 2 crashes too; then the queue gives up.
  assert.equal(runs.length, 2);
  const byId = Object.fromEntries(finished.map((f) => [f.id, f]));
  assert.equal(byId.a.ok, true);
  assert.equal(byId.b.ok, false);
  assert.match(byId.b.message, /stopped unexpectedly: torch\.OutOfMemoryError: CUDA out of memory/);
  assert.equal(byId.d.ok, true);
  assert.equal(byId.e.ok, false);
  assert.equal(byId.g, undefined, 'never started: not failed, just no longer queued');
  const ov = queue.overview();
  assert.equal(ov.pending, 0);
  assert.equal(ov.running, false);
  assert.match(ov.error, /CUDA out of memory/);
  // Queueing again clears the error and runs again.
  queue.enqueue(['g']);
  assert.equal(queue.overview().error, null);
  await queue.idle();
});

test('queue: a worker that dies before any song stops the queue at once', async (t) => {
  const { engine, log } = stubEngine(t, { STUB_DIE_AT_START: '1' });
  const out = tempDir(t);
  const { queue, finished } = makeQueue(engine, out, { batchSize: 2 });
  queue.enqueue(['a', 'b', 'c', 'd', 'e']);
  await queue.idle();
  assert.equal(readJsonLines(log).filter((l) => l.cmd === 'run').length, 0, 'it died before logging');
  assert.deepEqual(finished.map((f) => f.id), ['a', 'b']);
  assert.match(finished[0].message, /ImportError: DLL load failed/);
  assert.equal(queue.overview().pending, 0);
  assert.match(queue.overview().error, /DLL load failed/);
});

test('queue: a missing interpreter fails the batch with a clear message', async (t) => {
  const home = tempDir(t);
  const engine = new Engine({ root: ROOT, home, python: path.join(home, 'nope', 'python.exe'), worker: STUB_WORKER });
  const { queue, finished } = makeQueue(engine, home);
  queue.enqueue(['a']);
  await queue.idle();
  assert.match(finished[0].message, /Python was not found/);
});

test('queue: stop empties the queue while the running batch finishes; priority jumps the line', async (t) => {
  const { engine, log } = stubEngine(t, { STUB_DELAY_MS: '40' });
  const out = tempDir(t);
  const { queue, finished, statuses } = makeQueue(engine, out, { batchSize: 2 });
  queue.enqueue(['a', 'b', 'c', 'd', 'e', 'f']);
  await until(() => queue.overview().running, 2000, 'the batch to start');
  // a, b are running; c..f wait. An opened song goes to the front of what waits.
  queue.enqueue(['f'], { front: true });
  assert.deepEqual(queue.pending, ['f', 'c', 'd', 'e']);
  assert.deepEqual(queue.statusOf('f'), { phase: 'queued', position: 1 });
  queue.enqueue(['a'], { front: true });
  assert.deepEqual(queue.pending, ['f', 'c', 'd', 'e'], 'a song already running is left alone');
  queue.enqueue(['c']);
  assert.equal(queue.pending.length, 4, 'no duplicates');

  await until(() => queue.running && queue.running.current && queue.running.current.stage === 'separate', 3000, 'the worker to start');
  const cleared = queue.stop();
  assert.deepEqual(cleared, ['f', 'c', 'd', 'e']);
  assert.ok(statuses.some((s) => s.id === 'f' && s.status === null), 'cleared songs are told they are idle');
  assert.equal(queue.overview().running, true, 'the running batch carries on');
  await queue.idle();
  assert.deepEqual(finished.map((f) => [f.id, f.ok]), [['a', true], ['b', true]]);
  assert.equal(readJsonLines(log).filter((l) => l.cmd === 'run').length, 1);
});

test('queue: an opened song goes into the very next batch, ahead of the library', async (t) => {
  const { engine, log } = stubEngine(t, { STUB_DELAY_MS: '20' });
  const out = tempDir(t);
  const { queue } = makeQueue(engine, out, { batchSize: 3 });
  queue.enqueue(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  await until(() => queue.overview().running, 2000, 'the batch to start');
  queue.enqueue(['opened'], { front: true });
  queue.enqueue(['h'], { front: true });
  await queue.idle();
  const runs = readJsonLines(log).filter((l) => l.cmd === 'run').map((l) => l.ids);
  assert.deepEqual(runs, [['a', 'b', 'c'], ['h', 'opened', 'd'], ['e', 'f', 'g']]);
});

test('queue: a stalled worker is killed and its jobs fail', async (t) => {
  const { engine } = stubEngine(t, { STUB_DELAY_MS: '2000' }, { stallMs: 150 });
  const out = tempDir(t);
  const { queue, finished } = makeQueue(engine, out);
  queue.enqueue(['a']);
  await queue.idle();
  assert.equal(finished[0].ok, false);
  assert.equal(finished[0].message, 'The lyrics engine stopped responding');
});

/* -------------------------------------------------------------- install --- */

test('install: only on Windows, unless a setup command is given', async (t) => {
  const home = tempDir(t);
  const linux = new Engine({ root: ROOT, home, platform: 'linux' });
  assert.throws(() => linux.install(), (err) => err.status === 400 && /only works on Windows/.test(err.message));
});

test('install: streams progress, checks the engine, and runs once at a time', async (t) => {
  const home = tempDir(t);
  const script = path.join(home, 'fake-setup.js');
  fs.writeFileSync(script, [
    "console.log(JSON.stringify({ step: 'uv', message: 'Downloading uv' }));",
    "console.log('plain text progress');",
    "console.log(JSON.stringify({ phase: 'done', message: 'Installing torch', pct: 50 }));",
  ].join('\n'));
  const engine = new Engine({
    root: ROOT,
    home,
    python: process.execPath,
    worker: STUB_WORKER,
    platform: 'linux',
    setupCommand: [process.execPath, script],
  });
  const progress = [];
  const first = engine.install((p) => progress.push(p));
  const second = engine.install(() => {});
  assert.equal(first, second, 'a second press joins the running install');
  assert.equal(engine.info().installing, true);
  const result = await first;
  assert.equal(result.ok, true);
  assert.match(result.message, /ready \(Stub GPU\)/);
  assert.equal(engine.info().installing, false);
  assert.equal(engine.info().checked, true);
  assert.deepEqual(progress.map((p) => p.phase), ['installing', 'installing', 'installing', 'installing', 'done']);
  assert.deepEqual(progress.slice(1, 4).map((p) => p.message), ['Downloading uv', 'plain text progress', 'Installing torch']);
  assert.equal(progress[3].pct, 50, 'the script\'s own fields are passed along');

  const failing = path.join(home, 'fail-setup.js');
  fs.writeFileSync(failing, "console.error('Error: no internet'); process.exit(2);");
  const bad = new Engine({ root: ROOT, home, platform: 'linux', setupCommand: [process.execPath, failing] });
  const events = [];
  const r = await bad.install((p) => events.push(p));
  assert.equal(r.ok, false);
  assert.match(r.message, /no internet/);
  assert.equal(events[events.length - 1].phase, 'error');
});
