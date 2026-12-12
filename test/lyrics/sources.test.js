'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { Genius, extractLyrics, stripHeaderJunk } = require('../../lib/lyrics/genius');
const { Lrclib, pickBest } = require('../../lib/lyrics/lrclib');
const { parseHtml, findAll, textContent, decodeEntities } = require('../../lib/lyrics/html');
const { request, TryLater, Gate } = require('../../lib/lyrics/http');
const { fixture, fakeFetch, networkDown } = require('./_helpers');

const HEMI = {
  title: 'Hemi',
  titles: ['Hemi'],
  artist: 'Juice WRLD',
  artists: ['Juice WRLD'],
  album: null,
  duration: 180,
  instrumental: false,
};

/* ----------------------------------------------------------------- html --- */

test('html: entities, nesting, void and stray tags, scripts skipped', () => {
  assert.equal(decodeEntities('&amp;&lt;&gt;&quot;&#39;&apos;&#x27;&#8217;&eacute;&nbsp;&bogus;&#xD800;'), '&<>"\'\'\'’é &bogus;&#xD800;');
  const root = parseHtml('<div a="1"><p>One<br>Two</span></p><div>x<img src="a>b"></div><script>if (a<b) document.write("<div>")</script></div>tail');
  const divs = findAll(root, (n) => n.tag === 'div');
  assert.equal(divs.length, 2);
  assert.equal(divs[0].attrs.a, '1');
  assert.equal(textContent(divs[0]), 'OneTwox');
  assert.equal(textContent(root), 'OneTwoxtail');
});

/* --------------------------------------------------------------- genius --- */

test('genius: lyrics come out of nested containers with headers, ads and junk removed', () => {
  const { plain, instrumental } = extractLyrics(fixture('genius-page.html'));
  assert.equal(instrumental, false);
  assert.equal(plain, [
    'Yeah, yeah',
    '',
    'Pull up in the Hemi, I\'m swervin’',
    'Ten toes down, I\'m certain',
    'She said "don\'t go" & I left (Woah)',
    '',
    'Nested bold deep words here',
    'Block in a line',
    'Last line…',
    '',
    'Café énd (999)',
  ].join('\n'));
  assert.ok(!plain.includes('NOT THESE'), 'lyrics inside scripts are not read');
  assert.ok(!plain.includes('Contributors'));
  assert.ok(!plain.includes('Advertisement'));
  assert.ok(!plain.includes('You might also like'));
});

test('genius: the old text-style header and Embed tail are removed', () => {
  const { plain } = extractLyrics(fixture('genius-page-old.html'));
  assert.equal(plain, 'Yeah, yeah\n\nLine one\nLine two\n\nLast line');
  assert.equal(stripHeaderJunk('5 ContributorsSong Lyrics“Song” is about stuff… Read More First line'), 'First line');
});

test('genius: instrumental and placeholder pages', () => {
  assert.deepEqual(extractLyrics(fixture('genius-page-instrumental.html')), { plain: null, instrumental: true });
  assert.deepEqual(extractLyrics('<div class="LyricsPlaceholder">Lyrics for this song have yet to be released.</div>'), { plain: null, instrumental: false });
});

test('genius: search picks the matching artist, skipping translations and other songs', async () => {
  const fetch = fakeFetch((url) => {
    if (url.startsWith('https://genius.com/api/search/multi?q=')) return { body: fixture('genius-search.json') };
    if (url === 'https://genius.com/Juice-wrld-hemi-lyrics') return { body: fixture('genius-page.html') };
    return { status: 404 };
  });
  const genius = new Genius({ fetch, gapMs: 0 });
  const r = await genius.find(HEMI);
  assert.equal(r.status, 'found');
  assert.equal(r.result.source, 'genius');
  assert.equal(r.result.url, 'https://genius.com/Juice-wrld-hemi-lyrics');
  assert.ok(r.result.plain.startsWith('Yeah, yeah'));
  assert.equal(fetch.calls[0].url, 'https://genius.com/api/search/multi?q=Hemi%20Juice%20WRLD');
  assert.match(fetch.calls[0].headers['User-Agent'], /Mozilla\/5\.0/, 'Genius gets a browser user agent');
  assert.equal(fetch.calls.length, 2);
});

test('genius: no matching hit is "not found"; an error status is "try later"', async () => {
  const none = new Genius({ fetch: fakeFetch(() => ({ body: { response: { sections: [] } } })), gapMs: 0 });
  assert.deepEqual(await none.find(HEMI), { status: 'notfound' });

  const wrongArtist = new Genius({ fetch: fakeFetch((url) => (url.includes('/api/') ? { body: fixture('genius-search.json') } : { body: fixture('genius-page.html') })), gapMs: 0 });
  assert.deepEqual(await wrongArtist.find({ ...HEMI, artists: ['Drake'] }), { status: 'notfound' });

  const blocked = new Genius({ fetch: fakeFetch(() => ({ status: 403, body: 'challenge' })), gapMs: 0 });
  await assert.rejects(blocked.find(HEMI), (err) => err.tryLater === true);

  const down = new Genius({ fetch: fakeFetch(networkDown), gapMs: 0 });
  await assert.rejects(down.find(HEMI), (err) => err instanceof TryLater);
});

