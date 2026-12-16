/**
 * Long lists, drawn only where you are looking: however many items there are, just the rows on
 * screen and a few either side exist. Rows have one height, so nothing is measured.
 */
const lists = new WeakMap();       // scroller -> what it is showing now

function draw(scroller) {
  const l = lists.get(scroller);
  if (!l?.holder.isConnected) return;
  const top = scroller.scrollTop - (l.holder === scroller ? 0 : l.holder.offsetTop) - l.pad;
  const first = Math.max(0, Math.floor(top / l.size) - 4), last = Math.min(l.count - 1, Math.ceil((top + scroller.clientHeight) / l.size) + 4);
  for (const [i, row] of l.rows) if (i < first || i > last) { row.remove(); l.rows.delete(i); }
  for (let i = last; i >= first; i--) {                        // upward, so each row goes in before the one below it and the order stays right for the keyboard
    if (l.rows.has(i)) continue;
    const row = l.make(i);
    row.style.top = l.pad + i * l.size + 'px';
    l.inner.insertBefore(row, l.rows.get(i + 1) || null);
    l.rows.set(i, row);
  }
}

/**
 * Shows `count` rows of `size` CSS pixels in a holder inside (or the same as) a scrolling element.
 * @param {function(number): HTMLElement} make  builds row i; it is placed absolutely
 * @param {number} pad  empty space above the first row
 */
export function windowed(scroller, holder, { size, count, make, pad = 0 }) {
  if (!lists.has(scroller)) {
    scroller.addEventListener('scroll', () => draw(scroller), { passive: true });
    new ResizeObserver(() => draw(scroller)).observe(scroller);
  }
  const inner = document.createElement('div');
  inner.className = 'vlist';
  inner.style.height = pad + count * size + 'px';
  holder.replaceChildren(inner);
  lists.set(scroller, { holder, inner, size, count, make, pad, rows: new Map() });
  draw(scroller);
  return inner;
}
