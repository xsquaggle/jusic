/**
 * Renderer registry: the seam between the lyrics data/timing and the look.
 *
 * The overlay owns the data (model.js) and the timing (clock.js) and knows
 * nothing about how lines are drawn. A renderer owns one host element and
 * draws whatever it is told into it. A redesign registers its own renderer
 * and the overlay picks it by name; nothing else has to change.
 *
 *   registerRenderer('column', (host, ctx) => renderer);
 *   const renderer = getRenderer('column')(host, ctx);
 *
 * Factory arguments
 *   host   an empty element that fills the lyrics stage. The renderer may put
 *          anything inside it and set classes on it; the overlay clears it
 *          after destroy().
 *   ctx    {
 *            seek(seconds)        jump the song (e.g. a line was clicked)
 *            reducedMotion        true when the OS asks for less motion
 *          }
 *
 * The renderer object
 *   setLyrics(model)
 *       A normalised model from timeline.js, or null for "nothing to show".
 *       Called on open, on track change, and whenever the data changes (a new
 *       offset re-times the same lines: same `model.key`, so a renderer can keep
 *       its DOM and only take the new times). Every time is already offset, in
 *       the audio element's clock. model.timing: 'words' | 'lines' | 'none'.
 *
 *   setPosition(pos, { instant, reason, time })
 *       From the clock, only when something changed: a new line, word, word
 *       end, or dot. `pos` is described at the top of timeline.js. `instant`
 *       means "jump, don't animate" (opening, a new song, new data). `reason`:
 *       'start' | 'model' | 'reset' | 'seek' | 'sync' | 'tick'. Called up to
 *       ~10 times a second while words are sung, so keep it to class toggles.
 *
 *   setStatus(status)
 *       What the overlay knows about the lyrics beyond the lines themselves:
 *       { kind, timing, hasLyrics, engineInstalled, stage, position, message }
 *       kind: 'loading' | 'searching' | 'missing' | 'instrumental' | 'queued' |
 *       'timing' | 'error' | 'ready'. The overlay draws the status panel and
 *       its buttons itself; renderers use this for their own touches (dimming
 *       while busy, a different layout for a static page).
 *
 *   setPlaying(playing)        optional: playback started or paused
 *   destroy()
 *       Remove listeners, observers and timers. The overlay calls it on close,
 *       so a closed view costs nothing.
 *
 * Rules every renderer keeps (the owner's CPU budget, design/LYRICS_PLAN.md):
 * no requestAnimationFrame loops, no animations that run forever, no
 * backdrop-filter, no blur on anything that changes; read layout once per
 * resize, not per tick; prefer transform/opacity transitions.
 */

const registry = new Map();

/** @param {string} name  @param {(host: HTMLElement, ctx: object) => object} factory */
export function registerRenderer(name, factory) {
  if (typeof factory !== 'function') throw new TypeError('renderer factory must be a function');
  registry.set(name, factory);
}

/** The factory for `name`, or the default renderer when there is no such one. */
export function getRenderer(name) {
  return registry.get(name) || registry.get(DEFAULT_RENDERER) || null;
}

export const rendererNames = () => [...registry.keys()];

export const DEFAULT_RENDERER = 'column';
