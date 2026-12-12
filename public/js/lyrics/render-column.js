/**
 * The default renderer: a column of big lines that slides up one line at a
 * time, the words of the current line lighting up as they're sung.
 *
 * What it costs while a song plays: per word, one or two class toggles on
 * <span>s of the current line; per line, two class toggles and one transform
 * written to the column, which the compositor slides on its own. Layout is
 * read once after building and again only when the window resizes or a font
 * arrives, never on a tick. Nothing here runs while the clock is quiet.
 *
 * Colour fades are stepped here, not left to CSS transitions: a colour
 * transition repaints on every display frame (360 a second on the owner's
 * screen), so a word or line fades in a few steps on one shared timer
 * (--ly-fade-hz a second, default 30), writing a 0 → 1 custom property the
 * stylesheet mixes colours with (--lyk on a line, --lyw and --lyg on a word).
 * Durations come from --ly-line-ms and --ly-word-ms.
 *
 * DOM (all classes styled from public/lyrics.css):
 *   .lyc  [is-timed | is-static] [has-words] [is-before | is-ended] [is-browsing]
 *     .lyc-col                       the moving column (translate3d)
 *       .lyc-gap [is-active] [data-lit="1-3"]  > i i i
 *       .lyc-line [is-active] [was-active] [is-started] [is-stanza] [has-words]
 *         .lyc-w [is-at] [is-current] [was-current]   one per word, spaces between
 *
 * Past and upcoming lines are told apart with the sibling combinator
 * (".is-active ~ .lyc-item" is upcoming) so a new line costs two class
 * toggles, not one per line. Likewise ".is-at ~ .lyc-w" marks the words not
 * sung yet.
 */

import { registerRenderer } from './renderers.js';

const FOLLOW_AFTER_SCROLL = 3000;   // ms after the last wheel/drag before following again
const DRAG_SLOP = 5;                // px a press may move and still count as a click

function parseMs(value, fallback) {
  const text = String(value || '').trim();
  const number = parseFloat(text);
  if (!Number.isFinite(number)) return fallback;
  return text.endsWith('ms') ? number : text.endsWith('s') ? number * 1000 : number;
}

const easeOut = (p) => 1 - (1 - p) * (1 - p);
const linear = (p) => p;

function parseAnchor(value, height) {
  const text = String(value || '').trim();
  const number = parseFloat(text);
  if (!Number.isFinite(number)) return height * 0.35;
  if (text.endsWith('%')) return (height * number) / 100;
  if (text.endsWith('px')) return number;
  return number <= 1 ? height * number : number;    // a bare fraction or pixels
}

