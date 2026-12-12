'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { cleanTitle, normTitle, titleScore, bestTitleScore, splitArtists, artistMatches } = require('../../lib/lyrics/match');
const { cleanLyricsText, plainFromSynced, sameLyrics } = require('../../lib/lyrics/text');
const { parseLrc, parseStamp } = require('../../lib/lyrics/lrc');

test('cleanTitle strips versions, credits, brackets and scrape junk', () => {
  const cases = [
    ['Hemi (prod. Nick Mira) v2', 'Hemi'],
    ['Lucid Dreams (Forget Me)', 'Lucid Dreams'],
    ['Bandit [feat. YoungBoy Never Broke Again]', 'Bandit'],
    ['All Girls Are The Same - Copy', 'All Girls Are The Same'],
    ['Wishing Well (1)', 'Wishing Well'],
    ['Robbery V1.1', 'Robbery'],
    ['Purple Potion v3b', 'Purple Potion'],
    ['Rich And Blind Leaked NEW GRAIL', 'Rich And Blind'],
    ['Righteous - Remastered 2021', 'Righteous'],
    ['Righteous - Official Audio', 'Righteous'],
    ['Lean Wit Me feat. Lil Uzi Vert', 'Lean Wit Me'],
    ['Fighting Demons (Pt. 2)', 'Fighting Demons (Pt. 2)'],
    ['Robbery (Remix)', 'Robbery (Remix)'],
    ['Do It (ATTDI', 'Do It'],
    ['Hide (with Seezyn) {Spider-Verse}', 'Hide'],
  ];
  for (const [input, want] of cases) assert.equal(cleanTitle(input), want, input);
  // Never empty: a title that is nothing but a note stays as it was.
  assert.equal(cleanTitle('(Unreleased)'), '(Unreleased)');
});

test('normTitle folds case, accents, apostrophes, ampersands and part numbers', () => {
  assert.equal(normTitle("Life's A Mess"), 'lifes a mess');
  assert.equal(normTitle('Café Façade'), 'cafe facade');
  assert.equal(normTitle('Goodbye & Good Riddance'), 'goodbye and good riddance');
  assert.equal(normTitle('Fighting Demons Pt. 2'), normTitle('Fighting Demons (Part 2)'));
});

test('titleScore: equal after normalising, close for typos, low for other songs', () => {
  assert.equal(titleScore('Lucid Dreams (Forget Me)', 'Lucid Dreams'), 1);
  assert.equal(titleScore('Bandit', 'Bandit (with YoungBoy Never Broke Again)'), 1);
  assert.ok(titleScore('All Girls Are The Same', 'All Girls R The Same') >= 0.8);
  assert.ok(titleScore('Wishing Well', 'Wishing') < 0.8);
  assert.ok(titleScore('Robbery', 'Robbery (Remix)') < 0.8, 'a remix is a different song');
  assert.ok(titleScore('Fighting Demons Pt. 2', 'Fighting Demons') < 0.8, 'a part number is a different song');
  assert.equal(titleScore('', 'x'), 0);
  assert.equal(bestTitleScore(['Hemi', 'Revive'], 'Revive'), 1);
});

test('artists compare loosely', () => {
  assert.deepEqual(splitArtists('Juice WRLD, Marshmello feat. Polo G'), ['juicewrld', 'marshmello', 'polog']);
  assert.deepEqual(splitArtists('Juice WRLD x Lil Uzi Vert'), ['juicewrld', 'liluzivert']);
  assert.ok(artistMatches(['Juice WRLD'], 'Juice WRLD & Halsey'));
  assert.ok(artistMatches(['Juice WRLD'], 'JuiceWRLD'));
  assert.ok(artistMatches(['juice wrld'], 'Juice Wrld'));
  assert.ok(artistMatches(['Halsey', 'Juice WRLD'], 'Halsey'));
  assert.ok(!artistMatches(['Juice WRLD'], 'Drake'));
  assert.ok(!artistMatches(['Juice WRLD'], ''));
  assert.ok(artistMatches([], 'Anyone'), 'nothing to compare: anything passes');
});

test('cleanLyricsText: headers out, one blank line between stanzas, whitespace tidied', () => {
  const raw = '\r\n[Intro]\r\nYeah yeah  \r\n\r\n\r\n[Verse 1: Juice WRLD]\r\n  Line one​\r\nLine two\r\n[Chorus]\r\n(Ad-lib) chorus line\r\n[?]\r\n\r\n';
  assert.equal(cleanLyricsText(raw), 'Yeah yeah\n\nLine one\nLine two\n\n(Ad-lib) chorus line');
  assert.equal(cleanLyricsText('   \n[Chorus]\n'), null);
  assert.equal(cleanLyricsText(null), null);
});

test('plainFromSynced and sameLyrics', () => {
  const synced = [{ t: 1, text: 'a' }, { t: 2, text: '' }, { t: 3, text: 'b' }, { t: 4, text: '' }];
  assert.equal(plainFromSynced(synced), 'a\n\nb');
  assert.equal(plainFromSynced(null), null);
  assert.ok(sameLyrics('a\n\n\nb ', 'a\n\nb'));
  assert.ok(!sameLyrics('a, b', 'a b'), 'punctuation counts: timing shows the old text');
  assert.ok(sameLyrics(null, ''));
});

test('parseStamp handles the usual LRC time shapes', () => {
  assert.equal(parseStamp('01:02.5'), 62.5);
  assert.equal(parseStamp('01:02.05'), 62.05);
  assert.equal(parseStamp('01:02.050'), 62.05);
  assert.equal(parseStamp('01:02:50'), 62.5);         // mm:ss:xx
  assert.equal(parseStamp('1:01:02.00'), 3662);       // h:mm:ss.xx
  assert.equal(parseStamp('00:07'), 7);
  assert.equal(parseStamp('ar:Juice WRLD'), null);
});

test('parseLrc: multiple stamps, offset, metadata, gaps, enhanced word stamps', () => {
  const lrc = [
    '[ar:Juice WRLD]',
    '[ti:Lucid Dreams]',
    '[length: 03:59]',
    '[offset:+500]',
    '[00:01.00]',                                    // leading gap: dropped
    '[00:10.50]First line',
    '[00:40.00][00:20.00]Chorus line',
    '[00:25.00]',                                    // gap after the chorus
    '[00:25.10]',                                    // a second gap in a row: dropped
    '[00:30.00]<00:30.00>Word <00:30.50>stamps',
    'A line with no stamp is ignored',
    '[00:45.00][Chorus]',                            // a stamped header is a gap
    '[00:50.00]Last',
    '',
  ].join('\r\n');
  const { lines, offsetMs, meta } = parseLrc(lrc);
  assert.equal(offsetMs, 500);
  assert.deepEqual(meta, { ar: 'Juice WRLD', ti: 'Lucid Dreams', length: '03:59' });
  assert.deepEqual(lines, [
    { t: 10, text: 'First line' },
    { t: 19.5, text: 'Chorus line' },
    { t: 24.5, text: '' },
    { t: 29.5, text: 'Word stamps' },
    { t: 39.5, text: 'Chorus line' },
    { t: 44.5, text: '' },
    { t: 49.5, text: 'Last' },
  ]);
  // A negative offset makes lyrics later; times never go below zero.
  assert.deepEqual(parseLrc('[offset:-250]\n[00:00.10]x').lines, [{ t: 0.35, text: 'x' }]);
  assert.deepEqual(parseLrc('[offset:900]\n[00:00.10]x').lines, [{ t: 0, text: 'x' }]);
  assert.deepEqual(parseLrc('').lines, []);
});
