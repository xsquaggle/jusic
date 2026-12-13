/**
 * The view against a real server with real lyrics files (no mocks).
 *   JUSIC_URL=http://localhost:4960 TRACK=<id> node test/lyrics-view/real.mjs
 */
import { launch, playTrack, seekTo, sleep, SHOTS, URL_BASE } from './harness.mjs';

const id = process.env.TRACK;
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 2048, height: 1152 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto(URL_BASE + '/');
await page.waitForFunction(() => document.querySelectorAll('[data-id]').length > 0 || true);
await sleep(800);
await playTrack(page, id, { at: 0 });
await page.keyboard.press('l');
await sleep(1000);
const record = await (await fetch(`${URL_BASE}/api/lyrics/${id}`)).json();
const words = record.lyrics.lines.flatMap((l) => (l.words || []).map((w) => ({ ...w, line: l.text })));
let bad = 0;
for (const target of [words[3], words[9], words[15], words[words.length - 2]]) {
  const t = (target.t + target.e) / 2;
  await seekTo(page, t - 0.6);
  await sleep(900);
  const got = await page.evaluate(() => {
    const el = document.querySelector('.lyrics .is-current');
    return { word: el ? el.textContent.trim() : null, time: document.getElementById('audio').currentTime };
  });
  const expected = words.find((w) => got.time >= w.t && got.time < w.e);
  const ok = expected && got.word && got.word.replace(/[^\w']/g, '') === expected.w.replace(/[^\w']/g, '');
  if (!ok) bad++;
  console.log(ok ? 'ok  ' : 'BAD ', got.time.toFixed(2), 'shown', JSON.stringify(got.word), 'expected', JSON.stringify(expected && expected.w));
}
await page.screenshot({ path: `${SHOTS}/real-words.png` });
console.log('page errors:', errors.length, errors.slice(0, 3));
await browser.close();
process.exit(bad || errors.length ? 1 : 0);
