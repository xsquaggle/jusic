/**
 * Main-thread cost of the lyrics view, from Chromium's own counters
 * (CDP Performance.getMetrics), over SECONDS of real playback each:
 *   overlay closed / open  x  playing / paused
 * at the owner's size (2048x1152 CSS px). Prints the busy share of one core.
 *
 *   node test/lyrics-view/cpu.mjs [seconds=20] [--unlimited]
 *
 * --unlimited lifts Chromium's frame-rate cap (no vsync), so every running
 * transition renders as many frames as the machine allows: a worst case for
 * the owner's 360 Hz screen, where a 60 Hz run would understate the cost of
 * anything animated on the main thread.
 *
 * Headless Chromium has no GPU, so raster and compositing land on other
 * threads in software; the main-thread numbers (script, style, layout, tasks)
 * are the ones the view controls and compare well across machines.
 */

import { launch, openApp, tracks, playTrack, sleep } from './harness.mjs';

const SECONDS = Number(process.argv.find((a) => /^\d+$/.test(a))) || 20;
const UNLIMITED = process.argv.includes('--unlimited');
const KEYS = ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'LayoutCount', 'RecalcStyleCount'];

const browser = await launch({ args: UNLIMITED ? ['--disable-frame-rate-limit', '--disable-gpu-vsync'] : [] });
const { page, mock, errors, context } = await openApp(browser, { width: 2048, height: 1152 });
const [dark] = await tracks(page);
mock.kinds[dark.id] = 'words';
const cdp = await context.newCDPSession(page);
await cdp.send('Performance.enable', { timeDomain: 'timeTicks' });

async function metrics() {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const out = {};
  for (const m of metrics) if (KEYS.includes(m.name)) out[m.name] = m.value;
  return out;
}

async function setOpen(open) {
  const is = await page.evaluate(() => document.body.classList.contains('ly-open'));
  if (is !== open) await page.keyboard.press('l');
  await sleep(1200);                      // let the open/close fade finish
}

async function setPlaying(playing) {
  await page.evaluate(async (playing) => {
    const { player } = await import('/js/player.js');
    if (playing) await player.audio.play(); else player.audio.pause();
  }, playing);
}

async function measure(label, { open, playing, from }) {
  await page.evaluate(async (from) => {
    const { player } = await import('/js/player.js');
    player.audio.currentTime = from;
  }, from);
  await setOpen(open);
  await setPlaying(playing);
  await sleep(500);
  const a = await metrics();
  const t0 = Date.now();
  await sleep(SECONDS * 1000);
  const b = await metrics();
  const wall = (Date.now() - t0) / 1000;
  const pct = (k) => ((b[k] - a[k]) / wall * 100);
  const row = {
    label,
    task: pct('TaskDuration'),
    script: pct('ScriptDuration'),
    style: pct('RecalcStyleDuration'),
    layout: pct('LayoutDuration'),
    styleRecalcs: (b.RecalcStyleCount - a.RecalcStyleCount) / wall,
    layouts: (b.LayoutCount - a.LayoutCount) / wall,
  };
  console.log(`  ${label.padEnd(22)} task ${row.task.toFixed(2).padStart(5)}%  script ${row.script.toFixed(2).padStart(5)}%  style ${row.style.toFixed(2).padStart(5)}%  layout ${row.layout.toFixed(2).padStart(5)}%   ${row.styleRecalcs.toFixed(1)} style/s, ${row.layouts.toFixed(1)} layouts/s`);
  return row;
}

await playTrack(page, dark.id, { at: 0, play: false });
const fps = await page.evaluate(() => new Promise((resolve) => {
  let n = 0; const t0 = performance.now();
  const f = () => (++n, performance.now() - t0 < 1000 ? requestAnimationFrame(f) : resolve(n));
  requestAnimationFrame(f);
}));
console.log(`  ${SECONDS} s each, % of one core on the main thread, page renders at ~${fps} fps`);
const rows = [
  await measure('closed, playing', { open: false, playing: true, from: 22 }),
  await measure('open, playing', { open: true, playing: true, from: 22 }),    // words, then the 8 s break
  await measure('open, paused', { open: true, playing: false, from: 30 }),
  await measure('closed, paused', { open: false, playing: false, from: 30 }),
];
if (errors.length) console.log('page errors:', errors);
await browser.close();

const extra = rows[1].task - rows[0].task;
console.log(`\n  lyrics view adds ${extra.toFixed(2)}% while playing; ${(rows[2].task - rows[3].task).toFixed(2)}% while paused`);
process.exit(rows[1].task > 7 ? 1 : 0);
