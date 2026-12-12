'use strict';
/**
 * Runs the Python lyrics engine (tools/lyrics/worker.py) as a separate
 * process. The server never does the heavy work itself: it writes a jobs file,
 * starts the worker, and reads one JSON object per line from its stdout.
 *
 * Nothing here runs on its own. The worker starts only for a batch the queue
 * hands over, `check` only when asked (or once after an install), and the
 * setup script only when the owner presses Install.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn: nodeSpawn, spawnSync } = require('child_process');
const { StringDecoder } = require('string_decoder');

const { writeJsonAtomic } = require('./store');

const TAIL_BYTES = 6000;

/**
 * Splits a byte stream into lines and hands each JSON object line to `onObject`.
 * Copes with lines split across chunks (and multi-byte characters split
 * across chunks), Windows line endings, and stray non-JSON output.
 */
function createLineReader(onObject, onJunk = () => {}) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const handle = (line) => {
    const trimmed = line.replace(/\r$/, '').trim();
    if (!trimmed) return;
    if (trimmed[0] === '{') {
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) { onObject(obj); return; }
      } catch { /* falls through to junk */ }
    }
    onJunk(trimmed);
  };
  return {
    push(chunk) {
      pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let nl;
      while ((nl = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        handle(line);
      }
      // A worker that never ends its line shouldn't grow this without bound.
      if (pending.length > 4 * 1024 * 1024) { onJunk(pending.slice(0, 200) + '…'); pending = ''; }
    },
    end() {
      pending += decoder.end();
      if (pending) handle(pending);
      pending = '';
    },
  };
}

/** Keeps the last few KB of a stream, for error messages. */
function createTail(limit = TAIL_BYTES) {
  let text = '';
  const decoder = new StringDecoder('utf8');
  return {
    push(chunk) {
      text += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      if (text.length > limit * 2) text = text.slice(-limit);
    },
    get text() { return text.slice(-limit); },
  };
}

/**
 * The line of a stderr tail worth showing: Python's final "SomeError: why"
 * line when there's a traceback, else the last non-empty line.
 */
function summarizeError(tail) {
  const lines = String(tail || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^[A-Za-z_.]*(?:Error|Exception|Interrupt|Exit)\b.*:/.test(lines[i]) || /^[A-Za-z_.]+Error$/.test(lines[i])) {
      return lines[i].slice(0, 300);
    }
  }
  return lines[lines.length - 1].slice(0, 300);
}

/** Stop a process and everything it started (the worker runs ffmpeg; setup runs uv and pip). */
function killTree(child) {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
      setTimeout(() => { if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL'); }, 3000).unref();
    }
  } catch { /* already gone */ }
}

function defaultHome(env = process.env, platform = process.platform) {
  if (env.JUSIC_LYRICS_HOME) return path.resolve(env.JUSIC_LYRICS_HOME);
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'jusic', 'lyrics');
  }
  return path.join(os.homedir(), '.local', 'share', 'jusic', 'lyrics');
}

function defaultPython(home, platform = process.platform) {
  return platform === 'win32'
    ? path.join(home, 'venv', 'Scripts', 'python.exe')
    : path.join(home, 'venv', 'bin', 'python');
}

let jobsFileSeq = 0;

class Engine {
  /**
   * @param {object} options
   * @param {string} options.root          the jusic folder (tools/lyrics lives under it)
   * @param {string} [options.home]        engine home; defaults per the contract
   * @param {string} [options.python]      interpreter override (config `lyricsPython`)
   * @param {string} [options.worker]      worker script; defaults to tools/lyrics/worker.py
   * @param {string[]} [options.setupCommand] [cmd, ...args] replacing the Windows setup (tests)
   * @param {number} [options.stallMs]     kill a worker that prints nothing for this long
   */
  constructor({
    root,
    home,
    python,
    worker,
    platform = process.platform,
    env = process.env,
    setupCommand = null,
    checkTimeoutMs = 120000,
    stallMs = 45 * 60 * 1000,
    spawn = nodeSpawn,
  }) {
    this.root = root;
    this.platform = platform;
    this.env = env;
    this.home = home || defaultHome(env, platform);
    this.python = python || defaultPython(this.home, platform);
    this.worker = worker || path.join(root, 'tools', 'lyrics', 'worker.py');
    this.setupCommand = setupCommand;
    this.checkTimeoutMs = checkTimeoutMs;
    this.stallMs = stallMs;
    this.spawn = spawn;

    this.cached = this.#readCached();
    this.checking = null;
    this.installing = null;
    this.installMessage = null;
    this.children = new Set();
    this.stopped = false;
  }

