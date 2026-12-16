'use strict';
/**
 * Works through the main window the way a person would and says what did not behave. It needs the
 * test app running (electron . --perf=-1800,60 --unoccluded):
 *   node tools/capture/window-check.js
 * It puts back what it changes (favourite, sort, volume, view), and plays with the sound muted.
 */
const { connect, sleep } = require('../perf/cdp');

const CHECKS = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms)), $ = (s) => document.querySelector(s), $$ = (s) => [...document.querySelectorAll(s)];
  const { store } = await import('/js/store.js'), P = await import('/js/player.js'), L = await import('/js/lyrics.js'), loop = await import('/js/loop.js');
  const out = [], ok = (name, good, note = '') => out.push([good ? 'ok  ' : 'FAIL', name, note].join(' '));
  const key = (k, more = {}) => (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...more }));
  const shown = (el) => Boolean(el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
  $$('.toast').forEach((t) => t.remove());
  const view0 = { sort: store.settings.sort, dupes: store.settings.hideDupes };

  const count = () => Math.round((parseFloat($('#tracklist .vlist')?.style.height) - 8) / 60);
  ok('rows drawn', count() > 300 && $$('#tracklist .row').length < 40, $$('#tracklist .row').length + ' of ' + count());
  $('#scroller').scrollTop = 9000; await wait(300); ok('scrolled rows', Number($$('#tracklist .row').at(-1).dataset.index) > 140, 'down to ' + $$('#tracklist .row').at(-1).dataset.index); $('#scroller').scrollTop = 0; await wait(200);
  ok('glass baked', $$('.sidebar > canvas, .main > canvas, .rail > canvas, .playbar > canvas').length >= 4);
  for (const v of ['favorites', 'recent', 'most', 'eras', 'sessions', 'all']) {
    $('[data-view=' + v + ']').click(); await wait(380);
    ok('view ' + v, $('[data-view=' + v + ']').classList.contains('is-active') && $('#board').children.length > 0, $('#hero-title').textContent);
  }
  $('#nav-sessions .nav-item')?.click(); await wait(300); ok('an era opens', $('#hero-title').textContent !== 'All Tracks', $('#hero-title').textContent);
  $('[data-side=sessions]').click(); await wait(200); ok('sessions list', $$('#nav-sessions .nav-item').length > 9); $('[data-side=eras]').click();
  $('[data-view=all]').click(); await wait(300);
  for (const s of ['title', 'era', 'duration', 'plays', 'added']) { $('[data-sort=' + s + ']').click(); await wait(160); ok('sort ' + s, store.settings.sort === s && $('[data-sort=' + s + ']').classList.contains('is-active')); }
  $('#btn-dupes').click(); await wait(250); const all = count(); $('#btn-dupes').click(); await wait(250); ok('duplicates toggle', all > count(), all + ' / ' + count());
  $('#btn-rail').click(); await wait(250); const hidden = !shown($('#rail')); $('#btn-rail').click(); await wait(250); ok('panel toggle', hidden && shown($('#rail')));
  const search = $('#search'); search.value = 'time'; search.dispatchEvent(new Event('input', { bubbles: true })); await wait(450);
  const found = count(); search.value = ''; search.dispatchEvent(new Event('input', { bubbles: true })); await wait(450); ok('search', found > 0 && found < 60, found + ' found');

  const row = $$('#tracklist .row')[2], id = row.dataset.id; row.click(); await wait(1300);
  ok('click plays', !P.player.audio.paused && P.current().id === id, P.current().title);
  ok('row is marked', $('#tracklist .row.is-current')?.dataset.id === id);
  const bar = $('.now-bar'), r = $('.row.is-current');
  ok('glass bar under it', bar && Math.abs(bar.getBoundingClientRect().top - r.getBoundingClientRect().top) < 3);
  ok('spectrum runs', loop.running('viz'));
  ok('title and cover follow', $('#pb-title').textContent === P.current().title && $('#np-title').textContent === P.current().title);
  $('#btn-next').click(); await wait(900); ok('next', P.current().id !== id); $('#btn-prev').click(); await wait(900); ok('previous', P.current().id === id, P.current().title);
  const seek = $('#pb-seek').getBoundingClientRect(), at = (type, x) => $('#pb-seek').dispatchEvent(new PointerEvent(type, { clientX: x, clientY: seek.top + 10, bubbles: true, pointerId: 1 }));
  $('#pb-seek').setPointerCapture = () => {}; at('pointerdown', seek.left + seek.width / 2); at('pointerup', seek.left + seek.width / 2); await wait(500);
  ok('seek line', Math.abs(P.player.audio.currentTime / P.player.audio.duration - 0.5) < 0.03, P.player.audio.currentTime.toFixed(0) + ' s');
  key(' '); await wait(400); ok('space pauses', P.player.audio.paused); await wait(1800); ok('everything rests when paused', !loop.running('viz') && !loop.running('ink-drift') && !loop.running('now-line'));
  for (const [b, set] of [['#btn-shuffle', () => store.settings.shuffle], ['#btn-repeat', () => store.settings.repeat]]) { const was = set(); $(b).click(); await wait(120); ok(b.slice(5), set() !== was); for (let i = 0; i < 3 && set() !== was; i++) { $(b).click(); await wait(80); } }
  const vol = store.settings.volume; P.setVolume(0.3); await wait(120); ok('volume', parseFloat($('#vol-fill').style.width) === 30, $('#vol-fill').style.width); P.setVolume(vol);
  const fav = store.favorites.has(id); $('#pb-fav').click(); await wait(250); const flipped = store.favorites.has(id) !== fav; $('#pb-fav').click(); await wait(250); ok('favourite', flipped && store.favorites.has(id) === fav);
  $$('.rail-tab')[1].click(); await wait(250); ok('up next', $$('.q-item').length > 0, $$('.q-item').length + ' items'); $$('.rail-tab')[0].click();
  r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 700, clientY: 500 })); await wait(300);
  ok('track menu', shown($('#context-menu')) && $('#context-menu').querySelector('.glass-bake'), $$('#context-menu button').length + ' items'); $('#scroller').dispatchEvent(new Event('scroll')); document.body.click(); await wait(200);
  for (const [k, what] of [[',', 'settings'], ['.', 'equaliser'], ['?', 'shortcuts']]) { key(k); await wait(420); ok(what + ' opens', shown($('#modal-card')) && $('#modal-card').querySelector('.glass-bake') !== null, $('#modal-card h2, #modal-card h3')?.textContent); key('Escape'); await wait(220); ok(what + ' closes', $('#modal').hidden); }
  $('#btn-lyrics').click(); await wait(1500); ok('lyrics open on the ink', L.lyricsOpen() && $('.lyrics').classList.contains('on-ink') && getComputedStyle($('.app')).visibility === 'hidden'); key('Escape'); await wait(800);
  ok('lyrics close, the window is back', !$('.lyrics') && getComputedStyle($('.app')).visibility === 'visible' && !$('.app').inert);
  if (store.settings.sort !== view0.sort) $('[data-sort=' + view0.sort + ']').click();
  return JSON.stringify({ out, errors: window.__errors || [] });
})()`;

(async () => {
  const page = await connect(9333, (t) => t.url.startsWith('http://127.0.0.1:'));
  await page.send('Page.enable');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1030, deviceScaleFactor: 1, mobile: false });
  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: "window.__errors = []; addEventListener('error', (e) => __errors.push(e.message)); addEventListener('unhandledrejection', (e) => __errors.push(String(e.reason && e.reason.message || e.reason)));" });
  await page.send('Page.navigate', { url: (await page.eval('location.origin')) + '/' });
  await sleep(3500);
  const { out, errors } = JSON.parse(await page.eval(CHECKS));
  await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  console.log(out.join('\n'));
  console.log(`${out.filter((l) => l.startsWith('ok')).length} of ${out.length} fine; page errors: ${errors.length ? errors.join(' | ') : 'none'}`);
  process.exit(out.some((l) => l.startsWith('FAIL')) || errors.length ? 1 : 0);
})().catch((err) => { console.error(err.message); process.exit(1); });
