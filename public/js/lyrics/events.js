/**
 * A tiny event bus for the lyrics view. main.js owns the one EventSource the
 * page holds open; `forwardLive` hangs the three lyrics events off it and
 * passes them in here, so nothing else in the app has to know they exist.
 *
 *   lyrics          { id, phase, timing }      a track's lyrics or status changed
 *   lyrics-queue    <overview.queue>            the engine queue moved
 *   lyrics-engine   { phase, message }          installing the engine
 *
 * Tests (and anything else) can call `emit` directly to fake a live event.
 */

const listeners = new Map();   // type -> Set<fn>

/** @returns {() => void} unsubscribe */
export function on(type, fn) {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type).add(fn);
  return () => listeners.get(type)?.delete(fn);
}

export function emit(type, data) {
  const set = listeners.get(type);
  if (!set) return;
  for (const fn of [...set]) {
    try { fn(data); } catch (err) { console.error('lyrics listener failed', type, err); }
  }
}

export const LIVE_EVENTS = ['lyrics', 'lyrics-queue', 'lyrics-engine'];

/** Forward the lyrics events of the app's live stream into the bus. */
export function forwardLive(stream) {
  for (const type of LIVE_EVENTS) {
    stream.addEventListener(type, (event) => {
      let data = null;
      try { data = JSON.parse(event.data); } catch { return; }
      emit(type, data);
    });
  }
}
