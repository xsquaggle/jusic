'use strict';
/**
 * Pictures of the lyrics view at chosen moments of the demo song, taken from the app window a
 * measurement launch has open (DevTools on 127.0.0.1:9333). The song is run up to each moment
 * for a second and a half first, so the picture shows the view in motion, not a posed still.
 *
 *   node tools/capture/lyrics-frames.js <out-folder> [--at 18.4,21.2,57] [--size 1600x900] [--scale 1] [--blue]
 *                                       [--burst 20.9]   six quick frames from that moment on: a line change in flight
 */
const fs = require('fs');
const path = require('path');
const { connect, sleep } = require('../perf/cdp');

const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf('--' + name); return i < 0 ? fallback : args[i + 1]; };
const ROOT = path.resolve(__dirname, '..', '..');

(async () => {
  const out = path.resolve(args[0]);
  fs.mkdirSync(out, { recursive: true });
  const page = await connect(9333, (t) => t.url.startsWith('http://127.0.0.1:'));
  const [width, height] = arg('size', '1600x900').split('x').map(Number);
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: Number(arg('scale', 1)), mobile: false });
  await page.send('Page.enable');
  const dir = path.join(ROOT, 'tools/demo');
  const tracks = JSON.parse(fs.readFileSync(path.join(dir, 'library.json'), 'utf8'));
  for (const t of tracks) t.cover = 'data:image/jpeg;base64,' + fs.readFileSync(path.join(dir, t.cover)).toString('base64');
  const lyrics = fs.readFileSync(path.join(dir, 'silver-current.lrc'), 'utf8');
  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__errors = []; addEventListener('error', (e) => __errors.push(e.message)); addEventListener('unhandledrejection', (e) => __errors.push(String(e.reason && e.reason.message || e.reason))); window.__demo = ${JSON.stringify({ tracks, lyrics })};` });
  const origin = await page.eval('location.origin');
  await page.send('Page.navigate', { url: origin + '/spike.html' + (args.includes('--blue') ? '?blue' : '') });
  await sleep(900);
  await page.eval('spike.ready.then(() => 1)');
  await page.eval('(spike.lyrics({ fullscreen: false }), 1)');
  await sleep(1200);
  for (const at of arg('at', '18.4,21.25,57').split(',').map(Number)) {
    await page.eval(`(async () => { if (spike.playing) spike.toggle(); spike.seekTo(226 - ${at - 1.5}); spike.toggle(); })()`);
    await sleep(1500);
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, `lyrics-${args.includes('--blue') ? 'blue-' : ''}${String(at).replace('.', '_')}.png`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    console.log('wrote ' + path.relative(ROOT, file));
  }
  if (arg('burst')) {
    const at = Number(arg('burst'));
    await page.eval(`(async () => { if (spike.playing) spike.toggle(); spike.seekTo(226 - ${at - 1.5}); spike.toggle(); })()`);
    await sleep(1500);
    for (let i = 0; i < 6; i++) {
      const { data } = await page.send('Page.captureScreenshot', { format: 'jpeg', quality: 82 });
      fs.writeFileSync(path.join(out, `lyrics-burst-${i}.jpg`), Buffer.from(data, 'base64'));
    }
    console.log('wrote six burst frames');
  }
  const errors = await page.eval('window.__errors.join(" | ")');
  if (errors) console.log('page errors: ' + errors);
  await page.eval('(spike.playing && spike.toggle(), 1)');
  await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  page.close();
})().catch((err) => { console.error(err.message); process.exit(1); });
