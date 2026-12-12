/**
 * Lyrics records for the view's tests, shaped exactly like the server's
 * (design/LYRICS_PLAN.md). The words are original, written in the
 * shape of an emo-rap song: short stanzas, a hook, an instrumental break.
 */

const STANZAS = [
  // starts at 6.2 s, after a long intro (an intro gap)
  { pause: 6.2, lines: [
    'Late night, I keep the window cracked',
    'Talking to the ceiling like it answers back',
    'Every text I never sent is in my head',
    'I know you were the reason that I never slept',
  ] },
  // the hook
  { pause: 0.9, lines: [
    'And I’m still running through the static',
    'Chasing echoes, yeah, it’s automatic',
    'Heart in a bottle, throw it in the ocean',
    'Tell me how you leave without a motion',
  ] },
  // after an 8 second instrumental break
  { pause: 8, lines: [
    'Okay, look',
    'Somewhere in the fog I found a melody that rhymed with all the things I never had the words to say out loud to you',
    'Pull up to the past, it doesn’t recognise my face',
    'Ghost in the mirror wearing my old chain',
  ] },
  { pause: 1.1, lines: [
    'And I’m still running through the static',
    'Chasing echoes, yeah, it’s automatic',
    'Ooh, ooh',
  ] },
];

const round3 = (n) => Math.round(n * 1000) / 1000;

/** Spread a line's words over time: longer words take longer, small gaps between. */
function timeWords(text, start, perChar = 0.062, pause = 0.06) {
  const words = [];
  let t = start;
  for (const w of text.split(' ')) {
    const len = Math.max(0.16, Math.min(0.7, w.replace(/[^\p{L}]/gu, '').length * perChar + 0.08));
    words.push({ t: round3(t), e: round3(t + len), w });
    t += len + pause;
  }
  return words;
}

export function wordsRecord(trackId = 'track-words') {
  const lines = [];
  let end = 0;
  STANZAS.forEach((stanza, s) => {
    let t = end + stanza.pause;
    stanza.lines.forEach((text, i) => {
      const words = timeWords(text, t, text.length > 60 ? 0.035 : 0.062, text.length > 60 ? 0.03 : 0.06);
      const e = words[words.length - 1].e;
      lines.push({ t: words[0].t, e, text, words, conf: 0.8 + ((i * 7) % 20) / 100, stanza: s > 0 && i === 0 });
      t = e + 0.45;
      end = e;
    });
  });
  return {
    version: 1,
    trackId,
    duration: 90,
    textSource: 'genius',
    timing: 'words',
    offsetMs: 0,
    lines,
    engine: { separator: 'bs_roformer', whisper: 'large-v3', ms: 41000 },
    createdAt: 1765580000000,
  };
}

/** Line timing only, the way LRCLIB gives it (each line ends where the next begins). */
export function linesRecord(trackId = 'track-lines') {
  const words = wordsRecord(trackId);
  const lines = words.lines.map((line, i, all) => ({
    t: line.t,
    e: all[i + 1] ? all[i + 1].t : 90,
    text: line.text,
    words: null,
    conf: null,
    stanza: line.stanza,
  }));
  return { ...words, timing: 'lines', textSource: 'lrclib', lines, engine: null };
}

export function plainRecord(trackId = 'track-plain') {
  const words = wordsRecord(trackId);
  return {
    ...words,
    timing: 'none',
    textSource: 'genius',
    engine: null,
    lines: words.lines.map((line) => ({ t: null, e: null, text: line.text, words: null, conf: null, stanza: line.stanza })),
  };
}

const textRecord = (trackId, source, extra = {}) => ({
  version: 1, trackId, source, url: null, fetchedAt: 1765580000000,
  query: { title: 'x', artist: 'y', duration: 90 }, plain: null, synced: null, instrumental: false, ...extra,
});

/** LyricsState bodies, as GET /api/lyrics/:id returns them. */
export function stateFor(kind, id, { engine = true, phase = 'idle', stage, position, message } = {}) {
  const status = { phase, stage, position, message };
  const base = { id, status, engine: { installed: engine } };
  switch (kind) {
    case 'words': return { ...base, lyrics: wordsRecord(id), text: textRecord(id, 'genius', { plain: 'x' }) };
    case 'lines': return { ...base, lyrics: linesRecord(id), text: textRecord(id, 'lrclib', { plain: 'x' }) };
    case 'plain': return { ...base, lyrics: plainRecord(id), text: textRecord(id, 'genius', { plain: 'x' }) };
    case 'missing': return { ...base, lyrics: null, text: textRecord(id, 'none') };
    case 'unknown': return { ...base, lyrics: null, text: null };
    case 'instrumental': return { ...base, lyrics: null, text: textRecord(id, 'lrclib', { instrumental: true }) };
    default: throw new Error('unknown fixture ' + kind);
  }
}