  get stateFile() { return path.join(this.home, 'engine.json'); }
  get modelsDir() { return path.join(this.home, 'models'); }
  get workDir() { return path.join(this.home, 'work'); }

  #readCached() {
    try {
      const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      // A check made for another interpreter says nothing about this one.
      if (data && data.pythonPath && path.resolve(data.pythonPath) !== path.resolve(this.python)) return null;
      return data && typeof data === 'object' ? data : null;
    } catch {
      return null;
    }
  }

  pythonExists() {
    try { return fs.statSync(this.python).isFile(); } catch { return false; }
  }

  /**
   * The engine part of the overview. `installed` is true when the interpreter
   * is there and its last check (if any) passed.
   */
  info() {
    const c = this.cached;
    const present = this.pythonExists();
    return {
      installed: present && (!c || c.ok !== false),
      checked: Boolean(c),
      python: c ? c.python || null : null,
      torch: c ? c.torch || null : null,
      gpu: c ? c.gpu || null : null,
      cuda: c ? Boolean(c.cuda) : null,
      vramGb: c ? c.vramGb ?? null : null,
      models: c ? c.models || null : null,
      checkedAt: c ? c.checkedAt || null : null,
      error: c && c.ok === false ? c.error || 'The lyrics engine check failed' : (present ? null : 'not installed'),
      installing: Boolean(this.installing),
      installMessage: this.installMessage,
      home: this.home,
      pythonPath: this.python,
    };
  }

  /** Run `worker.py check` and remember the answer in <home>/engine.json. */
  check() {
    if (this.checking) return this.checking;
    this.checking = this.#check().finally(() => { this.checking = null; });
    return this.checking;
  }

  async #check() {
    const checkedAt = Date.now();
    if (!this.pythonExists()) {
      this.cached = null;
      return { ok: false, error: 'not installed', checkedAt };
    }
    const result = await new Promise((resolve) => {
      let last = null;
      const reader = createLineReader((obj) => { last = obj; });
      const stderr = createTail();
      let child;
      try {
        child = this.spawn(this.python, [this.worker, 'check'], {
          cwd: this.root,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: this.#childEnv(),
        });
      } catch (err) {
        resolve({ ok: false, error: 'Could not start Python: ' + err.message });
        return;
      }
      this.children.add(child);
      const timer = setTimeout(() => killTree(child), this.checkTimeoutMs);
      child.stdout.on('data', (c) => reader.push(c));
      child.stderr.on('data', (c) => stderr.push(c));
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, error: 'Could not start Python: ' + err.message });
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        this.children.delete(child);
        reader.end();
        if (last && code === 0) { resolve({ ...last, ok: last.ok !== false }); return; }
        const why = summarizeError(stderr.text) || (signal ? 'stopped (' + signal + ')' : 'exit code ' + code);
        resolve({ ok: false, ...(last || {}), error: (last && last.error) || 'The engine check failed: ' + why });
      });
    });
    const saved = { ...result, checkedAt, pythonPath: this.python };
    // Cut short by the server stopping: that says nothing about the engine.
    if (this.stopped) return saved;
    this.cached = saved;
    try { await writeJsonAtomic(this.stateFile, saved); } catch { /* the in-memory answer still counts */ }
    return saved;
  }

  #childEnv() {
    return {
      ...this.env,
      JUSIC_LYRICS_HOME: this.home,
      // Python buffers a piped stdout; progress has to arrive as it happens.
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
    };
  }

  /**
   * Start one batch.
   * @param {{jobs: object[], options?: object}} payload  the jobs.json contents
   * @param {(event: object) => void} onEvent  each progress object from stdout
   * @returns {{ done: Promise<{code: ?number, signal: ?string, error: ?string, stderr: string, junk: string[], stalled: boolean}>, kill: () => void }}
   */
  run(payload, onEvent) {
    const jobsFile = path.join(os.tmpdir(), `jusic-lyrics-jobs-${process.pid}-${Date.now()}-${++jobsFileSeq}.json`);
    const junk = [];
    const stderr = createTail();
    let child = null;
    let stalled = false;
    let stallTimer = null;

    const done = new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(stallTimer);
        if (child) this.children.delete(child);
        fs.promises.unlink(jobsFile).catch(() => {});
        resolve({ code: null, signal: null, error: null, ...result, stderr: stderr.text, junk: junk.slice(-20), stalled });
      };

      try {
        fs.mkdirSync(this.modelsDir, { recursive: true });
        fs.mkdirSync(this.workDir, { recursive: true });
        fs.writeFileSync(jobsFile, JSON.stringify(payload));
        child = this.spawn(this.python, [
          this.worker, 'run',
          '--jobs', jobsFile,
          '--models', this.modelsDir,
          '--work', this.workDir,
        ], {
          cwd: this.root,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: this.#childEnv(),
        });
      } catch (err) {
        finish({ error: 'Could not start the lyrics engine: ' + err.message });
        return;
      }
      this.children.add(child);

      const armStall = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => { stalled = true; killTree(child); }, this.stallMs);
      };
      armStall();

      const reader = createLineReader(
        (obj) => {
          armStall();
          try { onEvent(obj); } catch (err) { console.error('lyrics: event handler failed:', err); }
        },
        (line) => { armStall(); junk.push(line.slice(0, 300)); if (junk.length > 50) junk.shift(); },
      );
      child.stdout.on('data', (c) => reader.push(c));
      child.stderr.on('data', (c) => stderr.push(c));
      child.on('error', (err) => {
        finish({ error: (err.code === 'ENOENT' ? 'Python was not found at ' + this.python : 'Could not start the lyrics engine: ' + err.message) });
      });
      child.on('close', (code, signal) => {
        reader.end();
        finish({ code, signal });
      });
    });

    return { done, kill: () => killTree(child) };
  }

  /**
   * Windows: run tools/lyrics/setup.ps1 hidden, passing its progress lines on.
   * Resolves once it has finished and the engine has been checked.
   * @param {(progress: {phase: string, message: string}) => void} onProgress
   */
  install(onProgress = () => {}) {
    if (this.installing) return this.installing;
    if (this.platform !== 'win32' && !this.setupCommand) {
      const err = new Error('Installing the lyrics engine only works on Windows. Elsewhere, set up a Python ' +
        'environment for tools/lyrics yourself and point "lyricsPython" in config.json at its python.');
      err.status = 400;
      throw err;
    }
    const [cmd, ...args] = this.setupCommand || [
      'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(this.root, 'tools', 'lyrics', 'setup.ps1'),
    ];
    const report = (p) => {
      this.installMessage = p.message || this.installMessage;
      try { onProgress(p); } catch { /* a listener's problem isn't the install's */ }
    };

    this.installing = new Promise((resolve) => {
      const stderr = createTail();
      let lastMessage = null;
      let child;
      try {
        child = this.spawn(cmd, args, {
          cwd: this.root,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...this.env, JUSIC_LYRICS_HOME: this.home },
        });
      } catch (err) {
        resolve({ ok: false, message: 'Could not start the installer: ' + err.message });
        return;
      }
      this.children.add(child);
      report({ phase: 'installing', message: 'Starting the installer…' });

      const reader = createLineReader(
        (obj) => {
          const message = String(obj.message ?? obj.msg ?? obj.text ?? obj.step ?? obj.stage ?? '').slice(0, 500);
          if (message) lastMessage = message;
          // Pass the script's own fields along, but the phase is ours to say.
          report({ ...obj, phase: 'installing', message: message || lastMessage || 'Installing…' });
        },
        (line) => { lastMessage = line.slice(0, 500); report({ phase: 'installing', message: lastMessage }); },
      );
      child.stdout.on('data', (c) => reader.push(c));
      child.stderr.on('data', (c) => stderr.push(c));
      child.on('error', (err) => resolve({ ok: false, message: 'Could not start the installer: ' + err.message }));
      child.on('close', async (code) => {
        reader.end();
        this.children.delete(child);
        if (code !== 0) {
          resolve({ ok: false, message: 'The install stopped: ' + (summarizeError(stderr.text) || lastMessage || 'exit code ' + code) });
          return;
        }
        const check = await this.check();
        resolve(check.ok
          ? { ok: true, message: 'The lyrics engine is ready' + (check.gpu ? ' (' + check.gpu + ')' : '') }
          : { ok: false, message: 'Installed, but the engine check failed: ' + (check.error || 'unknown error') });
      });
    }).then((result) => {
      report({ phase: result.ok ? 'done' : 'error', message: result.message });
      this.installing = null;
      return result;
    });
    return this.installing;
  }

  /** On the way out: nothing of ours keeps running after the server. */
  stopAll() {
    this.stopped = true;
    for (const child of this.children) killTree(child);
    this.children.clear();
  }
}

module.exports = { Engine, createLineReader, summarizeError, defaultHome, defaultPython, killTree };
