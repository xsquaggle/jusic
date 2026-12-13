'use strict';
/**
 * Writes the demo song's lyrics with a time for every word (enhanced LRC), so pictures and
 * measurements of the lyrics view never need a real song. The words are original, written for
 * the references' made-up track "Silver Current".
 *
 *   node tools/demo/make-lyrics.js        -> tools/demo/silver-current.lrc
 *
 * Each word takes an eighth note; ~ after a word holds it for three, _ for two. A blank entry is
 * a rest of that many beats.
 */
const fs = require('fs');
const path = require('path');

const BPM = 84;
const EIGHTH = 60 / BPM / 2;

const SONG = [
  10,                                                     // the intro
  'Streetlights melt_ into the river~ tonight~',
  'Every window holds a different kind of light~',
  'I was running from the quiet_ in my head~',
  'Now I\'m floating on the words you never said~',
  1,
  'Tell me slowly,_ tell me twice~',
  'Paint the morning_ on the ice~',
  'We were strangers in a borrowed car~',
  'Counting satellites like falling stars~',
  3,
  'Carry me,~ silver_ current~',
  'Pull me under,_ bring me home~',
  'Every color_ that we weren\'t~',
  'Shining brighter_ than chrome~',
  9,                                                      // an interlude: the three beads
  'Neon rivers running under my skin~',
  'Tell the morning_ that I won\'t give in~',
  'There\'s a rhythm in the rain_ on the glass~',
  'Every moment is a mirror that we pass~',
  1,
  'Hold it steady,_ hold it true~',
  'All the red_ is turning blue~',
  'I can hear it when the city sleeps~',
  'Something silver_ running underneath~',
  3,
  'Carry me,~ silver_ current~',
  'Pull me under,_ bring me home~',
  'Every color_ that we weren\'t~',
  'Shining brighter_ than chrome~',
  8,
  'Slow_ down,~ let the water rise~',
  'Slow_ down,~ close your eyes~',
  'We are only what the light_ lets through~',
  'I am only glass_ without you~',
  4,
  'Carry me,~ silver_ current~',
  'Pull me under,_ bring me home~',
  'Every color_ that we weren\'t~',
  'Shining brighter_ than chrome~',
  2,
  'Carry_ me~ home~',
];

const stamp = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(2).padStart(5, '0')}`;
let t = 0;
const out = ['[ti:Silver Current]', '[ar:Lawson]', '[al:Afterglow]', ''];
for (const entry of SONG) {
  if (typeof entry === 'number') { t += entry * EIGHTH * 2; continue; }
  const start = t;
  const words = entry.split(' ').map((raw) => {
    const hold = raw.endsWith('~') ? 3 : raw.endsWith('_') ? 2 : 1;
    const at = t;
    t += hold * EIGHTH;
    return `<${stamp(at)}> ${raw.replace(/[~_]$/, '')}`;
  });
  out.push(`[${stamp(start)}] ${words.join(' ')} <${stamp(t - EIGHTH * 0.35)}>`);
  t += EIGHTH * 2;                                        // a breath between lines
}
fs.writeFileSync(path.join(__dirname, 'silver-current.lrc'), out.join('\n') + '\n');
console.log(`wrote silver-current.lrc: ${out.length - 4} lines, ${stamp(t)} long`);