function createColumn(host, ctx = {}) {
  const view = document.createElement('div');
  view.className = 'lyc';
  const col = document.createElement('div');
  col.className = 'lyc-col';
  view.append(col);
  host.append(view);

  let model = null;
  let items = [];             // DOM nodes in display order
  let lineNodes = [];         // by line index
  let wordNodes = [];         // by line index: array of spans (or null)
  let tops = [];              // offsetTop of each item, measured
  let heights = [];
  let viewHeight = 0;
  let anchor = 0;
  let measured = false;

  let pos = null;             // last position drawn
  let activeItem = null;      // node
  let atWord = null;          // span with is-at
  let currentWord = null;     // span with is-current
  let litGap = null;          // gap node with data-lit

  let lineMs = 380;           // from --ly-line-ms
  let wordMs = 150;           // from --ly-word-ms
  let fadeStep = 1000 / 30;   // from --ly-fade-hz
  const fades = [];           // { el, prop, start, ms, ease, done }
  let fadeTimer = 0;

  let y = 0;                  // translate currently written
  let browsing = false;
  let browseY = 0;
  let followTimer = 0;
  let drag = null;
  let suppressClick = false;

  /* --------------------------------------------------------------- build --- */

  function build() {
    clearState();
    col.replaceChildren();
    items = [];
    lineNodes = [];
    wordNodes = [];
    measured = false;
    view.classList.remove('is-timed', 'is-static', 'has-words', 'is-before', 'is-ended', 'is-browsing');
    view.scrollTop = 0;
    if (!model) { writeY(0, true); return; }

    const timed = model.timing !== 'none';
    view.classList.add(timed ? 'is-timed' : 'is-static');
    view.classList.toggle('has-words', model.timing === 'words');
    view.dataset.timing = model.timing;

    const frag = document.createDocumentFragment();
    for (const item of model.items) {
      let node;
      if (item.kind === 'gap') {
        node = document.createElement('div');
        node.className = 'lyc-item lyc-gap';
        node.setAttribute('aria-hidden', 'true');
        node.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
      } else {
        const line = model.lines[item.index];
        node = document.createElement('div');
        node.className = 'lyc-item lyc-line';
        if (line.stanza) node.classList.add('is-stanza');
        node.dataset.line = String(line.index);
        if (line.words) {
          node.classList.add('has-words');
          const spans = line.words.map((word, i) => {
            const span = document.createElement('span');
            span.className = 'lyc-w';
            span.textContent = word.w;
            if (i) node.append(' ');
            node.append(span);
            return span;
          });
          wordNodes[line.index] = spans;
        } else {
          node.textContent = line.text;
          wordNodes[line.index] = null;
        }
        lineNodes[line.index] = node;
      }
      items.push(node);
      frag.append(node);
    }
    col.append(frag);
    if (timed) {
      view.classList.add('is-before');
      measure();
    } else {
      writeY(0, true);
    }
  }

  function clearState() {
    finishFades();
    pos = null;
    activeItem = null;
    atWord = null;
    currentWord = null;
    litGap = null;
  }

  /* ------------------------------------------------------------- measure --- */

  /** Read every item's place once. The only layout reads this renderer makes. */
  function measure() {
    if (!model || model.timing === 'none' || !items.length) return;
    viewHeight = view.clientHeight;
    if (!viewHeight) return;                      // not on screen yet; the observer will call back
    const style = getComputedStyle(view);
    anchor = parseAnchor(style.getPropertyValue('--ly-anchor'), viewHeight);
    lineMs = parseMs(style.getPropertyValue('--ly-line-ms'), 380);
    wordMs = parseMs(style.getPropertyValue('--ly-word-ms'), 150);
    fadeStep = 1000 / Math.min(120, Math.max(4, parseFloat(style.getPropertyValue('--ly-fade-hz')) || 30));
    tops = items.map((node) => node.offsetTop);
    heights = items.map((node) => node.offsetHeight);
    measured = true;
    if (browsing) {
      browseY = clampY(browseY);
      writeY(browseY, true);
    } else {
      writeY(followY(), true);
    }
  }

  /** The column offset that puts the item in focus at the anchor line. */
  function followY() {
    if (!measured || !items.length) return y;
    let index = pos ? pos.item : -1;
    if (index < 0) index = 0;
    if (index >= items.length) index = items.length - 1;
    return Math.round(anchor - tops[index]);
  }

  function clampY(value) {
    if (!measured || !items.length) return value;
    const last = items.length - 1;
    const highest = anchor - tops[0] + viewHeight * 0.25;              // first line a bit below the anchor
    const lowest = anchor - (tops[last] + heights[last]) - viewHeight * 0.1;
    return Math.min(highest, Math.max(lowest, value));
  }

  function writeY(next, instant = false) {
    const value = Math.round(next);
    if (instant) {
      col.classList.add('is-instant');
      col.style.transform = `translate3d(0, ${value}px, 0)`;
      // Commit the jump before the transition comes back on.
      void col.offsetWidth;
      col.classList.remove('is-instant');
    } else if (value !== y) {
      col.style.transform = `translate3d(0, ${value}px, 0)`;
    }
    y = value;
  }

  /* --------------------------------------------------------------- fades --- */

  /** Run `prop` on `el` from 0 to 1 over `ms`, in steps; then unset it and call done. */
  function fade(el, prop, ms, ease = linear, done = null) {
    dropFade(el, prop, false);
    if (!el || ms <= 0 || ctx.reducedMotion) { done?.(); return; }
    el.style.setProperty(prop, '0');
    fades.push({ el, prop, start: performance.now(), ms, ease, done });
    if (!fadeTimer) fadeTimer = setTimeout(stepFades, fadeStep);
  }

  /** Stop a fade on el/prop where it is: jump to its end, and call its done if `finish`. */
  function dropFade(el, prop, finish = true) {
    for (let i = fades.length - 1; i >= 0; i--) {
      const job = fades[i];
      if (job.el !== el || (prop && job.prop !== prop)) continue;
      fades.splice(i, 1);
      job.el.style.removeProperty(job.prop);
      if (finish) job.done?.();
    }
  }

  function finishFades() {
    clearTimeout(fadeTimer);
    fadeTimer = 0;
    for (const job of fades.splice(0)) {
      job.el.style.removeProperty(job.prop);
      job.done?.();
    }
  }

  function stepFades() {
    fadeTimer = 0;
    const now = performance.now();
    for (let i = fades.length - 1; i >= 0; i--) {
      const job = fades[i];
      const p = (now - job.start) / job.ms;
      if (p >= 1) {
        fades.splice(i, 1);
        job.el.style.removeProperty(job.prop);
        job.done?.();
      } else {
        job.el.style.setProperty(job.prop, job.ease(p).toFixed(3));
      }
    }
    if (fades.length) fadeTimer = setTimeout(stepFades, fadeStep);
  }

  /* ------------------------------------------------------------- position --- */

  function setPosition(next, meta = {}) {
    if (!model || model.timing === 'none' || !next) return;
    const previous = pos;
    pos = next;

    // Fades only for the song moving on by itself; a seek or new data snaps.
    const smooth = !meta.instant && meta.reason !== 'seek';
    if (!smooth) finishFades();

    // The item in focus: two class toggles, whatever the jump.
    const node = next.item >= 0 && next.item < items.length ? items[next.item] : null;
    if (node !== activeItem) {
      const left = activeItem;
      if (left) {
        left.classList.remove('is-active', 'is-started');
        left.removeAttribute('aria-current');
        dropFade(left, '--lyk');
        // A line we moved on from dims; one we went back before just snaps.
        if (smooth && left.classList.contains('lyc-line') && node && items.indexOf(node) > items.indexOf(left)) {
          left.classList.add('was-active');
          fade(left, '--lyk', lineMs, easeOut, () => left.classList.remove('was-active'));
        }
      }
      if (node) {
        dropFade(node, '--lyk');
        node.classList.add('is-active');
        node.setAttribute('aria-current', 'true');
        if (smooth && node.classList.contains('lyc-line')) fade(node, '--lyk', lineMs, easeOut);
      }
      activeItem = node;
    }
    view.classList.toggle('is-before', next.item < 0);
    view.classList.toggle('is-ended', next.done);

    // Words of the current line.
    const spans = next.line >= 0 && !next.done && next.gap < 0 ? wordNodes[next.line] : null;
    const at = spans && next.word >= 0 ? spans[next.word] : null;
    if (at !== atWord) {
      if (atWord) {
        dropFade(atWord, '--lyw');
        atWord.classList.remove('is-at');
      }
      if (at) {
        at.classList.add('is-at');
        if (smooth) fade(at, '--lyw', wordMs);
      }
      atWord = at;
    }
    const current = at && next.inWord ? at : null;
    if (current !== currentWord) {
      const was = currentWord;
      if (was) {
        dropFade(was, '--lyg');
        was.classList.remove('is-current');
        if (smooth) {
          was.classList.add('was-current');
          fade(was, '--lyg', wordMs, linear, () => was.classList.remove('was-current'));
        }
      }
      if (current) {
        dropFade(current, '--lyg');
        current.classList.add('is-current');
        if (smooth) fade(current, '--lyg', wordMs);
      }
      currentWord = current;
    }
    if (node && spans) node.classList.toggle('is-started', next.word >= 0);

    // The break's dots.
    const gap = next.gap >= 0 ? node : null;
    if (gap !== litGap) {
      litGap?.removeAttribute('data-lit');
      litGap = gap;
    }
    if (gap && gap.dataset.lit !== String(next.dots)) gap.dataset.lit = String(next.dots);

    // Move only when the item in focus changed (or a jump/new data asks to).
    const moved = !previous || previous.item !== next.item;
    if (browsing || !measured) return;
    if (moved || meta.instant) {
      const target = followY();
      // A long seek jumps instead of whooshing through half the song.
      const far = Math.abs(target - y) > viewHeight * 1.2;
      writeY(target, meta.instant || (meta.reason === 'seek' && far) || ctx.reducedMotion);
    }
  }

  /* ------------------------------------------------------ looking around --- */

  let returnTimer = 0;

  function browseTo(value, instant) {
    if (!measured) return;
    if (!browsing) {
      browsing = true;
      browseY = y;
      view.classList.add('is-browsing');
    }
    browseY = clampY(value);
    writeY(browseY, instant);
    clearTimeout(followTimer);
    followTimer = setTimeout(stopBrowsing, FOLLOW_AFTER_SCROLL);
  }

  function stopBrowsing() {
    clearTimeout(followTimer);
    followTimer = 0;
    if (!browsing) return;
    browsing = false;
    view.classList.remove('is-browsing');
    // Glide back a little slower than a normal line change (--ly-return-ms).
    view.classList.add('is-returning');
    clearTimeout(returnTimer);
    returnTimer = setTimeout(() => view.classList.remove('is-returning'), 900);
    writeY(followY());
  }

  function onWheel(event) {
    if (!model || model.timing === 'none') return;   // the static page scrolls natively
    const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? viewHeight : 1;
    browseTo((browsing ? browseY : y) - event.deltaY * unit, false);
  }

  function onPointerDown(event) {
    if (!model || model.timing === 'none' || event.button !== 0) return;
    drag = { id: event.pointerId, startY: event.clientY, fromY: browsing ? browseY : y, moved: false };
    suppressClick = false;
  }

  function onPointerMove(event) {
    if (!drag || event.pointerId !== drag.id) return;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.abs(dy) < DRAG_SLOP) return;
    if (!drag.moved) {
      drag.moved = true;
      view.setPointerCapture?.(event.pointerId);
      view.classList.add('is-dragging');
    }
    browseTo(drag.fromY + dy, true);
  }

  function onPointerUp(event) {
    if (!drag || event.pointerId !== drag.id) return;
    suppressClick = drag.moved;
    view.classList.remove('is-dragging');
    drag = null;
  }

  function onClick(event) {
    if (suppressClick) { suppressClick = false; return; }
    if (!model || model.timing === 'none') return;
    const node = event.target.closest?.('.lyc-line');
    if (!node || !view.contains(node)) return;
    const line = model.lines[Number(node.dataset.line)];
    if (!line || !Number.isFinite(line.t)) return;
    stopBrowsing();
    // A hair past the start, so the line is already in focus when we land.
    ctx.seek?.(Math.max(0, line.t + 0.02));
  }

  view.addEventListener('wheel', onWheel, { passive: true });
  view.addEventListener('pointerdown', onPointerDown);
  view.addEventListener('pointermove', onPointerMove);
  view.addEventListener('pointerup', onPointerUp);
  view.addEventListener('pointercancel', onPointerUp);
  view.addEventListener('click', onClick);

  // Re-measure when the window (or the full-screen state) changes size, and once
  // the fonts have arrived, since both move every line.
  const resize = new ResizeObserver(() => measure());
  resize.observe(view);
  let fontsDone = false;
  document.fonts?.ready?.then(() => { if (!fontsDone && model) measure(); fontsDone = true; });

  return {
    setLyrics(next) {
      const same = next && model && next.key === model.key && next.timing === model.timing;
      model = next || null;
      if (same) {
        // New times for the same words (an offset nudge): keep the DOM.
        if (pos) {
          const keep = pos;
          pos = null;
          setPosition(keep, { instant: true });
        }
        return;
      }
      stopBrowsing();
      build();
    },

    setPosition,

    setStatus(status) {
      view.dataset.status = status?.kind || '';
    },

    setPlaying(playing) {
      view.classList.toggle('is-paused', !playing);
    },

    destroy() {
      clearTimeout(returnTimer);
      finishFades();
      clearTimeout(followTimer);
      resize.disconnect();
      view.removeEventListener('wheel', onWheel);
      view.removeEventListener('pointerdown', onPointerDown);
      view.removeEventListener('pointermove', onPointerMove);
      view.removeEventListener('pointerup', onPointerUp);
      view.removeEventListener('pointercancel', onPointerUp);
      view.removeEventListener('click', onClick);
      view.remove();
      model = null;
      items = [];
    },
  };
}

registerRenderer('column', createColumn);
