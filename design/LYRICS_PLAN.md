# Word-synced lyrics: plan and contracts

Approved by the owner on 12 December 2026 ("Build it"). Spotify-style full-screen
lyrics: a column of lines that slides up as each line passes, the current words
lighting up as they're sung. Built before the visual overhaul, so **the look must
be replaceable without touching the data or the timing engine**.

This file is the contract between the parts. Each part has one owner (one set of
files); nobody edits another part's files.

## The parts

| Part | Files | What it does |
|---|---|---|
| Engine (Python) | `tools/lyrics/**` | Splits the vocals out, times every word on the GPU, writes the timed lyrics file. Also the Windows setup script. |
| Server (Node) | `lib/lyrics/**`, `server.js` (lyrics routes, live events) | Finds lyrics text (LRCLIB, then Genius), keeps the cache, runs the engine as a queue, serves the API. |
| View (browser) | `public/js/lyrics/**`, `public/lyrics.css`, hooks in `public/index.html`, `public/js/main.js`, `public/js/settings.js`, `public/js/store.js` (defaults only) | Timing engine (clock), data model, swappable renderer, the full-screen overlay, settings. |

## Hard rules (all parts)

- **CPU.** The owner's ceiling: aim for 5% of the machine, 7% at most while
  playing, never above 10% in any second. His main monitor runs at 360 Hz and
  Chromium ticks at that rate, so: no `requestAnimationFrame` loops, no CSS
  animations that run indefinitely, no `backdrop-filter`, no large blurs that
  recompute. Short CSS transitions (≤ 600 ms) on a state change are fine.
  Nothing at all runs while the lyrics view is closed or the music is paused.
- **The Node app stays dependency-free** (Node 18+ only). Anything heavy lives in
  the Python engine, which is optional: without it, Jusic still shows lyrics that
  LRCLIB already times by line, and plain text otherwise.
- **Lyrics never go to GitHub.** They live under `data/` (gitignored). Nothing
  about the owner's library goes into the repo.
- **GPU work only when asked**: when the owner opens lyrics for a song that has
  no word timing yet, or presses "Prepare lyrics for every song" in Settings, or
  turns on the (default off) setting to time songs as they play. It never starts
  by itself otherwise, because he games on this PC.

## Files on disk

