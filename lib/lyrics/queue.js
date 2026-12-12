'use strict';
/**
 * The word-timing queue. One worker process at a time, up to eight songs per
 * process (the models load once per batch, which is most of the fixed cost).
 *
 * - An opened song jumps to the front; it goes into the next batch, since a
 *   running batch can't take new songs.
 * - Stop empties the queue; the batch already running finishes.
 * - A worker that crashes fails the songs it hadn't finished, with a message.
 *   Nothing is retried automatically, and a worker that crashes before
 *   finishing a single song stops the whole queue (a broken install would
 *   otherwise churn through the library failing eight songs at a time).
 * - With nothing queued there is no timer and no process: the queue is just data.
 */

const { summarizeError } = require('./engine');

const BATCH_SIZE = 8;

class TimingQueue {
  /**
   * @param {object} options
   * @param {{run: Function}} options.engine
   * @param {(id: string) => Promise<?object>} options.buildJob  the job for jobs.json, or null to skip
   * @param {(id: string, outcome: {ok: boolean, message?: string, event?: object, job?: object}) => Promise<void>} options.onJobFinished
   * @param {(id: string, status: ?object) => void} options.onTrackStatus  a track's queue status changed
   * @param {() => void} options.onChange  the overview changed
   * @param {() => object} [options.options]  the jobs.json "options" object
   */
  constructor({ engine, buildJob, onJobFinished, onTrackStatus = () => {}, onChange = () => {}, options = () => ({}), batchSize = BATCH_SIZE }) {
    this.engine = engine;
    this.buildJob = buildJob;
    this.onJobFinished = onJobFinished;
    this.onTrackStatus = onTrackStatus;
    this.onChange = onChange;
    this.options = options;
    this.batchSize = batchSize;

    this.pending = [];
    this.pendingSet = new Set();
    this.running = null;         // { jobs: Map<id, {state, stage, job}>, current, kill }
    this.done = 0;
    this.failed = 0;
    this.error = null;
    this.crashes = 0;
    this.idleWaiters = [];
    this.startScheduled = false;
  }

  /**
   * @param {string[]} ids
   * @param {{front?: boolean}} [opts] front: ahead of everything already waiting
   * @returns {number} how many were newly queued or moved
   */
  enqueue(ids, { front = false } = {}) {
    const fresh = ids.filter((id) => !(this.running && this.running.jobs.has(id)));
    if (!fresh.length) return 0;
    this.error = null;
    let changed = 0;
    if (front) {
      const moving = fresh.filter((id, i) => fresh.indexOf(id) === i);
      const set = new Set(moving);
      this.pending = moving.concat(this.pending.filter((id) => !set.has(id)));
      for (const id of moving) this.pendingSet.add(id);
      changed = moving.length;
    } else {
      for (const id of fresh) {
        if (this.pendingSet.has(id)) continue;
        this.pending.push(id);
        this.pendingSet.add(id);
        changed++;
      }
    }
    for (const id of fresh) this.onTrackStatus(id, this.statusOf(id));
    this.onChange();
    this.#kick();
    return changed;
  }

  /** Empty the queue. The batch already running carries on to its end. */
  stop() {
    const cleared = this.pending;
    this.pending = [];
    this.pendingSet.clear();
    for (const id of cleared) this.onTrackStatus(id, null);
    this.onChange();
    if (!this.running && !this.startScheduled) this.#settleIdle();
    return cleared;
  }

  has(id) {
    return this.pendingSet.has(id) || Boolean(this.running && this.running.jobs.has(id) &&
      ['starting', 'waiting', 'working'].includes(this.running.jobs.get(id).state));
  }

  /** @returns {?{phase: 'queued'|'timing', position?: number, stage?: string}} */
  statusOf(id) {
    if (this.running && this.running.jobs.has(id)) {
      const job = this.running.jobs.get(id);
      if (['starting', 'waiting', 'working'].includes(job.state)) {
        return { phase: 'timing', stage: job.stage || 'waiting', position: 0 };
      }
    }
    if (this.pendingSet.has(id)) return { phase: 'queued', position: this.pending.indexOf(id) + 1 };
    return null;
  }

  overview() {
    const r = this.running;
    return {
      running: Boolean(r),
      current: r && r.current ? { ...r.current } : null,
      pending: this.pending.length,
      inBatch: r ? [...r.jobs.values()].filter((j) => ['starting', 'waiting', 'working'].includes(j.state)).length : 0,
      done: this.done,
      failed: this.failed,
      error: this.error,
    };
  }

  /** Resolves when nothing is running or waiting (tests, and a clean shutdown). */
  idle() {
    if (!this.running && !this.pending.length && !this.startScheduled) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /**
   * Start a batch on the next turn of the event loop rather than at once, so
   * songs queued one after another in the same moment (a batch being filled
   * as lookups finish, say) share one worker and one model load.
   */
  #kick() {
    if (this.running || this.startScheduled || !this.pending.length) return;
    this.startScheduled = true;
    setImmediate(() => {
      this.startScheduled = false;
      this.#start();
    });
  }

