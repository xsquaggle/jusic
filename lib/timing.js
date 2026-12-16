'use strict';
/**
 * Listens to the songs: the lyrics engine (tools/lyrics, Python, on the graphics card) pulls the
 * voice out of a track and finds when each word is sung. Words found online are kept only if they
 * are what is really sung; with none, or the wrong ones, the engine writes down what it hears.
 * The result is data/lyrics/<id>.json, and the music files are only ever read.
 *
 * It runs only when asked, a few songs at a time, at low priority. Every 15 seconds it looks at
 * how busy other programs keep the graphics card: a game stops it at once, and it goes on two
 * quiet minutes later.
 */
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = process.env.JUSIC_LYRICS_HOME || path.join(process.env.LOCALAPPDATA || os.homedir(), 'jusic', 'lyrics');
const PYTHON = path.join(HOME, 'venv', 'Scripts', 'python.exe');
const WORKER = path.join(__dirname, '..', 'tools', 'lyrics', 'worker.py');
const BATCH = 4;                   // songs per start of the engine: loading it costs about 20 seconds
const BUSY = 45;                   // % of the card that other programs may take before it counts as a game
const LOOK = 15000, QUIET = 120000;

const job = { running: false, waiting: false, done: 0, total: 0, title: '' };
let wanted = [], child = null, halt = false, enginePid = 0;
const failed = new Set();          // not tried twice in one run of the server

const installed = () => fs.existsSync(PYTHON) && fs.existsSync(path.join(HOME, 'models'));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** How busy other programs keep the graphics card, in % (a game takes most of it). */
function drawing() {
  return new Promise((done) => execFile('typeperf', ['\\GPU Engine(*engtype_3D)\\Utilization Percentage', '-sc', '2'], { windowsHide: true, timeout: 12000, maxBuffer: 8e6 }, (err, out) => {
    const rows = String(out || '').split(/\r?\n/).filter((l) => l.startsWith('"')).map((l) => l.slice(1, -1).split('","'));
    const names = rows[0] || [], last = rows.length > 1 ? rows[rows.length - 1] : [];
    done(last.reduce((n, v, i) => (i && !String(names[i]).includes('pid_' + enginePid + '_') ? n + (parseFloat(v) || 0) : n), 0));     // the engine's own work shows up here too: not counted
  }));
}

function stopEngine() { if (child) execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {}); }

/** One start of the engine over a few songs. Resolves true if it ran to its end. */
function listen(batch, dir, finished) {
  const work = path.join(dir, 'work');
  fs.mkdirSync(work, { recursive: true });
  const file = path.join(work, 'jobs.json');
  fs.writeFileSync(file, JSON.stringify({ jobs: batch.map(({ id, audio, duration, text }) => ({ id, audio, duration, ...(text ? { text, textSource: 'lrclib' } : {}), out: path.join(dir, id + '.json') })) }));
  return new Promise((done) => {
    child = spawn(PYTHON, [WORKER, 'run', '--jobs', file, '--models', path.join(HOME, 'models'), '--work', work],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    let rest = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        const song = batch.find((s) => s.id === e.id);
        if (e.event === 'start') enginePid = e.pid;
        if (e.event === 'stage' && song) job.title = song.title;
        if (e.event === 'done' && song) { job.done++; finished(song.id); }
        if (e.event === 'error' && song) { job.done++; failed.add(song.id); console.error('lyrics engine:', song.title, '-', e.message); }
      }
    });
    child.on('error', () => { child = null; done(false); });
    child.on('exit', (code) => { child = null; done(code === 0); });
  });
}

/**
 * Works through songs until they all have a timed record, pausing for games.
 * @param {{id, title, audio, duration, text}[]} songs  in the order they should be done
 * @param {string} dir  data/lyrics
 * @param {function(string)} finished  called with a song's id once its record is written
 */
async function timeSongs(songs, dir, finished = () => {}) {
  const todo = songs.filter((s) => !failed.has(s.id) && !fs.existsSync(path.join(dir, s.id + '.json')));
  if (job.running) { const seen = new Set(wanted.map((s) => s.id)); const more = todo.filter((s) => !seen.has(s.id)); wanted.push(...more); job.total += more.length; return; }
  if (!installed() || !todo.length) return;
  wanted = todo;
  halt = false;
  Object.assign(job, { running: true, waiting: false, done: 0, total: todo.length, title: '' });
  let stumbles = 0;
  try {
    while (wanted.length && !halt) {
      for (let calm = 0; calm < (job.waiting ? QUIET : 1) && !halt;) {      // a quiet card before starting; after a game, quiet for a while
        const busy = (await drawing()) > BUSY;
        if (busy) { job.waiting = true; calm = 0; } else if (!job.waiting) break; else calm += LOOK;
        for (let k = 0; k < LOOK / 500 && !halt; k++) await sleep(500);
      }
      job.waiting = false;
      if (halt) break;
      const batch = wanted.slice(0, BATCH);
      const watch = setInterval(async () => { if (child && (await drawing()) > BUSY) { job.waiting = true; stopEngine(); } }, LOOK);
      const ended = await listen(batch, dir, finished);
      clearInterval(watch);
      wanted = wanted.filter((s) => !failed.has(s.id) && !fs.existsSync(path.join(dir, s.id + '.json')));
      stumbles = ended || job.waiting ? 0 : stumbles + 1;
      if (stumbles === 3) { console.error('lyrics engine: stopped three times in a row, giving up for now'); break; }
    }
  } finally { Object.assign(job, { running: false, waiting: false, title: '' }); wanted = []; }
}

function stopTiming() { halt = true; stopEngine(); }
const timingStatus = () => ({ installed: installed(), ...job });

module.exports = { timeSongs, stopTiming, timingStatus };