- `data/lyrics/<trackId>.text.json`: where the words came from (text record).
- `data/lyrics/<trackId>.json`: the timed lyrics the view shows (timed record).
- Engine home: `%LOCALAPPDATA%\jusic\lyrics\` (override with env
  `JUSIC_LYRICS_HOME`; on Linux/mac `~/.local/share/jusic/lyrics`). Inside it:
  `uv\` (the uv tool), `venv\` (Python 3.12), `models\` (separator + Whisper
  weights), `work\` (temporary stems, deleted after each job), `engine.json`
  (the last `check` result, written by the server).
- Python executable: `<home>\venv\Scripts\python.exe` (Windows) or
  `<home>/venv/bin/python`. `config.json` may override it with `lyricsPython`.

### Text record (`<id>.text.json`)

```json
{
  "version": 1,
  "trackId": "abc123def456",
  "source": "lrclib" | "genius" | "manual" | "none",
  "url": "https://…" ,
  "fetchedAt": 1765580000000,
  "query": { "title": "…", "artist": "…", "duration": 213.4 },
  "plain": "line one\nline two\n\nnext stanza…" | null,
  "synced": [ { "t": 12.34, "text": "line one" } ] | null,
  "instrumental": false
}
```

`source: "none"` means every source was tried and nothing was found (so the
server doesn't search again on every open; `find` with `force` retries).
`plain`: one line per sung line; a blank line marks a stanza break; section
headers like `[Chorus]` are already removed.

### Timed record (`<id>.json`)

```json
{
  "version": 1,
  "trackId": "abc123def456",
  "duration": 213.4,
  "textSource": "lrclib" | "genius" | "manual" | "transcribed",
  "timing": "words" | "lines" | "none",
  "offsetMs": 0,
  "lines": [
    {
      "t": 12.34, "e": 15.8,
      "text": "I still see your shadows in my room",
      "words": [ { "t": 12.34, "e": 12.5, "w": "I" }, … ] | null,
      "conf": 0.82 | null,
      "stanza": true
    }
  ],
  "engine": { "separator": "…", "whisper": "…", "ms": 41000 },
  "createdAt": 1765580000000
}
```

- Times are seconds (3 decimals), in the song's own time. `offsetMs` is added
  by the view (positive = lyrics later).
- `timing: "words"`: every line has `words`; a line the engine wasn't sure of
  may still have `words: null` (the view lights that line as a whole).
- `timing: "lines"`: `words` is null everywhere (LRCLIB line times, before the
  engine has run).
- `timing: "none"`: plain text, `t`/`e` are null. The view shows it as a
  static, scrollable page.
- `stanza: true` on the first line of each stanza after the first.
- Words joined with single spaces reproduce the line's `text` as closely as
  possible (punctuation stays attached to its word).

## Engine (Python) CLI

Run as `python tools/lyrics/worker.py <command> …` with the venv's Python.

- `check` prints one JSON object: `{ "ok": true, "python": "3.12.x", "torch":
  "2.11.x", "cuda": true, "gpu": "NVIDIA GeForce RTX 3070", "vramGb": 8,
  "versions": {…}, "models": { "separator": true, "whisper": false } }`. Must not
  download anything and must finish fast.
- `run --jobs <jobs.json> [--models DIR] [--work DIR] [--device auto|cuda|cpu]`
- `selftest [--models DIR] [--work DIR]` makes a short clip, runs the whole
  pipeline on it (downloading models on first use), prints a JSON result.

`jobs.json`:

```json
{
  "jobs": [ {
    "id": "abc123def456",
    "audio": "Z:/jusic/song.mp3",
    "out": "C:/…/data/lyrics/abc123def456.json",
    "text": "plain lyrics, \\n between lines, blank line = stanza" | null,
    "synced": [ { "t": 12.34, "text": "…" } ] | null,
    "textSource": "lrclib" | "genius" | "manual" | null,
    "language": "en" | null,
    "duration": 213.4
  } ],
  "options": { "separator": "bs_roformer", "whisper": "large-v3", "refine": false }
}
```

With `text` null the engine transcribes and `textSource` becomes
`"transcribed"`. The engine writes each `out` atomically (temp file, rename) as
soon as that job is done, in the timed-record format above with
`timing: "words"`.

Progress on stdout, one JSON object per line, nothing else on stdout (logs go
to stderr):

```
{"event":"start","n":8}
{"event":"stage","stage":"load-separator"}
{"event":"stage","stage":"separate","id":"…","i":1,"n":8}
{"event":"stage","stage":"load-whisper"}
{"event":"stage","stage":"align","id":"…","i":1,"n":8}       (or "transcribe")
{"event":"done","id":"…","timing":"words","lines":42,"ms":38000}
{"event":"error","id":"…","message":"…"}
{"event":"end","ok":7,"failed":1}
```

Exit 0 when the run finished (even with failed jobs); non-zero only when it
could not run at all. The engine lowers its own process priority so games keep
the CPU, and frees the separator from the GPU before loading Whisper.

## Server API

All JSON. `:id` is the track id.

- `GET /api/lyrics/:id` → `LyricsState`:
  ```json
  { "id": "…", "lyrics": <timed record> | null, "text": <text record> | null,
    "status": { "phase": "idle" | "searching" | "queued" | "timing" | "error",
                "stage": "separate" | "align" | …, "position": 2, "message": "…" },
    "engine": { "installed": true } }
  ```
  `lyrics` is always the best thing to show: the words record if there is one;
  otherwise a `timing: "lines"` record built from LRCLIB's synced lines;
  otherwise a `timing: "none"` record built from plain text; otherwise null.
- `POST /api/lyrics/:id/find` body `{ "force": false }` → `LyricsState`. Looks
  for text if there's no text record (or `force`). Runs LRCLIB, then Genius
  (unless the setting `lyricsGenius` is false). Never starts GPU work.
- `POST /api/lyrics/:id/time` → `LyricsState`. Puts the track at the front of
  the engine queue. Needs the engine installed (else 409 with a message).
- `PUT /api/lyrics/:id/text` body `{ "plain": "…" }` → `LyricsState`. Saves the
  owner's own text (`source: "manual"`) and drops any timing made from the old
  text.
- `PUT /api/lyrics/:id/offset` body `{ "offsetMs": 250 }` → `LyricsState`.
- `DELETE /api/lyrics/:id` → `{ "ok": true }`. Forgets both files.
- `GET /api/lyrics` → overview: `{ "engine": { "installed", "python", "gpu",
  "cuda", "checkedAt", "installing" }, "queue": { "running", "current": { "id",
  "stage", "i", "n" } | null, "pending", "done", "failed" }, "counts": {
  "words", "lines", "text", "none", "missing" } }`.
- `POST /api/lyrics/batch` body `{ "scope": "all" }` → overview. Finds text for
  every track that has none (gently: one LRCLIB request at a time, a short
  pause between), then queues word timing for every track without it. Copies
  marked as duplicates are skipped (they reuse the original's lyrics, see
  below).
- `POST /api/lyrics/batch/stop` → overview. Empties the queue; the job running
  now finishes.
- `POST /api/lyrics/engine/install` → overview. Windows only: runs
  `tools/lyrics/setup.ps1` hidden in the background, streaming progress as live
  events. `GET /api/lyrics/engine` re-runs `check` and returns the engine part.

Duplicate copies (`track.duplicateOf`) and copies with the same `dedupeKey`
and a duration within 1.5 s share lyrics: a lookup for a track with no files of
its own falls back to such a twin's.

Live events on the existing `/api/live` stream:

- `event: lyrics` data `{ "id", "phase", "timing" }` whenever a track's
  lyrics or status change.
- `event: lyrics-queue` data `<overview.queue>`.
- `event: lyrics-engine` data `{ "phase": "installing" | "done" | "error",
  "message" }`.

Settings (in `state.settings`, saved by the existing client store):
`lyricsGenius` (default true), `lyricsAutoTime` (default false),
`lyricsOffsetMs` (global, default 0).

### Text sources

1. **LRCLIB** (`https://lrclib.net/api/get` with `track_name`, `artist_name`,
   `album_name`, `duration`; then `/api/search?q=` with the best duration match
   within 4 s). No key. Send `User-Agent: jusic (local music player)`. Gives
   `syncedLyrics` (LRC, line times) and `plainLyrics`.
