#!/usr/bin/env node
'use strict';
/**
 * A stand-in for tools/lyrics/worker.py that speaks the same protocol
 * (design/LYRICS_PLAN.md), for tests. It can be run either as
 *   node _stub-worker.js run --jobs …            (worker = this file)
 *   _stub-worker.js path/to/worker.py run --jobs … (this file as the "python")
 *
 * Behaviour comes from the environment:
 *   STUB_DELAY_MS     pause per stage (default 10)
 *   STUB_FAIL_IDS     comma-separated job ids that get an "error" event
 *   STUB_CRASH_AFTER  exit 3 with a traceback after this many finished jobs
 *   STUB_DIE_AT_START exit 1 at once, before any job
 *   STUB_LOG          append one JSON line per invocation: { cmd, ids }
 *   STUB_CHECK_FAIL   `check` reports ok: false
 */

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const cmdIndex = args.findIndex((a) => ['check', 'run', 'selftest'].includes(a));
const cmd = cmdIndex === -1 ? null : args[cmdIndex];
const opt = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? null : args[i + 1];
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const delay = Number(process.env.STUB_DELAY_MS || 10);
const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

function log(entry) {
  if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(entry) + '\n');
}

function timedRecord(job, ms) {
  const lines = [];
  const source = job.text || 'la la la\nna na na';
  let t = 1;
  let stanza = false;
  for (const raw of source.split('\n')) {
    const text = raw.trim();
    if (!text) { stanza = lines.length > 0; continue; }
    const words = text.split(/\s+/).map((w) => {
      const word = { t: Math.round(t * 1000) / 1000, e: Math.round((t + 0.3) * 1000) / 1000, w };
      t += 0.4;
      return word;
    });
    lines.push({ t: words[0].t, e: words[words.length - 1].e, text, words, conf: 0.9, stanza });
    stanza = false;
    t += 0.5;
  }
  return {
    version: 1,
    trackId: job.id,
    duration: job.duration,
    textSource: job.text ? job.textSource || 'manual' : 'transcribed',
    timing: 'words',
    offsetMs: 0,
    lines,
    engine: { separator: 'stub', whisper: 'stub', ms },
    createdAt: Date.now(),
  };
}

async function run() {
  if (process.env.STUB_DIE_AT_START) {
    process.stderr.write('Traceback (most recent call last):\n  File "worker.py", line 1\nImportError: DLL load failed while importing torch\n');
    process.exit(1);
  }
  const payload = JSON.parse(fs.readFileSync(opt('--jobs'), 'utf8'));
  const jobs = payload.jobs;
  log({ cmd: 'run', ids: jobs.map((j) => j.id), options: payload.options, models: opt('--models'), work: opt('--work'), jobs });
  const failIds = new Set((process.env.STUB_FAIL_IDS || '').split(',').filter(Boolean));
  const crashAfter = process.env.STUB_CRASH_AFTER != null ? Number(process.env.STUB_CRASH_AFTER) : Infinity;

  process.stderr.write('stub: loading\n');
  out({ event: 'start', n: jobs.length });
  // Junk on stdout and a line delivered in two pieces: the server has to cope.
  process.stdout.write('this is not json\n');
  const half = JSON.stringify({ event: 'stage', stage: 'load-separator' });
  process.stdout.write(half.slice(0, 10));
  await sleep(delay);
  process.stdout.write(half.slice(10) + '\n');

  for (let i = 0; i < jobs.length; i++) {
    out({ event: 'stage', stage: 'separate', id: jobs[i].id, i: i + 1, n: jobs.length });
    await sleep(delay);
  }
  out({ event: 'stage', stage: 'load-whisper' });
  let finished = 0;
  let ok = 0;
  let failed = 0;
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    out({ event: 'stage', stage: job.text ? 'align' : 'transcribe', id: job.id, i: i + 1, n: jobs.length });
    await sleep(delay);
    if (failIds.has(job.id)) {
      out({ event: 'error', id: job.id, message: 'No vocals found' });
      failed++;
    } else {
      const rec = timedRecord(job, delay * 2);
      const tmp = job.out + '.stub.tmp';
      fs.mkdirSync(path.dirname(job.out), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(rec));
      fs.renameSync(tmp, job.out);
      out({ event: 'done', id: job.id, timing: 'words', lines: rec.lines.length, ms: delay * 2 });
      ok++;
    }
    finished++;
    if (finished >= crashAfter) {
      process.stderr.write('Traceback (most recent call last):\n  File "worker.py", line 99, in run\ntorch.OutOfMemoryError: CUDA out of memory\n');
      process.exit(3);
    }
  }
  out({ event: 'end', ok, failed });
}

async function main() {
  if (cmd === 'check') {
    log({ cmd: 'check' });
    if (process.env.STUB_CHECK_FAIL) {
      out({ ok: false, error: 'torch is not installed' });
      return;
    }
    process.stdout.write('noise before the answer\n');
    out({ ok: true, python: '3.12.7', torch: '2.11.0', cuda: true, gpu: 'Stub GPU', vramGb: 8, versions: {}, models: { separator: true, whisper: true } });
    return;
  }
  if (cmd === 'run') return run();
  // Run with no command (as a test file, say): nothing to do.
}

main().catch((err) => {
  process.stderr.write(String(err && err.stack || err) + '\n');
  process.exit(2);
});