test('genius: a page without lyrics falls through to the next good hit', async () => {
  const search = JSON.parse(fixture('genius-search.json'));
  search.response.sections[1].hits.push({
    type: 'song',
    result: { id: 105, title: 'Hemi', artist_names: 'Juice WRLD', url: 'https://genius.com/Juice-wrld-hemi-og-lyrics', lyrics_state: 'complete' },
  });
  const fetch = fakeFetch((url) => {
    if (url.includes('/api/search')) return { body: search };
    if (url.endsWith('/Juice-wrld-hemi-og-lyrics')) return { body: '<div>Lyrics for this song have yet to be released.</div>' };
    if (url.endsWith('/Juice-wrld-hemi-lyrics')) return { body: fixture('genius-page.html') };
    return { status: 404 };
  });
  const r = await new Genius({ fetch, gapMs: 0 }).find(HEMI);
  // "complete" ranks first, has nothing, so the "unreleased" page is read next.
  assert.equal(r.status, 'found');
  assert.equal(r.result.url, 'https://genius.com/Juice-wrld-hemi-lyrics');
});

test('genius: hits pointing off the site are never fetched', async () => {
  const fetch = fakeFetch((url) => {
    if (url.includes('/api/search')) {
      return { body: { response: { sections: [{ hits: [{ type: 'song', result: { id: 1, title: 'Hemi', artist_names: 'Juice WRLD', url: 'https://evil.example/Juice-wrld-hemi-lyrics' } }] }] } } };
    }
    throw new Error('should not fetch ' + url);
  });
  assert.deepEqual(await new Genius({ fetch, gapMs: 0 }).find(HEMI), { status: 'notfound' });
});

/* --------------------------------------------------------------- lrclib --- */

const entry = (over) => ({
  id: 1,
  trackName: 'Hemi',
  artistName: 'Juice WRLD',
  albumName: 'X',
  duration: 180,
  instrumental: false,
  plainLyrics: 'a\nb',
  syncedLyrics: '[00:01.00]a\n[00:02.00]b',
  ...over,
});

test('lrclib: ranking prefers a close duration, then synced lyrics', () => {
  const best = (entries, q = HEMI) => {
    const m = pickBest(entries, q);
    return m && m.entry.id;
  };
  assert.equal(best([
    entry({ id: 1, artistName: 'Someone Else' }),              // wrong artist
    entry({ id: 2, duration: 186 }),                            // 6 s off: rejected
    entry({ id: 3, duration: 183, plainLyrics: 'x' }),          // 3 s off, synced
    entry({ id: 4, duration: 181, syncedLyrics: null }),        // 1 s off, plain only
    entry({ id: 5, duration: 181.5 }),                          // 1.5 s off, synced: best
    entry({ id: 6, trackName: 'Hemingway' }),                   // other song
  ]), 5);
  assert.equal(best([entry({ id: 3, duration: 183 }), entry({ id: 4, duration: 181, syncedLyrics: '' })]), 4,
    'within 2 s beats synced within 4 s');
  assert.equal(best([entry({ id: 7, duration: 184.5 })]), null, 'beyond 4 s is never accepted');
  assert.equal(best([entry({ id: 8, plainLyrics: null, syncedLyrics: null })]), null, 'no lyrics, not instrumental');
  assert.equal(best([entry({ id: 9, instrumental: true, plainLyrics: null, syncedLyrics: null }), entry({ id: 10, duration: 183 })]), 10,
    'a vocal track prefers a vocal entry');
  assert.equal(best([entry({ id: 9, instrumental: true, plainLyrics: null, syncedLyrics: null }), entry({ id: 10, duration: 183 })], { ...HEMI, instrumental: true }), 9);
  assert.equal(best([entry({ id: 11, duration: 300 })], { ...HEMI, duration: null }), 11, 'unknown duration: title and artist decide');
});

test('lrclib: /api/get hit becomes a result with parsed lines', async () => {
  const fetch = fakeFetch((url) => {
    if (url.includes('/api/get?')) return { body: fixture('lrclib-get-lucid.json') };
    throw new Error('unexpected ' + url);
  });
  const lrclib = new Lrclib({ fetch, gapMs: 0 });
  const r = await lrclib.find({ ...HEMI, title: 'Lucid Dreams', titles: ['Lucid Dreams'], album: 'Goodbye & Good Riddance', duration: 239.4 });
  assert.equal(r.status, 'found');
  const u = new URL(fetch.calls[0].url);
  assert.equal(u.pathname, '/api/get');
  assert.equal(u.searchParams.get('track_name'), 'Lucid Dreams');
  assert.equal(u.searchParams.get('artist_name'), 'Juice WRLD');
  assert.equal(u.searchParams.get('album_name'), 'Goodbye & Good Riddance');
  assert.equal(u.searchParams.get('duration'), '239');
  assert.equal(fetch.calls[0].headers['User-Agent'], 'jusic (local music player)');
  assert.equal(r.result.url, 'https://lrclib.net/api/get/3396226');
  assert.equal(r.result.synced[0].t, 10.2);
  assert.equal(r.result.synced.filter((l) => l.text).length, 6);
  assert.ok(r.result.plain.startsWith('I still hear the static'));
  assert.equal(r.result.match.durationDiff, 0.4);
});