  #start() {
    if (this.running) return;
    if (!this.pending.length) { this.#settleIdle(); return; }
    this.running = { jobs: new Map(), current: null, kill: null };
    this.#runBatch().catch((err) => {
      console.error('lyrics: batch failed:', err);
    }).finally(() => {
      this.running = null;
      this.onChange();
      if (this.pending.length) this.#kick();
      else this.#settleIdle();
    });
  }

  #settleIdle() {
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  async #runBatch() {
    const run = this.running;
    const ids = this.pending.splice(0, this.batchSize);
    for (const id of ids) {
      this.pendingSet.delete(id);
      run.jobs.set(id, { state: 'starting', stage: 'starting', job: null });
    }
    for (const id of ids) this.onTrackStatus(id, this.statusOf(id));
    this.onChange();

    const finishing = [];
    const finish = (id, outcome) => {
      const entry = run.jobs.get(id);
      if (!entry || entry.state === 'done' || entry.state === 'failed') return;
      entry.state = outcome.ok ? 'done' : 'failed';
      if (outcome.ok) this.done++; else this.failed++;
      finishing.push(Promise.resolve()
        .then(() => this.onJobFinished(id, { ...outcome, job: entry.job }))
        .catch((err) => console.error('lyrics: finishing a job failed:', err)));
    };

    const jobs = [];
    for (const id of ids) {
      try {
        const job = await this.buildJob(id);
        if (job) { run.jobs.get(id).job = job; run.jobs.get(id).state = 'waiting'; run.jobs.get(id).stage = 'waiting'; jobs.push(job); }
        else finish(id, { ok: false, message: 'This song is no longer in the library' });
      } catch (err) {
        finish(id, { ok: false, message: err.message || String(err) });
      }
    }
    if (!jobs.length) { await Promise.all(finishing); return; }

    const onEvent = (evt) => {
      const known = typeof evt.id === 'string' && run.jobs.has(evt.id) ? evt.id : null;
      switch (evt.event) {
        case 'start':
          run.current = { id: null, stage: 'start', i: 0, n: Number(evt.n) || jobs.length };
          break;
        case 'stage': {
          const stage = String(evt.stage || 'working');
          run.current = {
            id: known || (run.current && run.current.id) || null,
            stage,
            i: Number.isFinite(evt.i) ? evt.i : (run.current ? run.current.i : 0),
            n: Number.isFinite(evt.n) ? evt.n : (run.current ? run.current.n : jobs.length),
          };
          if (known) {
            const entry = run.jobs.get(known);
            if (entry.state === 'waiting' || entry.state === 'working') {
              entry.state = 'working';
              entry.stage = stage;
              this.onTrackStatus(known, this.statusOf(known));
            }
          }
          break;
        }
        case 'done':
          if (known) finish(known, { ok: true, event: evt });
          break;
        case 'error':
          if (known) finish(known, { ok: false, message: String(evt.message || 'The engine could not time this song'), event: evt });
          break;
        default:
          return;   // 'end' and anything unknown: nothing to show
      }
      this.onChange();
    };

    const handle = this.engine.run({ jobs, options: this.options() || {} }, onEvent);
    run.kill = handle.kill;
    const result = await handle.done;

    const unfinished = [...run.jobs.entries()].filter(([, j]) => j.state === 'waiting' || j.state === 'working');
    const finishedAny = [...run.jobs.values()].some((j) => j.job && (j.state === 'done' || j.state === 'failed'));
    const crashed = Boolean(result.error) || result.stalled || result.code !== 0;

    if (unfinished.length) {
      let message;
      if (result.stalled) message = 'The lyrics engine stopped responding';
      else if (result.error) message = result.error;
      else if (crashed) {
        const why = summarizeError(result.stderr);
        message = 'The lyrics engine stopped unexpectedly' + (why ? ': ' + why : result.signal ? ' (' + result.signal + ')' : ' (exit code ' + result.code + ')');
      } else {
        message = 'The lyrics engine finished without timing this song';
      }
      for (const [id] of unfinished) finish(id, { ok: false, message });

      if (crashed) {
        this.crashes = finishedAny ? this.crashes + 1 : Infinity;
        // A worker that can't get through a single song (or keeps dying) won't
        // do better on the next batch: stop rather than fail the whole library.
        if (this.crashes >= 2) {
          this.error = message;
          this.stop();
        }
      }
    } else if (!crashed) {
      this.crashes = 0;
    }
    await Promise.all(finishing);
  }

  /** Server shutdown: stop the worker now. */
  kill() {
    this.stop();
    if (this.running && this.running.kill) this.running.kill();
  }
}

module.exports = { TimingQueue, BATCH_SIZE };
