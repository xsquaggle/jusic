/**
 * The Lyrics card in the Settings dialog: the engine (install, status), the
 * "prepare every song" batch with its progress, the two switches and the
 * global offset. It listens to the live events only while it is on screen.
 */

import { h, icon, toast, plural } from '../util.js';
import { store, setSetting } from '../store.js';
import { on } from './events.js';
import { lyricsApi, stageName } from './model.js';

const COUNT_LABELS = [
  ['words', 'word-synced'],
  ['lines', 'line-synced'],
  ['text', 'text only'],
  ['none', 'not found'],
  ['missing', 'not looked up yet'],
];

function toggleRow(key, label, sub, defaultOn) {
  const isOn = () => (store.settings[key] ?? defaultOn) !== false;
  const sw = h('button.switch', { role: 'switch', 'aria-label': label }, h('i'));
  const paint = () => {
    sw.classList.toggle('is-on', isOn());
    sw.setAttribute('aria-checked', String(isOn()));
  };
  sw.addEventListener('click', () => { setSetting(key, !isOn()); paint(); });
  paint();
  return h('div.ly-set-row', null, h('div.ly-set-text', null, h('b', null, label), h('span', null, sub)), sw);
}

function offsetRow() {
  const value = h('output.ly-set-offset');
  const paint = () => {
    const ms = Number(store.settings.lyricsOffsetMs) || 0;
    value.textContent = (ms > 0 ? '+' : ms < 0 ? '−' : '') + Math.abs(ms) + ' ms';
    value.classList.toggle('is-set', ms !== 0);
  };
  const step = (delta) => () => {
    const next = Math.max(-5000, Math.min(5000, (Number(store.settings.lyricsOffsetMs) || 0) + delta));
    setSetting('lyricsOffsetMs', next);
    paint();
  };
  paint();
  return h('div.ly-set-row', null,
    h('div.ly-set-text', null,
      h('b', null, 'Lyrics offset'),
      h('span', null, 'For every song. If words light up early, go +; late, go −. Each song can be nudged on its own too.')),
    h('div.ly-set-stepper', null,
      h('button.ly-step', { onclick: step(-50), title: 'Earlier by 50 ms' }, '−'),
      value,
      h('button.ly-step', { onclick: step(50), title: 'Later by 50 ms' }, '+'),
      h('button.link-btn', { onclick: () => { setSetting('lyricsOffsetMs', 0); paint(); }, title: 'Back to 0' }, 'Reset'),
    ),
  );
}