test('lrclib: get misses, search finds; empty search retries by title only', async () => {
  const seen = [];
  const fetch = fakeFetch((url) => {
    const u = new URL(url);
    seen.push(u.pathname + u.search);
    if (u.pathname === '/api/get') return { status: 404, body: { code: 404, name: 'TrackNotFound' } };
    if (u.searchParams.get('q')) return { body: [] };
    if (u.searchParams.get('track_name')) return { body: [entry({ id: 42, artistName: 'Juice Wrld' })] };
    return { body: [] };
  });
  const r = await new Lrclib({ fetch, gapMs: 0 }).find(HEMI);
  assert.equal(r.status, 'found');
  assert.equal(r.result.url, 'https://lrclib.net/api/get/42');
  assert.deepEqual(seen.map((s) => s.split('?')[0]), ['/api/get', '/api/search', '/api/search']);
  assert.ok(seen[1].includes('q=Hemi%20Juice%20WRLD'));
});

test('lrclib: alternate titles are tried last', async () => {
  const fetch = fakeFetch((url) => {
    const u = new URL(url);
    if (u.pathname === '/api/get') return { status: 404 };
    if ((u.searchParams.get('q') || '').startsWith('Revive')) return { body: [entry({ id: 9, trackName: 'Revive' })] };
    return { body: [entry({ id: 1, trackName: 'Not It' })] };
  });
  const r = await new Lrclib({ fetch, gapMs: 0 }).find({ ...HEMI, titles: ['Hemi', 'Revive'] });
  assert.equal(r.status, 'found');
  assert.equal(r.result.match.title, 'Revive');
});

test('lrclib: nothing anywhere is "not found"; a failed request makes it "try later"', async () => {
  const empty = new Lrclib({ fetch: fakeFetch(() => ({ body: [] })), gapMs: 0 });
  assert.deepEqual(await empty.find(HEMI), { status: 'notfound' });

  const down = new Lrclib({ fetch: fakeFetch(networkDown), gapMs: 0 });
  await assert.rejects(down.find(HEMI), (err) => err.tryLater && /Couldn't reach LRCLIB/.test(err.message));

  // get times out, search answers empty: still unknown, so try later.
  const slow = new Lrclib({
    fetch: fakeFetch((url) => (url.includes('/api/get') ? { delayMs: 500 } : { body: [] })),
    gapMs: 0,
    timeoutMs: 50,
  });
  await assert.rejects(slow.find(HEMI), (err) => err.tryLater && /timed out/.test(err.message));

  const busy = new Lrclib({ fetch: fakeFetch(() => ({ status: 429 })), gapMs: 0 });
  await assert.rejects(busy.find(HEMI), (err) => err.tryLater);

  // ...but a get that fails while search finds it is simply found.
  const flaky = new Lrclib({ fetch: fakeFetch((url) => (url.includes('/api/get') ? { status: 502 } : { body: [entry()] })), gapMs: 0 });
  assert.equal((await flaky.find(HEMI)).status, 'found');
});

test('lrclib: an instrumental entry is recorded as instrumental', async () => {
  const fetch = fakeFetch(() => ({ body: entry({ instrumental: true, plainLyrics: null, syncedLyrics: null }) }));
  const r = await new Lrclib({ fetch, gapMs: 0 }).find({ ...HEMI, instrumental: true });
  assert.equal(r.result.instrumental, true);
  assert.equal(r.result.plain, null);
  assert.equal(r.result.synced, null);
});

/* ------------------------------------------------------------------ http --- */

test('http: non-JSON bodies are "try later", 404 is an answer, the gate paces requests', async () => {
  await assert.rejects(request('http://x', { fetch: fakeFetch(() => ({ body: '<html>oops' })) }), (e) => e.tryLater);
  assert.deepEqual(await request('http://x', { fetch: fakeFetch(() => ({ status: 404, body: 'no' })) }), { status: 404, body: null });

  const gate = new Gate(60);
  const starts = [];
  await Promise.all([1, 2, 3].map(() => gate.run(async () => { starts.push(Date.now()); })));
  assert.ok(starts[1] - starts[0] >= 55 && starts[2] - starts[1] >= 55, 'one at a time, with a pause between');
  // A failing job doesn't jam the gate.
  await assert.rejects(gate.run(async () => { throw new Error('boom'); }));
  assert.equal(await gate.run(async () => 'next'), 'next');
});
