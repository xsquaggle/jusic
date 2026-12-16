/** Small touches: the poured highlight that moves between options, hearts, and one-shot animations. */
import { $, $$ } from './util.js';
import { run, reducedMotion } from './loop.js';

export { reducedMotion };

/** A short buzz on devices that have a motor; a no-op everywhere else. */
export function haptic(pattern = 8) {
  if (reducedMotion()) return;
  try { navigator.vibrate?.(pattern); } catch { /* not allowed here */ }
}

/** Restart a one-shot CSS animation class. */
export function replay(node, cls) {
  if (!node) return;
  node.classList.remove(cls);
  void node.offsetWidth;
  node.classList.add(cls);
}

/** Hearts spray out of a button when something is favourited. */
export function burst(button) {
  if (!button) return;
  replay(button, 'is-burst');
  const box = button.getBoundingClientRect();
  if (reducedMotion() || !box.width) return;
  for (let i = 0; i < 9; i++) {
    const bit = document.createElement('i'), angle = (i / 9) * Math.PI * 2 + Math.random() * 0.5, far = 22 + Math.random() * 22;
    bit.className = 'spark';
    bit.style.cssText = `left: ${box.left + box.width / 2 - 3}px; top: ${box.top + box.height / 2 - 3}px; --dx: ${(Math.cos(angle) * far).toFixed(1)}px; --dy: ${(Math.sin(angle) * far).toFixed(1)}px; --rot: ${Math.round(Math.random() * 90 - 45)}deg`;
    document.body.append(bit);
    bit.addEventListener('animationend', () => bit.remove(), { once: true });
  }
}

/* -------------------------------------------------------------- pouring --- */

const sliding = new Map();         // name -> the box's four edges, each on its own spring

/**
 * Moves a highlight to a new box [left, top, right, bottom] the way liquid goes: the edge in front
 * runs ahead and the one behind follows, so it stretches on the way and closes up as it lands.
 */
export function slide(name, el, to, { jump = false, keepWidth = false } = {}) {
  const s = sliding.get(name) || sliding.set(name, { at: to.slice(), v: [0, 0, 0, 0] }).get(name);
  s.to = to;
  const write = () => {
    const [l, t, r, b] = s.at;
    el.style.transform = `translate3d(${keepWidth ? 0 : l.toFixed(1)}px, ${t.toFixed(1)}px, 0)`;
    if (!keepWidth) el.style.width = (r - l).toFixed(1) + 'px';
    el.style.height = Math.max(4, b - t).toFixed(1) + 'px';
  };
  if (jump || reducedMotion() || Math.abs(s.at[1] - to[1]) > 1600) { s.at = to.slice(); s.v.fill(0); write(); return; }
  let last = performance.now();
  run('slide:' + name, 60, (now) => {
    const dt = Math.min(0.033, (now - last) / 1000);
    last = now;
    let moving = false;
    for (let i = 0; i < 4; i++) {
      const gap = s.to[i] - s.at[i], ahead = (i > 1) === gap > 0;                 // right and bottom lead when it moves their way
      s.v[i] += (gap * (ahead ? 420 : 210) - s.v[i] * (ahead ? 36 : 27)) * dt;
      s.at[i] += s.v[i] * dt;
      if (Math.abs(gap) > 0.3 || Math.abs(s.v[i]) > 3) moving = true; else { s.at[i] = s.to[i]; s.v[i] = 0; }
    }
    write();
    return moving;
  });
}

let gliders = 0;
/** One highlight for a group of options, poured to whichever is active. */
export function glider(container, activeSelector) {
  const pill = document.createElement('span'), name = 'glider-' + ++gliders;
  pill.className = 'glider';
  pill.setAttribute('aria-hidden', 'true');
  container.prepend(pill);
  container.classList.add('has-glider');
  let placed = false;
  const update = () => {
    const active = container.querySelector(activeSelector);
    pill.classList.toggle('is-on', Boolean(active?.offsetParent));
    if (!active?.offsetParent) { placed = false; return; }
    slide(name, pill, [active.offsetLeft, active.offsetTop, active.offsetLeft + active.offsetWidth, active.offsetTop + active.offsetHeight], { jump: !placed });
    placed = true;
  };
  new ResizeObserver(update).observe(container);
  const flipped = (r) => r.target !== pill && /\bis-active\b/.test(r.oldValue || '') !== r.target.classList.contains('is-active');
  new MutationObserver((records) => { if (records.some(flipped)) update(); })
    .observe(container, { subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  document.fonts?.ready.then(update);
  update();
}

/* --------------------------------------------------------------- scroll --- */

/** The column labels get a backing once rows run under them. */
export function refreshScrollFx() {
  const head = $('#scroller .list-head');
  if (head) head.classList.toggle('is-stuck', head.getBoundingClientRect().top - $('#scroller').getBoundingClientRect().top <= 1 && $('#scroller').scrollTop > 0);
}
export function initFx() { $('#scroller').addEventListener('scroll', refreshScrollFx, { passive: true }); }
