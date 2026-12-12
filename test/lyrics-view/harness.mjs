/**
 * Shared set-up for the browser tests: headless Chromium on a running jusic,
 * with every /api/lyrics request answered from the fixtures so no lyrics
 * server is needed. Run the app on a throwaway library first, e.g. a copy of
 * server.js + lib/ with public/ symlinked, its own data/, and a music folder
 * of a few 90 s mp3s with covers (four tracks; the tests use the first four):
 *   node server.js /path/to/music --port 4812 --no-open
 * Then:
 *   node --test test/lyrics-view/*.test.mjs     timeline + clock, no browser
 *   node test/lyrics-view/e2e.mjs               behaviour
 *   node test/lyrics-view/sync.mjs              highlight vs audio time
 *   node test/lyrics-view/cpu.mjs [--unlimited] main-thread cost
 *   node test/lyrics-view/shots.mjs [filter]    screenshots to $SHOTS
 *
 * Environment:
 *   JUSIC_URL        the app (default http://localhost:4812)
 *   CHROMIUM         browser binary (default /tmp/chromium)
 *   PLAYWRIGHT_CORE  path to playwright-core (default /home/claude/tools-chromium/node_modules/playwright-core)
 *   SHOTS            folder for screenshots (default /home/claude/fe-run/shots)
 */

import { createRequire } from 'node:module';
import { stateFor } from './fixtures.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || '/home/claude/tools-chromium/node_modules/playwright-core');

export const URL_BASE = process.env.JUSIC_URL || 'http://localhost:4812';
export const SHOTS = process.env.SHOTS || '/home/claude/fe-run/shots';

export async function launch({ args = [] } = {}) {
  return chromium.launch({
    executablePath: process.env.CHROMIUM || '/tmp/chromium',
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', ...args],
  });
}

/**
 * A fake lyrics server. `kinds` maps a track id to a fixture kind
 * ('words' | 'lines' | 'plain' | 'missing' | 'unknown' | 'instrumental').
 * Tests change `mock.kinds`, `mock.engine`, `mock.status` as they go.
 */
export function createMock() {
  const mock = {
    kinds: {},
    engine: true,
    status: {},           // id -> { phase, stage, position }
    offsets: {},          // id -> offsetMs saved by the view
    requests: [],
    overview: {
      engine: { installed: true, python: '3.12.8', gpu: 'NVIDIA GeForce RTX 3070', cuda: true, checkedAt: 1765580000000, installing: false },
      queue: { running: false, current: null, pending: 0, done: 0, failed: 0 },
      counts: { words: 212, lines: 38, text: 12, none: 9, missing: 4 },
    },
    stateOf(id) {
      const kind = mock.kinds[id] || 'missing';
      const state = stateFor(kind, id, { engine: mock.engine, ...(mock.status[id] || {}) });
      if (state.lyrics && mock.offsets[id] !== undefined) state.lyrics.offsetMs = mock.offsets[id];
      return state;
    },
  };
  return mock;
}

export async function routeLyrics(page, mock) {
  await page.route(/\/api\/lyrics(\/.*)?$/, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const parts = url.pathname.split('/').filter(Boolean).slice(2);   // after /api/lyrics
    const method = request.method();
    let body = null;
    try { body = request.postDataJSON(); } catch { /* none */ }
    mock.requests.push({ method, path: url.pathname, body });
    const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

    if (!parts.length) return json(mock.overview);
    if (parts[0] === 'batch') {
      if (parts[1] === 'stop') mock.overview.queue = { running: false, current: null, pending: 0, done: 0, failed: 0 };
      else mock.overview.queue = { running: true, current: { id: 'x', stage: 'separate', i: 1, n: 16 }, pending: 15, done: 0, failed: 0 };
      return json(mock.overview);
    }
    if (parts[0] === 'engine') {
      if (parts[1] === 'install') mock.overview.engine = { ...mock.overview.engine, installing: true };
      return json(parts[1] ? mock.overview : mock.overview.engine);
    }
    const id = decodeURIComponent(parts[0]);
    const action = parts[1];
    if (method === 'GET' && !action) return json(mock.stateOf(id));
    if (method === 'POST' && action === 'find') {
      if (mock.kinds[id] === 'unknown') mock.kinds[id] = 'missing';
      return json(mock.stateOf(id));
    }
    if (method === 'POST' && action === 'time') {
      if (!mock.engine) return json({ message: 'The lyrics engine is not installed' }, 409);
      mock.status[id] = { phase: 'queued', position: 1 };
      return json(mock.stateOf(id));
    }
    if (method === 'PUT' && action === 'offset') {
      mock.offsets[id] = body?.offsetMs ?? 0;
      return json(mock.stateOf(id));
    }
    if (method === 'PUT' && action === 'text') {
      mock.kinds[id] = 'plain';
      return json(mock.stateOf(id));
    }
    if (method === 'DELETE') return json({ ok: true });
    return json({ message: 'not mocked' }, 404);
  });
}

/** Open the app at a size, with the mock in place, and wait for the library. */
export async function openApp(browser, { width = 2048, height = 1152, mock = createMock(), reducedMotion } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, reducedMotion });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await routeLyrics(page, mock);
  await page.goto(URL_BASE + '/');
  await page.waitForSelector('#boot', { state: 'detached', timeout: 15000 });
  return { context, page, mock, errors };
}

/** The library's tracks, as the page sees them. */
export async function tracks(page) {
  return page.evaluate(async () => {
    const { store } = await import('/js/store.js');
    return store.tracks.map((t) => ({ id: t.id, title: t.title, art: t.art }));
  });
}

/** Start a track by id (paused unless `play`), optionally at a time. */
export async function playTrack(page, id, { at = 0, play = true } = {}) {
  await page.evaluate(async ({ id, at, play }) => {
    const p = await import('/js/player.js');
    const { store } = await import('/js/store.js');
    const list = store.tracks;
    p.playList(list, list.findIndex((t) => t.id === id), 'test');
    const audio = p.player.audio;
    await new Promise((resolve) => {
      if (audio.readyState >= 1) resolve();
      else audio.addEventListener('loadedmetadata', resolve, { once: true });
    });
    if (at) {
      audio.currentTime = at;
      await new Promise((resolve) => audio.addEventListener('seeked', resolve, { once: true }));
    }
    if (!play) audio.pause();
  }, { id, at, play });
}

export async function seekTo(page, t, { pause = false } = {}) {
  await page.evaluate(async ({ t, pause }) => {
    const { player } = await import('/js/player.js');
    const audio = player.audio;
    if (pause) audio.pause();
    audio.currentTime = t;
    await new Promise((resolve) => audio.addEventListener('seeked', resolve, { once: true }));
  }, { t, pause });
}

export async function emitLive(page, type, data) {
  await page.evaluate(async ({ type, data }) => {
    const bus = await import('/js/lyrics/events.js');
    bus.emit(type, data);
  }, { type, data });
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
