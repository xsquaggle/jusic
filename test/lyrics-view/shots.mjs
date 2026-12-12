/**
 * Screenshots of the lyrics view in every state, at the owner's size
 * (2560x1440 at 125% = 2048x1152 CSS px) and at 1280x720.
 *   node test/lyrics-view/shots.mjs [only-this-substring]
 */

import { launch, openApp, tracks, playTrack, seekTo, emitLive, sleep, SHOTS } from './harness.mjs';
import { normalise } from '../../public/js/lyrics/timeline.js';
import { wordsRecord } from './fixtures.mjs';

const only = process.argv[2] || '';
const model = normalise(wordsRecord());
const midLine = model.lines[4];                         // "And I'm still running through the static"
const midTime = (midLine.words[3].t + midLine.words[3].e) / 2;
const gap = model.gaps[1];
const gapTime = gap.t + (gap.e - gap.t) * 0.5;
const longLine = model.lines.find((l) => l.text.startsWith('Somewhere'));

const SIZES = [[2048, 1152, '1440p'], [1280, 720, '720p']];
const SETTLE = 900;

const browser = await launch();
const failures = [];

async function shot(page, name) {
  await sleep(SETTLE);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
  console.log('  ' + name);
}

async function open(page) {
  if (!(await page.evaluate(() => document.body.classList.contains('ly-open')))) await page.keyboard.press('l');
  await page.waitForSelector('.lyrics.is-open');
}

for (const [width, height, label] of SIZES) {
  const { page, mock, errors, context } = await openApp(browser, { width, height });
  const [dark, light, red, quiet] = await tracks(page);
  mock.kinds[dark.id] = 'words';
  mock.kinds[light.id] = 'words';
  mock.kinds[red.id] = 'lines';
  mock.kinds[quiet.id] = 'plain';

  const want = (name) => !only || name.includes(only);

  if (want('start')) {
    await playTrack(page, dark.id, { at: 1.2, play: false });
    await open(page);
    await shot(page, `${label}-01-start-intro`);
  }
  if (want('midline')) {
    await playTrack(page, dark.id, { at: midTime, play: false });
    await open(page);
    await shot(page, `${label}-02-midline-dark`);
  }
  if (want('long')) {
    await playTrack(page, dark.id, { at: longLine.words[9].t + 0.05, play: false });
    await open(page);
    await shot(page, `${label}-03-long-line`);
  }
  if (want('gap')) {
    await playTrack(page, dark.id, { at: gapTime, play: false });
    await open(page);
    await shot(page, `${label}-04-gap`);
  }
  if (want('light')) {
    await playTrack(page, light.id, { at: midTime, play: false });
    await open(page);
    await shot(page, `${label}-05-midline-light-cover`);
  }
  if (want('lines')) {
    await playTrack(page, red.id, { at: model.lines[2].t + 0.4, play: false });
    await open(page);
    await shot(page, `${label}-06-line-timing`);
  }
  if (want('menu')) {
    await page.click('.ly-tools .ly-btn[aria-haspopup]');
    await page.click('.ly-step >> text=+50');
    await page.click('.ly-step >> text=+50');
    await shot(page, `${label}-07-sync-menu`);
    await page.keyboard.press('Escape');
  }
  if (want('timing')) {
    mock.status[red.id] = { phase: 'timing', stage: 'separate' };
    await emitLive(page, 'lyrics', { id: red.id, phase: 'timing', timing: 'lines' });
    await shot(page, `${label}-08-timing-in-progress`);
    delete mock.status[red.id];
  }
  if (want('plain')) {
    await playTrack(page, quiet.id, { at: 10, play: false });
    await open(page);
    await shot(page, `${label}-09-plain-text`);
  }
  if (want('missing')) {
    mock.kinds[quiet.id] = 'missing';
    await emitLive(page, 'lyrics', { id: quiet.id, phase: 'idle', timing: null });
    await shot(page, `${label}-10-not-found`);
    mock.engine = false;
    await emitLive(page, 'lyrics', { id: quiet.id, phase: 'idle', timing: null });
    await shot(page, `${label}-11-not-found-no-engine`);
    mock.engine = true;
  }
  if (want('searching')) {
    mock.kinds[quiet.id] = 'unknown';
    mock.status[quiet.id] = { phase: 'searching' };
    await emitLive(page, 'lyrics', { id: quiet.id, phase: 'searching', timing: null });
    await shot(page, `${label}-12-searching`);
    delete mock.status[quiet.id];
    mock.kinds[quiet.id] = 'plain';
  }
  if (want('settings')) {
    await page.keyboard.press('Escape');
    await sleep(400);
    mock.overview.queue = { running: true, current: { id: dark.id, stage: 'align', i: 7, n: 16 }, pending: 9, done: 6, failed: 0 };
    await page.evaluate(async () => (await import('/js/settings.js')).openSettings({ focus: 'lyrics' }));
    await shot(page, `${label}-13-settings`);
    await page.evaluate(async () => (await import('/js/ui.js')).closeModal());
    mock.overview.engine = { installed: false, installing: false };
    mock.overview.queue = { running: false, current: null, pending: 0, done: 0, failed: 0 };
    await page.evaluate(async () => (await import('/js/settings.js')).openSettings({ focus: 'lyrics' }));
    await shot(page, `${label}-14-settings-no-engine`);
    await page.evaluate(async () => (await import('/js/ui.js')).closeModal());
  }

  if (errors.length) failures.push(...errors.map((e) => `${label}: ${e}`));
  await context.close();
}

await browser.close();
if (failures.length) {
  console.error('page errors:\n' + failures.join('\n'));
  process.exit(1);
}
