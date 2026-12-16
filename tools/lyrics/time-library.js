'use strict';
/**
 * Times the whole library without opening the app:  node tools/lyrics/time-library.js [how many]
 * Most-played songs first; the same engine, records and game check as the app (lib/timing.js).
 * Stop it with Ctrl+C; running it again carries on.
 */
const fs = require('fs');
const path = require('path');
const { timeSongs, timingStatus, stopTiming } = require('../../lib/timing');
const { plainWords } = require('../../lib/lrclib');

const ROOT = path.resolve(__dirname, '..', '..'), DIR = path.join(ROOT, 'data', 'lyrics');
const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const index = read('data/index.json'), plays = read('data/state.json').playCounts || {};
const music = process.env.JUSIC_DIR || (fs.existsSync(path.join(ROOT, 'config.json')) && read('config.json').musicDir) || 'Z:/jusic';
const tracks = Array.isArray(index) ? index : (index.tracks || Object.values(index.files || index));
const songs = tracks.filter((t) => !t.duplicateOf).sort((a, b) => (plays[b.id] || 0) - (plays[a.id] || 0)).slice(0, Number(process.argv[2]) || Infinity)
  .map((t) => ({ id: t.id, title: t.title, audio: path.join(music, t.file), duration: t.duration, text: plainWords(path.join(DIR, t.id + '.lrc')) }));

process.on('SIGINT', () => { stopTiming(); setTimeout(() => process.exit(0), 1500); });
let last = '';
const show = setInterval(() => { const s = timingStatus(); const line = s.waiting ? `${s.done} of ${s.total}, waiting for the game to finish` : `${s.done} of ${s.total}`; if (line !== last) console.log(new Date().toTimeString().slice(0, 8), last = line); }, 5000);
timeSongs(songs, DIR).then(() => { clearInterval(show); console.log('finished:', JSON.stringify(timingStatus())); });