2. **Genius** (`https://genius.com/api/search/multi?q=…`, best song hit whose
   artist matches; then the song page's `data-lyrics-container` blocks). No
   official lyrics API; reading the page is against Genius's terms, the owner
   knows, and it stays on his PC. Section headers removed; ad-lib brackets kept.
3. Nothing found → `source: "none"`; the engine can still transcribe.

Artist for searches: the track's `artist`, else `albumArtist`, else the most
common artist in the library. Titles from the filename parser (`title`), without
version or feature brackets.

## View

`public/js/lyrics/`:

- `model.js`: fetches `LyricsState`, normalises a timed record into what the
  clock and renderers use, applies offsets, listens for live events.
- `clock.js`: the timing engine. Given the `<audio>` element and a normalised
  model, it works out the current line, the current word and the next
  boundary, and calls back only when one of them changes. It sleeps until the
  next boundary with one `setTimeout` (no frame loop), re-syncs on play,
  pause, seeking, seeked, ratechange and on `timeupdate` drift, and stops
  entirely when stopped or paused. Instrumental gaps longer than ~4 s get a
  three-dot marker whose dots light at thirds of the gap.
- `renderers.js`: a tiny registry, `registerRenderer(name, factory)` /
  `getRenderer(name)`. A renderer factory receives a host element and returns
  `{ setLyrics(model), setPosition(pos, { instant }), setStatus(status),
  destroy() }`. The frosted redesign adds its own renderer; nothing else
  changes.
- `render-column.js`: the default, Spotify-style renderer.
- `overlay.js`: the full-screen view and its controls (open/close, L key,
  Esc, true full screen, offset nudges, find/paste/time actions, status).
- `public/lyrics.css`: every visual choice as a custom property under
  `.lyrics` (`--ly-bg`, `--ly-text`, `--ly-font`, `--ly-size`, `--ly-weight`,
  `--ly-line-gap`, `--ly-anchor`, `--ly-upcoming`, `--ly-past`, `--ly-active`,
  `--ly-sung`, `--ly-unsung`, `--ly-shift-ms`, `--ly-word-ms`, …), defaulting to
  the cover-driven accent variables the app already sets.
