/**
 * The timing engine. Follows the <audio> element and says what is being sung,
 * calling back only when that changes (a new line, a new word, a word ending,
 * a break's next dot).
 *
 * It never polls. Between changes it sleeps on a single setTimeout aimed at the
 * next boundary in the timeline, worked out from audio.currentTime plus the
 * wall-clock time since it was read (performance.now), scaled by playbackRate.
 * It re-reads the element on play, pause, seeking, seeked, ratechange, emptied,
 * waiting, and on timeupdate only when its estimate has drifted by more than
 * DRIFT seconds. Paused, stalled, seeking, hidden or stopped: no timer at all.
 *
 *   const clock = createClock(audio, { onChange(pos, { instant, reason }) {} });
 *   clock.setModel(model);   // from timeline.normalise()
 *   clock.start();           // when the view opens
 *   clock.stop();            // when it closes: removes every listener and timer
 *
 * `reason` is one of 'start' | 'model' | 'reset' (instant), 'seek', 'sync', 'tick';
 * `time` is the song time the position was worked out for.
 */

import { BEFORE, positionAt, nextBoundary, samePosition } from './timeline.js';

/** How far (seconds) the estimate may wander from audio.currentTime before re-reading it. */
export const DRIFT = 0.06;

const AUDIO_EVENTS = ['play', 'playing', 'pause', 'waiting', 'seeking', 'seeked', 'ratechange', 'emptied', 'timeupdate', 'loadedmetadata'];

/**
 * @param {HTMLMediaElement} audio
 * @param {object} options
 * @param {(pos: object, meta: { instant: boolean, reason: string, time: number }) => void} options.onChange
 * @param {() => number} [options.now]   milliseconds; performance.now by default (tests inject a fake)
 * @param {{ setTimeout: Function, clearTimeout: Function }} [options.timers]
 * @param {Document} [options.doc]       for visibilitychange; omitted in Node
 */
export function createClock(audio, {
  onChange,
  now = () => performance.now(),
  timers = globalThis,
  doc = globalThis.document,
} = {}) {
  let model = null;
  let running = false;
  let seeking = false;
  let stalled = false;
  let timer = 0;
  let target = NaN;
  let position = BEFORE;
  let announced = false;               // has onChange seen the current model yet?
  let anchor = { media: 0, wall: 0, rate: 1 };

  const hidden = () => Boolean(doc && doc.visibilityState === 'hidden');
  const moving = () => running && model && !audio.paused && !seeking && !stalled && !hidden();

  function reanchor() {
    anchor = { media: audio.currentTime || 0, wall: now(), rate: audio.playbackRate > 0 ? audio.playbackRate : 1 };
  }

  /** The song's clock right now, as best we know it without touching the element. */
  function mediaNow() {
    if (!moving()) return audio.currentTime || 0;
    return anchor.media + ((now() - anchor.wall) / 1000) * anchor.rate;
  }

  function clearTimer() {
    if (timer) timers.clearTimeout(timer);
    timer = 0;
    target = NaN;
  }

  function update(time, reason) {
    const next = positionAt(model, time);
    if (announced && samePosition(next, position)) return;
    position = next;
    announced = true;
    onChange?.(position, { instant: reason === 'start' || reason === 'model' || reason === 'reset', reason, time });
  }

  function schedule(time) {
    clearTimer();
    if (!moving()) return;
    const boundary = nextBoundary(model, time);
    if (!Number.isFinite(boundary)) return;           // past the last line: nothing more to do
    target = boundary;
    const delay = ((boundary - time) / anchor.rate) * 1000;
    timer = timers.setTimeout(fire, Math.max(0, delay));
  }

  function fire() {
    timer = 0;
    // A timer can land a hair early (whole-millisecond rounding); it was aimed
    // at `target`, so never report a time before it.
    const time = Math.max(mediaNow(), target);
    update(time, 'tick');
    schedule(time);
  }

  /** Re-read the element, report where we are, and aim the next timer. */
  function resync(reason = 'sync') {
    if (!running) return;
    reanchor();
    const time = audio.currentTime || 0;
    update(time, reason);
    schedule(time);
  }

  function onAudio(event) {
    switch (event.type) {
      case 'play':
      case 'playing':
        stalled = false;
        resync();
        break;
      case 'pause':
        clearTimer();
        update(audio.currentTime || 0, 'sync');
        break;
      case 'waiting':
        // Buffering: currentTime stands still, so the estimate must too.
        stalled = true;
        clearTimer();
        break;
      case 'seeking':
        seeking = true;
        clearTimer();
        update(audio.currentTime || 0, 'seek');     // currentTime is already the target
        break;
      case 'seeked':
        seeking = false;
        resync('seek');
        break;
      case 'ratechange':
        resync();
        break;
      case 'emptied':
        seeking = false;
        stalled = false;
        clearTimer();
        update(0, 'reset');
        break;
      case 'loadedmetadata':
        resync();
        break;
      case 'timeupdate': {
        if (!moving()) return;
        const actual = audio.currentTime;
        if (Math.abs(actual - mediaNow()) > DRIFT) resync();
        break;
      }
      default:
        break;
    }
  }

  function onVisibility() {
    if (hidden()) clearTimer();
    else resync();
  }

  return {
    /** Swap the timeline (new track, new offset). Reports the position at once. */
    setModel(next) {
      model = next || null;
      announced = false;
      clearTimer();
      if (!running) return;
      reanchor();
      const time = audio.currentTime || 0;
      update(time, 'model');
      schedule(time);
    },

    start() {
      if (running) return;
      running = true;
      seeking = Boolean(audio.seeking);
      stalled = false;
      for (const type of AUDIO_EVENTS) audio.addEventListener(type, onAudio);
      doc?.addEventListener?.('visibilitychange', onVisibility);
      announced = false;
      reanchor();
      const time = audio.currentTime || 0;
      update(time, 'start');
      schedule(time);
    },

    stop() {
      if (!running) return;
      running = false;
      clearTimer();
      for (const type of AUDIO_EVENTS) audio.removeEventListener(type, onAudio);
      doc?.removeEventListener?.('visibilitychange', onVisibility);
    },

    resync,

    get position() { return position; },
    get running() { return running; },
    /** The song time (seconds) the pending timer is aimed at, or null when none is set. */
    get pending() { return timer ? target : null; },
    /** The clock's own idea of the song time. */
    time: () => mediaNow(),
  };
}
