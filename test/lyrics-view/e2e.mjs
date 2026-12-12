/**
 * The lyrics view's behaviour in a real page, against the mocked lyrics API:
 * open/close (and that closing leaves no listeners behind), following track
 * changes, the per-song sync nudges, finding again, pasting, timing (and
 * the no-engine case), live events, clicking a line to seek, the Settings
 * section's batch controls.
 *
 *   node test/lyrics-view/e2e.mjs        exits 1 on a failure
 */

import { launch, openApp, tracks, playTrack, emitLive, sleep } from './harness.mjs';
import { normalise } from '../../public/js/lyrics/timeline.js';
import { linesRecord, wordsRecord } from './fixtures.mjs';

const failures = [];
let passed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ok   ${name}`); } else { failures.push(name); console.log(`  FAIL ${name} ${detail}`); }
}
async function waitFor(page, fn, arg, timeout = 4000) {
  try { await page.waitForFunction(fn, arg, { timeout }); return true; } catch { return false; }
}
const isOpen = (page) => page.evaluate(() => document.body.classList.contains('ly-open'));
const lyricsReq = (mock, method, suffix) => mock.requests.filter((r) => r.method === method && r.path.endsWith(suffix));

const browser = await launch();
const { page, mock, errors } = await openApp(browser, { width: 1600, height: 900 });
const [dark, light, red, quiet] = await tracks(page);
mock.kinds[dark.id] = 'words';
mock.kinds[light.id] = 'words';
mock.kinds[red.id] = 'lines';
mock.kinds[quiet.id] = 'unknown';

// Track listeners that the lyrics code adds to the audio element, the window
// and the document, so we can tell that closing takes them all away again.
await page.evaluate(async () => {
  const { player } = await import('/js/player.js');
  const live = new Map();          // name -> Set of "type" + fn
  const watch = (target, name) => {
    const add = target.addEventListener.bind(target);
    const remove = target.removeEventListener.bind(target);
    const set = new Set();
    live.set(name, set);
    const key = new Map();         // fn -> type keys
    target.addEventListener = (type, fn, options) => {
      if (/\/js\/lyrics\//.test(new Error().stack)) set.add(type + '|' + (key.get(fn) || key.set(fn, Math.random()).get(fn)));
      return add(type, fn, options);
    };
    target.removeEventListener = (type, fn, options) => {
      set.delete(type + '|' + key.get(fn));
      return remove(type, fn, options);
    };
  };
  watch(player.audio, 'audio');
  watch(window, 'window');
  watch(document, 'document');
  window.__lyricsListeners = () => [...live].map(([name, set]) => `${name}:${set.size}`).join(' ');
});
const listenerCounts = () => page.evaluate(() => window.__lyricsListeners());

/* ---------------------------------------------------- open, close, keys --- */

await playTrack(page, dark.id, { at: 20, play: false });
const before = await listenerCounts();
await page.keyboard.press('l');
check('L opens the lyrics', await waitFor(page, () => document.querySelector('.lyrics.is-open .lyc-w')));
check('playbar button shows it is on', await page.evaluate(() => document.querySelector('#btn-lyrics').classList.contains('is-on') || document.querySelector('#btn-lyrics').getAttribute('aria-pressed') === 'true'));
check('title and artist in the corner', (await page.textContent('.ly-title')) === dark.title);
check('opening only reads (one GET)', mock.requests.every((r) => r.method === 'GET'), JSON.stringify(mock.requests.map((r) => r.method + ' ' + r.path)));
const during = await listenerCounts();
check('while open the view listens to the audio', /audio:[1-9]/.test(during), during);

await page.keyboard.press('Escape');
await sleep(600);
check('Esc closes', !(await isOpen(page)));
const after = await listenerCounts();
check('closing removes every listener it added', after === 'audio:0 window:0 document:0', `before ${before}, open ${during}, after ${after}`);
check('closing removes the renderer', await page.evaluate(() => !document.querySelector('.lyc')));

await page.click('#btn-lyrics');
check('playbar button opens it', await waitFor(page, () => document.querySelector('.lyrics.is-open .lyc-w')));
await page.click('#btn-lyrics');
await sleep(500);
check('and closes it', !(await isOpen(page)));
await page.keyboard.press('l');
await waitFor(page, () => document.querySelector('.lyrics.is-open .lyc-w'));

/* ------------------------------------------------------- seek by click --- */

const model = normalise(wordsRecord(dark.id));
const target = model.lines[9];
await page.click(`.lyc-line[data-line="${target.index}"]`);
await sleep(300);
const t = await page.evaluate(async () => (await import('/js/player.js')).player.audio.currentTime);
check('clicking a line seeks to it', Math.abs(t - target.t) < 0.15, `audio ${t} line ${target.t}`);
check('and makes it the active line', await waitFor(page, (i) => document.querySelector('.lyc-line.is-active')?.dataset.line === String(i), target.index));

/* ------------------------------------------------------- sync nudges --- */

await page.click('.ly-btn[aria-haspopup]');
check('the ⋯ menu opens', await page.isVisible('.ly-menu'));
await page.click('.ly-step[title="Later by 50 ms"]');
await page.click('.ly-step[title="Later by 250 ms"]');
await page.click('.ly-step[title="Earlier by 50 ms"]');
check('offset shows +250 ms', /\+250/.test(await page.textContent('.ly-offset-value')), await page.textContent('.ly-offset-value'));
await sleep(700);
const puts = lyricsReq(mock, 'PUT', '/offset');
check('one offset save after the nudges settle', puts.length === 1 && puts[0].body.offsetMs === 250, JSON.stringify(puts));
await page.keyboard.press('Escape');
check('Esc closes the menu first', !(await page.isVisible('.ly-menu')) && await isOpen(page));

/* ----------------------------------------------- track change, lines --- */

await playTrack(page, red.id, { at: 13, play: false });
check('follows a track change', await waitFor(page, (title) => document.querySelector('.ly-title')?.textContent === title, red.title));
check('line-synced song shows lines without word spans', await waitFor(page, () => document.querySelector('.lyc-line') && !document.querySelector('.lyc-w')));
check('line-synced note offers word timing', /Synced by line/.test(await page.textContent('.ly-note')) && /Time the words/.test(await page.textContent('.ly-note')));
const lines = normalise(linesRecord(red.id));
check('active line matches the time', await waitFor(page, (i) => document.querySelector('.lyc-line.is-active')?.dataset.line === String(i), lines.lines.findLastIndex((l) => l.t <= 13)));

await page.click('.ly-note-btn');
await sleep(200);
check('Time the words posts /time', lyricsReq(mock, 'POST', '/time').length === 1);
check('then says it is waiting', await waitFor(page, () => /Up next|Waiting|Timing/.test(document.querySelector('.ly-note')?.textContent || '')));

mock.status[red.id] = { phase: 'timing', stage: 'align' };
await emitLive(page, 'lyrics', { id: red.id, phase: 'timing' });
check('live progress updates the note', await waitFor(page, () => /Timing words/.test(document.querySelector('.ly-note')?.textContent || '')));

mock.status[red.id] = {};
mock.kinds[red.id] = 'words';
await emitLive(page, 'lyrics', { id: red.id, phase: 'idle', timing: 'words' });
check('when timing finishes the words appear', await waitFor(page, () => document.querySelector('.lyc-w')));
check('and the note goes away', await waitFor(page, () => document.querySelector('.ly-note')?.hidden !== false));

/* ------------------------------------------------- not found, paste --- */

const findsBefore = lyricsReq(mock, 'POST', '/find').length;
await playTrack(page, quiet.id, { at: 5, play: false });
check('a song never looked up is looked up once', await waitFor(page, () => /No lyrics found/.test(document.querySelector('.ly-panel')?.textContent || '')));
const autoFinds = lyricsReq(mock, 'POST', '/find').slice(findsBefore);
check('with one POST /find', autoFinds.length === 1 && !autoFinds[0].body?.force, JSON.stringify(autoFinds));
await page.click('.ly-panel button:has-text("Find again")');
await sleep(300);
const forced = lyricsReq(mock, 'POST', '/find').at(-1);
check('no stray "null" in the lyrics view', !/\bnull\b/.test(await page.textContent('#lyrics')));
check('Find again forces a new search', forced?.body?.force === true, JSON.stringify(forced));

await page.click('.ly-panel button:has-text("Paste lyrics")');
check('Paste opens a dialog', await waitFor(page, () => document.querySelector('textarea.ly-paste')));
await page.fill('textarea.ly-paste', 'First line\nSecond line');
await page.keyboard.press('Control+Enter');
await sleep(300);
const textPut = lyricsReq(mock, 'PUT', '/text').at(-1);
check('Ctrl+Enter saves the pasted words', textPut?.body?.plain === 'First line\nSecond line', JSON.stringify(textPut));
check('and shows them as plain text', await waitFor(page, () => document.querySelector('.lyc.is-static .lyc-line')));
check('Esc with the dialog gone closes lyrics again', (await page.keyboard.press('Escape'), await sleep(500), !(await isOpen(page))));

/* ------------------------------------------------------ no engine --- */

mock.engine = false;
mock.kinds[quiet.id] = 'missing';
await page.keyboard.press('l');
await waitFor(page, () => /No lyrics found/.test(document.querySelector('.ly-panel')?.textContent || ''));
check('without the engine there is no Time the words', !(await page.isVisible('.ly-panel button:has-text("Time the words")')));
await page.keyboard.press('Escape');
await sleep(400);
mock.engine = true;

/* -------------------------------------------------------- settings --- */

await page.evaluate(async () => (await import('/js/settings.js')).openSettings({ focus: 'lyrics' }));
check('settings has a Lyrics section', await waitFor(page, () => /Lyrics engine ready/.test(document.querySelector('.setting--lyrics')?.textContent || '')));
check('with counts from GET /api/lyrics', /212\s*word-synced/.test(await page.textContent('.setting--lyrics')));
await page.click('.setting--lyrics button:has-text("Prepare lyrics for every song")');
await sleep(300);
check('Prepare posts /batch for all', lyricsReq(mock, 'POST', '/batch').at(-1)?.body?.scope === 'all');
await emitLive(page, 'lyrics-queue', { running: true, current: { id: 'x', stage: 'align', i: 3, n: 16 }, pending: 13, done: 2, failed: 0 });
check('queue events move the progress', await waitFor(page, () => /3 of 16/.test(document.querySelector('.setting--lyrics')?.textContent || '')));
await page.click('.setting--lyrics button:has-text("Stop")');
await sleep(300);
check('Stop posts /batch/stop', lyricsReq(mock, 'POST', '/batch/stop').length === 1);

const genius = page.locator('.setting--lyrics button.switch[aria-label="Also search Genius"]');
const auto = page.locator('.setting--lyrics button.switch[aria-label="Time words automatically when I open lyrics"]');
check('Genius search defaults on, auto timing off',
  (await genius.getAttribute('aria-checked')) === 'true' && (await auto.getAttribute('aria-checked')) === 'false',
  `${await genius.getAttribute('aria-checked')} ${await auto.getAttribute('aria-checked')}`);

check('no stray "null" in the settings section', !/\bnull\b/.test(await page.textContent('.setting--lyrics')));
mock.overview.queue = { running: false, current: null, pending: 0, done: 0, failed: 0 };
await emitLive(page, 'lyrics-queue', mock.overview.queue);
await sleep(200);
check('nor when the queue is idle', !/\bnull\b/.test(await page.textContent('.setting--lyrics')));

check('no page errors', errors.length === 0, errors.join('\n'));
await browser.close();
console.log(`\n  ${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
