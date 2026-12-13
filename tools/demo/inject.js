'use strict';
/**
 * The demo library as a script to run in a page before it starts: the references' made-up tracks,
 * their covers (as data URLs) and the demo song's timed lyrics, on window.__demo. Capture and
 * measurement tools inject it, so nothing about the demo ships in the app and no picture or
 * measurement needs a real library.
 */
const fs = require('fs');
const path = require('path');

module.exports = function demoScript() {
  const tracks = JSON.parse(fs.readFileSync(path.join(__dirname, 'library.json'), 'utf8'));
  for (const t of tracks) t.cover = 'data:image/jpeg;base64,' + fs.readFileSync(path.join(__dirname, t.cover)).toString('base64');
  const lyrics = fs.readFileSync(path.join(__dirname, 'silver-current.lrc'), 'utf8');
  return `window.__demo = ${JSON.stringify({ tracks, lyrics })};`;
};