/** The whole card, ready to drop into the settings dialog. */
export function lyricsSection() {
  const section = h('section.setting.setting--lyrics');
  const engineBox = h('div.ly-set-engine');
  const batchBox = h('div.ly-set-batch');
  let overview = null;
  let unavailable = null;
  let installLog = '';
  let installing = false;
  let refreshTimer = 0;

  section.append(
    h('div.setting-head', null,
      h('span.setting-icon', null, icon('lyrics')),
      h('div', null,
        h('b', null, 'Lyrics'),
        h('p', null, 'Full-screen lyrics that follow the song. Press L, or the microphone in the playbar.')),
    ),
    engineBox,
    batchBox,
    h('div.ly-set-rows', null,
      toggleRow('lyricsGenius', 'Also search Genius', 'When LRCLIB has nothing. Genius only has the words, not their timing.', true),
      toggleRow('lyricsAutoTime', 'Time words automatically when I open lyrics', 'Uses the graphics card for about a minute per song. Off: only when you ask.', false),
      offsetRow(),
    ),
  );

  async function refresh() {
    try {
      overview = await lyricsApi.overview();
      unavailable = null;
      installing = Boolean(overview?.engine?.installing) || installing && !overview?.engine?.installed;
    } catch (err) {
      unavailable = err;
    }
    paint();
  }

  const refreshSoon = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 900);
  };

  function paint() {
    paintEngine();
    paintBatch();
  }

  function paintEngine() {
    if (unavailable && !overview) {
      engineBox.replaceChildren(h('div.notice', null, icon('warn'),
        h('div', null, 'The lyrics service isn’t answering', unavailable.status ? ` (${unavailable.status})` : '', '. Restart jusic to load it.')));
      return;
    }
    if (!overview) { engineBox.replaceChildren(h('div.ly-set-muted', null, 'Checking the lyrics engine…')); return; }

    const engine = overview.engine || {};
    if (installing && !engine.installed) {
      engineBox.replaceChildren(h('div.ly-set-status.is-working', null,
        h('span.ly-set-dot'),
        h('div', null, h('b', null, 'Installing the lyrics engine…'), h('span', null, installLog || 'This runs in the background. You can keep listening.'))));
      return;
    }
    if (engine.installed) {
      const gpu = engine.gpu ? `${engine.gpu}${engine.cuda === false ? ' (not used: no CUDA)' : ''}` : (engine.cuda === false ? 'no compatible GPU, runs on the processor' : '');
      engineBox.replaceChildren(h('div.ly-set-status.is-ok', null,
        h('span.ly-set-dot'),
        h('div', null, h('b', null, 'Lyrics engine ready'), h('span', null, gpu || 'Times every word on your PC.'))));
      return;
    }
    const install = h('button.pill.pill--sm.pill--primary', null, icon('down'), h('span', null, 'Install lyrics engine'));
    install.addEventListener('click', async () => {
      install.disabled = true;
      installing = true;
      installLog = '';
      paintEngine();
      try {
        overview = await lyricsApi.installEngine();
      } catch (err) {
        installing = false;
        toast(err.message || 'Couldn’t start the install', 'warn');
      }
      paint();
    });
    engineBox.replaceChildren(h('div.ly-set-status', null,
      h('span.ly-set-dot'),
      h('div', null,
        h('b', null, 'Word timing needs the lyrics engine'),
        h('span', null, installLog || 'A one-time download that uses your graphics card. Lines from LRCLIB work without it.')),
      install));
  }

  function paintBatch() {
    if (!overview) { batchBox.replaceChildren(); return; }
    const counts = overview.counts || {};
    const queue = overview.queue || {};
    const total = COUNT_LABELS.reduce((sum, [key]) => sum + (counts[key] || 0), 0);

    const bits = COUNT_LABELS
      .filter(([key]) => counts[key])
      .map(([key, label]) => h('span.ly-count', { class: 'is-' + key }, h('b', null, counts[key].toLocaleString()), ' ', label));

    const running = Boolean(queue.running) || (queue.pending || 0) > 0;
    let progress = null;
    if (running) {
      const cur = queue.current;
      const n = cur?.n || ((queue.done || 0) + (queue.failed || 0) + (queue.pending || 0) + (cur ? 1 : 0));
      const i = cur?.i || (queue.done || 0) + (queue.failed || 0);
      const pct = n ? Math.min(100, Math.max(2, ((i - (cur ? 0.5 : 0)) / n) * 100)) : 0;
      const stage = cur?.stage ? stageName(cur.stage) : 'Waiting';
      progress = h('div.ly-set-progress', null,
        h('div.ly-bar', null, h('i', { style: { width: pct.toFixed(1) + '%' } })),
        h('div.ly-set-progress-text', null,
          h('span', null, n ? `Song ${Math.max(1, i)} of ${n}` : 'Starting…', cur ? ` · ${stage}` : ''),
          queue.failed ? h('span.ly-set-failed', null, `${plural(queue.failed, 'song')} failed`) : null,
        ),
      );
    }

    const engine = overview.engine || {};
    const start = h('button.pill.pill--sm', { disabled: !engine.installed && !counts.missing }, icon('wave'), h('span', null, 'Prepare lyrics for every song'));
    start.addEventListener('click', async () => {
      start.disabled = true;
      try { overview = await lyricsApi.batch(); toast('Preparing lyrics in the background', 'wave'); } catch (err) { toast(err.message || 'Couldn’t start', 'warn'); }
      paint();
    });
    const stop = h('button.pill.pill--sm', null, icon('x'), h('span', null, 'Stop'));
    stop.addEventListener('click', async () => {
      stop.disabled = true;
      try { overview = await lyricsApi.batchStop(); toast('Stopping after the current song', 'x'); } catch (err) { toast(err.message || 'Couldn’t stop', 'warn'); }
      paint();
    });

    batchBox.replaceChildren(...[
      h('div.ly-set-counts', null, total ? bits : h('span.ly-set-muted', null, 'No lyrics prepared yet.')),
      progress,
      h('div.ly-set-batch-row', null,
        h('span.ly-set-muted', null, engine.installed
          ? 'Finds the words for every song, then times them on the GPU. One song at a time; you can keep listening.'
          : 'Finds the words for every song. Install the engine to time them too.'),
        running ? stop : start,
      ),
    ].filter(Boolean));
  }

  // Live updates, only while the card is on screen.
  const offs = [
    on('lyrics-queue', (queue) => {
      if (!section.isConnected) return cleanup();
      if (overview) { overview.queue = queue; paintBatch(); }
      refreshSoon();
    }),
    on('lyrics-engine', (event) => {
      if (!section.isConnected) return cleanup();
      installLog = event?.message || installLog;
      if (event?.phase === 'installing') installing = true;
      if (event?.phase === 'done' || event?.phase === 'error') {
        installing = false;
        if (event.phase === 'error') toast(event.message || 'The install failed', 'warn');
        else toast('Lyrics engine installed', 'check');
        refresh();
      } else {
        paintEngine();
      }
    }),
    on('lyrics', () => {
      if (!section.isConnected) return cleanup();
      refreshSoon();
    }),
  ];
  function cleanup() {
    clearTimeout(refreshTimer);
    while (offs.length) offs.pop()();
  }

  paint();
  refresh();
  return section;
}
