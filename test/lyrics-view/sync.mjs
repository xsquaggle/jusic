/**
 * Is the highlight where the song is? Plays the word-timed fixture in real
 * headless Chromium with the overlay open and checks, two ways:
 *
 *  1. Every time a word gets `is-current`, how late was that against the
 *     word's start (audio.currentTime at the class change - word.t)?
 *  2. Sampling every ~25 ms: does the `is-current` word's [t, e) contain the
 *     audio time, give or take one tick (TOLERANCE)? Also across seeks (into a
 *     break, before the first line, past the last, backwards) and at 1.25x.
 *
 *   node test/lyrics-view/sync.mjs        exits 1 on a failure
 */

import { launch, openApp, tracks, playTrack, sleep } from './harness.mjs';
import { normalise, positionAt } from '../../public/js/lyrics/timeline.js';
import { wordsRecord } from './fixtures.mjs';

const TOLERANCE = 0.035;        // s: one frame-ish of reading lag either side
const model = normalise(wordsRecord());

const browser = await launch();
const { page, mock, errors } = await openApp(browser, { width: 1280, height: 720 });
const [dark] = await tracks(page);
mock.kinds[dark.id] = 'words';

await playTrack(page, dark.id, { at: 0, play: false });
await page.keyboard.press('l');
await page.waitForSelector('.lyrics.is-open .lyc-w');

// Watch class changes inside the page: record (audio time, line, word) when a
// word becomes current.
await page.evaluate(async () => {
  const { player } = await import('/js/player.js');
  const audio = player.audio;
  window.__onsets = [];
  const indexOf = (span) => {
    const line = span.closest('.lyc-line');
    return { line: Number(line.dataset.line), word: [...line.querySelectorAll('.lyc-w')].indexOf(span) };
  };
  new MutationObserver((records) => {
    const time = audio.currentTime;
    for (const r of records) {
      const el = r.target;
      if (el.classList.contains('lyc-w') && el.classList.contains('is-current') && !(r.oldValue || '').includes('is-current')) {
        window.__onsets.push({ time, rate: audio.playbackRate, ...indexOf(el) });
      }
    }
  }).observe(document.querySelector('.lyc'), { subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });

  window.__sample = (ms, every = 25) => new Promise((resolve) => {
    const out = [];
    const end = performance.now() + ms;
    const tick = () => {
      const time = audio.currentTime;
      const cur = document.querySelector('.lyc-w.is-current');
      const active = document.querySelector('.lyc-item.is-active');
      out.push({
        time,
        paused: audio.paused,
        seeking: audio.seeking,
        word: cur ? indexOf(cur) : null,
        activeLine: active?.classList.contains('lyc-line') ? Number(active.dataset.line) : null,
        activeGap: !!active?.classList.contains('lyc-gap'),
      });
      if (performance.now() < end) setTimeout(tick, every); else resolve(out);
    };
    tick();
  });
});

async function seekAndSample(at, ms, { rate = 1 } = {}) {
  return page.evaluate(async ({ at, ms, rate }) => {
    const { player } = await import('/js/player.js');
    const audio = player.audio;
    audio.playbackRate = rate;
    if (at !== null) {
      audio.currentTime = at;
      await new Promise((r) => audio.addEventListener('seeked', r, { once: true }));
    }
    if (audio.paused) await audio.play();
    await new Promise((r) => setTimeout(r, 120));      // let one transition settle after a seek
    return window.__sample(ms);
  }, { at, ms, rate });
}

const runs = [
  ['from the start', 0, 8000],
  ['into the break', model.gaps[1].t + 1, 3000],
  ['across the break into "Okay, look"', model.gaps[1].e - 1.2, 4000],
  ['backwards to the long line', model.lines.find((l) => l.text.startsWith('Somewhere')).t - 0.4, 5000],
  ['before the first line', 2, 2500],
  ['near the end', model.lines.at(-1).t - 0.5, 4500],
  ['past the last line', model.lines.at(-1).e + 2, 1500],
  ['at 1.25x', model.lines[2].t, 6000, 1.25],
];

let samples = 0;
const misses = [];
for (const [name, at, ms, rate] of runs) {
  const out = await seekAndSample(at, ms, { rate: rate || 1 });
  let bad = 0;
  for (const s of out) {
    if (s.seeking) continue;
    samples++;
    const near = (dt) => positionAt(model, s.time + dt);
    const okAt = (dt) => {
      const p = near(dt);
      const wantWord = p.inWord ? { line: p.line, word: p.word } : null;
      const sameWord = JSON.stringify(wantWord) === JSON.stringify(s.word);
      const wantLine = p.gap >= 0 ? null : (p.item >= 0 && p.item < model.items.length ? p.line : null);
      const sameLine = p.gap >= 0 ? s.activeGap : (wantLine === null ? s.activeLine === null && !s.activeGap : wantLine === s.activeLine);
      return sameWord && sameLine;
    };
    if (!(okAt(0) || okAt(-TOLERANCE) || okAt(TOLERANCE))) {
      bad++;
      if (misses.length < 12) misses.push({ run: name, ...s, want: near(0) });
    }
  }
  console.log(`  ${name.padEnd(38)} ${String(out.length).padStart(4)} samples, ${bad} off`);
}

// The stepped fades must clean up after themselves: once they're done no
// element keeps a was-* class or a progress property.
const leftovers = await page.evaluate(async () => {
  const { player } = await import('/js/player.js');
  player.audio.pause();
  await new Promise((r) => setTimeout(r, 800));
  return document.querySelectorAll('.lyc .was-current, .lyc .was-active, .lyc [style*="--ly"]').length;
});
console.log(`  fade leftovers after pausing: ${leftovers}`);

const onsets = await page.evaluate(() => window.__onsets);
const lateness = [];
for (const o of onsets) {
  const word = model.lines[o.line]?.words?.[o.word];
  if (!word) continue;
  const late = o.time - word.t;
  if (late < -TOLERANCE || late > 0.5) continue;      // a seek landed mid-word; not an onset
  lateness.push(late * 1000);
}
lateness.sort((a, b) => a - b);
const pct = (p) => lateness[Math.min(lateness.length - 1, Math.floor(p * lateness.length))];
const mean = lateness.reduce((a, b) => a + b, 0) / lateness.length;
console.log(`\n  word onsets: ${lateness.length}, late by mean ${mean.toFixed(1)} ms, median ${pct(.5).toFixed(1)}, p95 ${pct(.95).toFixed(1)}, max ${lateness.at(-1).toFixed(1)}, earliest ${lateness[0].toFixed(1)}`);
console.log(`  samples: ${samples}, off by more than ${TOLERANCE * 1000} ms: ${misses.length ? misses.length + '+' : 0}`);
if (misses.length) console.log(misses);
if (errors.length) console.log('page errors:', errors);

await browser.close();
process.exit(misses.length || errors.length || leftovers || pct(.95) > 40 ? 1 : 0);
