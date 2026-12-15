# Handoff: Jusic in frosted Mercury glass

The brief is `design/FABLE_PROMPT_FROSTED.md`; the plan is `design/FROSTED_PLAN.md`. This file is where things actually stand. **"Current status" is rewritten at every checkpoint**; a fresh session carries on from it alone. The Mercury widget work's handoff is archived at `design/archive/HANDOFF-mercury.md`.

## Current status

**13 December 2026: the owner answered the stage 2 question with "I have changes: needs polishing", told me to pause the stage work where it is, and asked for full-screen, Spotify-like lyrics instead, as a showpiece ("absolute highest quality"; he allowed swarming agents for it). So: stages 0 to 3 are done, stage 4 is NOT started and the material still needs a polishing pass he has not detailed yet. The lyrics view is the current work. Branch `frosted`, pushed.**

**15 December 2026:** he chose the online lyric lookup, then asked for five audits (security, visual design, animation, ease of access, the lyric viewer) and a new direction for the look: "I want the album cover to show and for the lyrics to look more dynamic and versatile depending on the color of the album cover, almost like how the ink was. Maybe a liquid frosted glass look. or regular; Liquid Glass." He offered reference images from another model; declined, in favour of real frames of two finishes for him to choose between. Both finishes are built; all five audits are applied (see "Lyrics: the five audits").

### The lyrics view (in progress)

- `public/js/lyrics.js` + `public/lyrics.css`: a full-window view that stands on its own over whatever page opens it (a proper dialog: the app behind is inert, focus goes in and comes back). **The look since 15 December: letters of glass, filled with the cover's ink.** Waiting lines are frosted glass lit from above, taking the cover's colours toward their foot. In the line being sung, each word fills from the left with ink poured from the cover: its own colour (two of the cover's colours, one running to the other along the line, deepened by `ink()` in `tint()`) with the cover's own field of colour laid over it (`--ink-img`, a 112 px copy of the cover made once per song), behind a soft leaning edge with a bright lip; white-hot while sung, deep once settled. Lines already sung keep a stain of ink. A song with no cover shows the Jusic mark in the frame and silver glass. Left side: the cover in its glass frame, title, artist, a seek line, three bowls; the close button is a bowl too. Everything that moves is stepped from the song's clock through `loop.js`; no CSS animation.
- **Two finishes, one to be chosen by the owner** (`G` switches while the view is open; kept in the setting `lyricsFinish`): **frost** (default: the words sit in a slab of baked glass, `.ly-pane`, level with the cover's top and the buttons' bottom, and new colours pour through it) and **clear** (no slab; the words being waited for are dark glass with a hairline rim). The visual audit would ship frost. **When he has chosen, delete the other finish's rules** (the `[data-finish="clear"]` rules, or `.ly-pane` and its bake) to give lines back to the budget.
- **Where words come from:** `GET /api/lyrics/<id>` serves `data/lyrics/<id>.lrc` (or `.json`), else an `.lrc` beside the music file (read only). LRC with a `<mm:ss.xx>` time before each word gives true word timing; plain LRC gets word times spread across each line by syllable count. JSON: `{ lines: [{ t, text, words: [[start, end, text]] }] }`.
- **The owner's library has no timed lyrics of its own:** no `.lrc` files beside the music, no synced-lyrics tags; 9 of 413 files carry plain unsynced text.
- **Online lookup (owner's decision, 13 December: "Patch online if it would save CPU usage. I don't want this to draw too hard on my GPU or CPU while I'm gaming").** `lib/lrclib.js` asks lrclib.net for timed lyrics, from the server process, only when the page passes `?online=1` (the new setting `lyricsOnline`, on unless switched off; the switch is "Find lyrics online" in Settings, Playback). It sends the song's title and first-listed artist, tries the song's other names too (tag title, file title, `aka`), and accepts a record only if the title matches and the length is within 3 s (2 s when only the title vouches). A hit is written to `data/lyrics/<id>.lrc` and never asked for again; a miss is remembered in `data/lyrics/not-found.json` for 30 days; when the site cannot be reached nothing is remembered. **This is the one approved exception to the local-only rule.** The shell's request lock is untouched: the page still cannot reach anything but `127.0.0.1`.
- **What it covers:** 161 of his 413 songs (39%, the full refresh of 15 December; a 36-song sample had suggested half; much of the library is unreleased material the site has under no name, or only as plain text). The site gives a time per line, not per word, so the word-by-word light is spread across each line by syllable count: lines are exact, words inside a line are an estimate. The rest of the library still shows "No lyrics for this song yet". Local transcription would cover those and give real word times, but it works the GPU hard while it runs and needs a download he must approve; if he wants it, it should run as a one-off batch while he is not gaming, writing the same `data/lyrics` files. Not asked for, not built.
- Checked in the running app (old interface, port 5176, nothing playing): first ask for a song about 1 s and 200 with 50 timed lines, the second ask 3 ms from disk; a song the site lacks shows the empty state; a found song opens with its 78 lines laid out and seven in view; the switch shows, and turning it off and on sets `lyricsOnline` false and true.
- **How to open it:** in the app, the new button in the playbar or the `L` key (it also takes the window full screen; `Esc` leaves). In the spike, click the song title, or `spike.lyrics()`.
- **The demo:** `tools/demo/make-lyrics.js` writes `tools/demo/silver-current.lrc`, original words for the references' made-up track with a time for every word. `tools/demo/inject.js` puts the demo library and those lyrics on `window.__demo` for the capture tools and the runner (`--demo`). `tools/capture/lyrics-frames.js` takes frames at chosen moments of the song (and a six-frame burst across a line change). The runner has `SL` (playing with the lyrics view open).
- Tested in the real app by script: the button opens the view on the track really playing, the empty state shows, `L` closes it, no errors. With the demo: word wipes, line changes, the beads and jumps (clicking far ahead) all place correctly.
- **Three critic agents** reviewed the first version on 13 December; see "Lyrics: the critics" just below. Their changes are in.
- Frames safe to commit (demo content): `design/captures/frosted/lyrics-rose.png`, `lyrics-rose-gap.png`, `lyrics-blue.png`.

**Exact next step:** the owner picks a finish (frames were sent to him) and should watch a few real songs: nobody has watched the guessed word timing against the music. Open with him: whether the half of his library the lyrics site lacks should be transcribed locally as a one-off while he is not gaming (needs his approval for the download). He still has to say what polishing the stage 2 material needs. To take frames: start the test app hidden (`electron . --perf=-1800,60 --unoccluded`, then `tools/perf/win.ps1 -Op place -Screen other -Behind -ProcId <pid>`), then `node tools/capture/lyrics-frames.js <folder> --at 36.4 --finish frost|clear [--blue]`; stop the app by its process id.

### The main window waits on pictures (the owner, 15 December)

Asked whether to start stage 4, he said **"Not yet, because I want to know what it will look like"** and wanted prompts for an image model (he uses GPT 6.3 Astra) with a list of every visible feature. He was given one shared feature list and three directions to render: **A** the full poured ribbon (his November reference, with the missing controls added), **B** frosted slabs with a slim ribbon (the lyrics view's material; my pick), **C** liquid ink, led by the cover. He was also sent `spike-rose.png` as what the plan looks like today. **He then chose B** ("go with the frosted slabs and slim ribbon") but asked to open the new app and look at it himself before anything is built, to judge whether it needs the visual overhaul at all. **Do not start stage 4 until he says so after looking.** Worth knowing when he does: `frosted-library.webp` has no place for the now-playing panel and file details, Up Next, shuffle, repeat, favourite, EQ, visualizer, lyrics, the tags column, duplicates and panel toggles, the sidebar counts, the era and session lists, or Rescan, Refresh lyrics, Settings, Shortcuts and Quit; and its ribbon takes about 40% of the window's height.

### Two copies of the app, and they have drifted (found 15 December)

- **The owner's `jusic` shortcut runs the daily install** (`C:\Users\g8rla\OneDrive\Documents\Claudington\jusic-player`, `node server.js --app`, port 5175), never this folder, so nothing built here shows there. He was confused by this. **`Jusic frosted` is now on his desktop** (`npm run shortcut:frosted`, run 15 December with his question as the reason; started once from its own target with a test position, and it came up on 5176 beside the daily app). Until stage 4 lands its library window looks the same as the daily app: only the lyrics view, the Playback settings and the engine are new.
- **The daily install is no longer the code this branch started from.** Files there dated 12 December carry a separate lyrics feature (`lib/lyrics/`, `public/js/lyrics/`, `/api/lyrics...` routes, about 4,900 lines: online text, word timing by a local speech engine on the GPU, "Prepare lyrics for every song" in its Settings) and changes to most of `public/js`, `styles.css` and `lib/library.js`. None of it is in `main`, `redesign` or here. **Before this branch replaces the daily app, those changes have to be compared and either brought over or dropped on purpose, with the owner.** Routes and file names clash (`/api/lyrics`, `public/lyrics.css`, `data/lyrics/*.json` in another format).
- **Ports:** the shell starts at 5176 even when 5175 is free. The daily app's shortcut, finding 5175 taken, opens a window on whatever answers there, so it would have shown this build. **When this build replaces the daily app, take that `port += 1` out of `desktop/main.js`** (his rule: 5175 stays the default).
- **Saved data is separate too.** `data/state.json` here was refreshed from the daily one on 15 December (22 favourites; the old copy is `data/state.before-sync-2026-12-15.json`). Changes made in one app do not reach the other.

### Refresh lyrics (15 December, the owner's request)

- "Refresh lyrics" under "Rescan library": rescans for new songs, then asks lrclib.net about every song with no lyrics, songs never asked about first. It shows "Lyrics 12 of 40", a second press stops it, closing the app loses nothing (the next press carries on). Songs the site has nothing for get a **No lyrics** tag in the list; the tag goes when lyrics turn up or a `.lrc` is put beside the song and refresh is pressed. A miss is asked about again by the button after 7 days (30 when merely opening the song). Everything is kept in `data/lyrics`; **the music files are not written to** (his rule), so the "metadata" he asked for lives beside the library, not inside the files.
- **The first full refresh, 15 December: 161 of 413 songs have timed lyrics, 252 have none on the site** (54 of those carry no artist tag). That is 39%, less than the half the 36-song sample suggested. It took about seven minutes for 341 songs and was not refused once. A second press with nothing new takes about a second.
- `GET /api/lyrics` (progress and the ids without lyrics), `POST /api/lyrics/refresh` (`?stop=1` stops).
- **The site's rules** (lrclib.net/docs.md): one request at a time, about 90 a minute for a client that names itself, honour `Retry-After`, or risk a temporary ban. The first version ignored this and was refused with 429 after about 10 songs; now one request a second, waits as long as it is told plus a little, retries a failure three times. One search per name of a song (the two extra fallback searches could not add a match and were dropped). The User-Agent is the generic `LocalMusicPlayer/1.0`; the site would like a project link or an email in it, which is the owner's to give.

### Lyrics: the five audits (15 December)

Each was a read-only agent with one lens. Scores are for what it was shown.

- **Security: 7/10** ("no route to script execution, to writes outside data/lyrics, or to leaking more than title and artist"). Done: a lookup can no longer hang (hard 10 s limit, a cut-off answer is "ask again later"); errors, redirects and half answers are no longer remembered as "no lyrics"; an unreachable site stops the lookup at once; oversize or non-text answers are refused; the "Find lyrics online" switch is enforced by the server, not only the page; a title-only match must also match the artist. **The server now refuses any request that is not from its own page**: the Host must be `127.0.0.1` or `localhost` on its own port, and a browser's cross-site requests get 403 (this closes an old hole too: any web page could have quit the server or overwritten favourites). A malformed address is a 400 instead of a crash. The shell compares origins exactly. Not done: `--perf` still opens DevTools to any local origin (measurement runs only). What leaves the PC: title, first-listed artist, and the song's other names, to lrclib.net, up to six requests for a song it cannot find; the site sees his IP and which songs he opens lyrics for.
- **Ease of access: 5/10** ("keyboard and screen-reader access is mostly unbuilt"). Done: the view is a dialog (the app behind is inert, focus moves in and returns); only the playing keys reach the app while it is open; controls come back for a key, a tap or focus, with a white focus ring; the sung line is no longer read twice; the seek line is a labelled slider; `PageUp`/`PageDown` step a line; "Looking for lyrics…", a clear not-found line, an offline line and "Nothing is playing"; small text is at least 15 px; artist and times are brighter; more contrast and no blur when the system asks for contrast; `L` is in the shortcuts list; closing before full screen arrives no longer leaves the window stuck full screen. Not done: nothing announces lines as they are sung (deliberate: speech over music).
- **Lyric viewer: 6/10** ("line selection and seeking are right; guessed word timing and several edge paths make lyrics look off"). Done: the word-timing guess now follows the song's own pace and ends where the file marks the singing as stopping (an empty timed line), so a held line no longer finishes early and shows beads over the singer; `[offset:]` is honoured; enhanced LRC keeps words before the first word time, and a repeated line's word times move with each copy; scripts without spaces are weighted by character; unreadable or untimed lyrics show a message instead of a blank stage; invisible lines can no longer be clicked (`visibility: hidden` until placed, which also cut memory by about a third); holding `L` no longer strands a dead overlay; glass surfaces are released on close (`unglass`); a resize re-measures the wipe; the view's clock subtracts the audio output's latency. Not done: during a crossfade the old song's last lines are not shown; a sidecar `.lrc` in UTF-16 or ANSI is read as UTF-8; Japanese or Chinese lines wipe as one word.
- **Visual design: frost 6.5/10, clear 5.5/10** before its changes ("rose and blue are one picture with the hue rotated"; "unsung white outshines sung ink"; "the slab is smoked, not frosted"). Done: the ink is deepened or lightened per colour instead of whitened; its best idea, ink poured from the cover's own field of colour; quieter waiting words; a stain with more colour; one soft pool of light under the ink instead of three shadows; the slab is lighter than the room and aligned to the cover; narrower lines that stay inside it; smaller neighbours (0.86); the left column moved in and the title enlarged; the close button is glass; the clear finish's letters are a dark body in the cover's colour. Not done: its change to the kiln's base colour (app-wide, and the material is on hold); artist text stays bright for contrast.
- **Animation: smoothness 6/10, cost 5/10** ("the hand-off between lines still pops: its fade never reaches the screen"). Its real bug: the line's `--glow` was set as a property and then wiped by the style string rewritten every tick, so the leaving line never faded. Done: the glow and the lift now travel in that string (`--glow`, `--hold`, stepped in sixths); the line change leads the voice by 0.36 s and the line in focus sets off at once, so it has landed when its first word starts; a line's softness changes as it sets off, not before; guessed word times are half by syllables and half by drawn width, for a steadier ink edge; the song's clock is run smoothly between its reports; lines rest on whole pixels. For cost: the ink is painted only for words it has reached (`.w.on`), the edge moves in steps of 0.08 em, cooling words step together eight times a second in tenths, the calm glow in tenths, the lift in eighths, the wash four times a second, no hairline stroke in frost. Kept at 60 steps a second, as it advised. Not done: the clear finish's switch from filled to hollow letters is still one step (`--act`, its suggestion); a layer of its own for the word in flight (a guess it flagged as such).

### Lyrics: the critics

Scores are for the first version. Each critic was an agent with one lens, reading the code and looking at captures.

- **Colour, light and material: 6/10** ("no true black behind the words, no luminous colour, rose collapses into dusty maroon"). Done: the blurred cover is now drawn as light (kept only where it is bright, most of the way to full strength, no blend mode) in two pools, one behind the cover and one low on the lyric side; the dark sits behind the words; a static grain layer stops banding; the pool of light under the word is smaller and hotter; the glow pools beneath the letters instead of fuzzing them; waiting text is tinted with the cover instead of grey; the beads are small spheres of glass. Its signature idea is in: sung words are white-hot as the voice passes and cool to the cover's colour over 1.4 s. Not done: the smokier cover frame it suggested (I kept the brighter rim; worth trying both side by side) and baking the close button as a bowl.
- **Typography and layout: 6.5/10** ("hierarchy inside the focus line is inverted, past lines are guillotined by the top edge"). Done: the unsung part of the sung line is brighter than its neighbours; neighbours fall off as 0.36, 0.22, 0.13, 0.07, 0.03; the next line is no longer blurred and the rest are blurred less; lines fade as they near the top and bottom (by position, in the script, not a CSS mask); 0.7 em between lyrics; type up to 104 px on big screens; the sung line sits level with the middle of the cover; the brand mark sits on the cover's edge, smaller and quieter.
- **Motion: 5/10** ("three one-frame pops on every line change, the line lands late, two bugs"). Done: the line change leads the voice by 0.28 s so the line has landed before its first word lights; the outgoing line lets go of its glow over a third of a second; the stagger delays where a line is heading instead of freezing it; firmer springs for the line in focus and above (190/26), softer below (130/23), 26 ms apart; the wipe's soft edge travels the whole word so short words do not jump; a word rises as it starts and stays risen (no bobbing), long-held words swell slightly; a finished line's light settles during a long wait; the light no longer swoops in from a corner and holds still under reduced motion; a new track clears the light and beads. Its two real bugs (words not relighting after a jump back, beads under the last line) are fixed.
- **Not done from the motion report:** the blur by distance still switches in one step (it is one small step now that the next line has none); a long jump still cuts old lines out at once instead of fading them; the old lines are not faded before a new track's replace them; the clock does not subtract the audio output's latency.

CPU and GPU with the view open and the demo song playing (second monitor, one run each, the owner's own programs running; `design/perf/2026-12-14-lyrics-2.json`):

| Version | Window | CPU mean | CPU worst second | GPU 3D mean / max |
|---|---|---|---|---|
| First | default | 2.39% | 4.6% | not recorded here |
| Polished | default | 2.11% | 5.33% | 1.27% / 3.93% |
| Polished | maximised | 2.44% | 5.17% | 2.02% / 4.91% |
| Glass letters, first pass (15 Dec) | default | 1.89% | 6.28% | 1.19% / 2.53% |
| Glass letters, first pass | maximised | 3.57% | 9.8% | 2.35% / 4.98% |
| Glass letters after four audits, frost | default | 1.96% | 5.49% | 1.34% / 2.1% |
| Glass letters after four audits, frost | maximised | 1.88% | 4.59% | 1.41% / 2.42% |
| **Final, frost** (all five audits; `lyrics-5-frost`) | default | 1.7% | 4.42% | 1.13% / 2.1% |
| **Final, frost** | maximised | 1.53% | 5.49% | 1.2% / 2.39% |
| **Final, clear** (`lyrics-5-clear`) | default | 1.5% | 5.39% | 1.06% / 1.93% |
| **Final, clear** | maximised | 1.46% | 5.95% | 1.09% / 2.14% |

The first pass of the glass letters went to 9.8% in its worst second when maximised (over the owner's 7%); hiding lines that are out of range and the lighter glow brought it back, and memory fell from about 1,070 MB to 700 MB. As it stands, both finishes: about 1.5 to 1.7% mean, a worst second between 4.4% and 6%, inside the owner's limits (7% the highest while music plays, never 10%) and a little over the 5% aim in three of the four worst seconds. One run each, with his own programs running, so the worst seconds carry that noise. The cost is the compositor (the GPU process is about 60% of it), so the next saving, if wanted, is fewer blurred layers or a lower step rate, not script. The view costs nothing while it is closed, and a looked-up song costs one small request, once.

A builder agent for this pass was refused by the permission system (it would have committed, pushed and started the test app on its own), so the changes were applied in this session. Ask the owner before delegating work that commits or launches things.

### Everything before the lyrics

What exists:
- **Stage 0:** the baseline of today's app, `design/FROSTED_PLAN.md`. The owner approved all five feature ideas in the plan's section 5 (built in stage 7).
- **Stage 1:** the Electron shell, `desktop/main.js` + `desktop/preload.js` (187 lines). Checked by hand and measured (see "Numbers").
- **Stage 2:** the glass. `public/js/kiln.js` (the shader), `glass.js` (surfaces: bake on size or palette change, fade or pour between palettes), `ribbon.js` (the ribbon's shape and seek line), `palette.js`, `public/frosted.css`, and the spike page `public/spike.html` + `js/spike.js`. Sheet: `design/captures/frosted/sheet-spike-library.png`.
- **Stage 3:**
  - `public/js/loop.js`: the one scheduler. Clock-paced timers (never display frames), nothing runs while the page is hidden, a task ends itself, motion tasks are skipped under reduced motion. `glass.js` fades and pours and the spike's pretend transport run through it.
  - `public/js/vlist.js`: the virtualised list (fixed row height, recycled rows). The spike uses it over the whole real library: 324 tracks, 17 rows in the DOM.
  - `public/js/player.js`: **two decks.** Crossfade (equal-power, through the same equaliser, analyser and output device; a natural end only), a 150 ms fade on manual skips, pause mid-fade lands on the new track, repeat-one loops, the queue's last track rings out. Each deck has a level gain before the equaliser for **evening out volume**: every track is measured while it plays (RMS and peak, about four looks a second, riding on `timeupdate`) and brought to -18 dB RMS from its next play on, never more than +6 dB and never past full scale. Measurements: `data/loudness.json` through new `GET`/`PUT /api/loudness` (delete the file and it is rebuilt as tracks play). Tested in the running app by script: all of the above behaved, a measurement was saved, no page errors.
  - Settings has a **Playback** section (old look for now): Crossfade with its length (1 to 12 s, off by default), Even out volume (off by default), Reduce motion. New settings fields: `crossfade` (seconds, 0 = off), `crossfadeLength`, `normalize`, `reduceMotion`.
  - The page tells the desktop shell what is playing (`window.desktop.transport`, only when the picture changes) and answers the taskbar thumbnail buttons.
  - `palette.js`: a cover that is mostly black or white but has a small, vivid accent keeps up to 40% of that hue instead of going fully silver (my change; see "Decisions").
  - The runner knows the spike page (`--ui spike --page spike.html`) and has `S5S` (scrolling and pointer sweep alone).

Still open (none blocks stage 4):
- The taskbar buttons and progress were not looked at (the calls are made without error; nobody has seen the taskbar).
- Crossfade and evening-out were tested by script with the audio muted: nobody has listened to them yet. Ask the owner to try a crossfade and a quiet track.
- `README.md` not updated. Physical media keys not pressed (the overlay path they use is proven). `npm start` itself not run, but the same page was loaded in Edge with the new engine and played ten track changes.
- Evening-out works from a track's second play. Measuring ahead (decoding a few seconds of the next track before it starts) would make it work from the first; not built.

**Exact next step:** wait for the owner's answer on the spike. If he approves the material: stage 4, the real library window. Replace `index.html`'s layout and `styles.css` with the spike's structure and `frosted.css`; drive it from the real store, player and `ui.js` logic (views, search, sort, menus stay as they are underneath); the ribbon's controls wired to the player (seek, volume, prev, play, next, the cover opening the focus view); `art.js` handing the playing cover's palette to `setPalette` with the cover's position for the pour; the glass title bar and `window.desktop.overlay`; delete `fx.js`, the rail and the ambient layers, and the spike page. If he asks for changes to the material, make them in `kiln.js` / `ribbon.js` and send new sheets first.

## Numbers

### The owner's ceiling (changed 22 November 2026)

"It's okay if the app exceeds 5%, but it absolutely should not go any higher than 10%. Really, 7% should be the all-time high when music is playing." So: aim for 5% of the machine, 7% the highest while playing, never above 10% in any 1-second sample. The brief's lower targets stay the working targets.

### The three states so far

% of the whole machine (16 logical processors), one run each, second monitor, under the owner's windows with the occlusion check off, while he was using the PC (a game on the main monitor for most of it). Mean / worst second.

| Scenario | Today's app in Edge | Today's app in Electron | **The glass spike in Electron** (default size) | Spike, maximised |
|---|---|---|---|---|
| S1 Idle, paused | 8.32 / 14.5 | 11.47 / 13.15 | **0.02 / 0.59** | 0.01 / 0.2 |
| S2 Playing, one track change | 13.34 / 16.34 | 16.86 / 20.01 | **0.13 / 1.37** | 0.14 / 1.46 |
| S3 Playing, spectrum | 13.28 / 16.29 | 17.57 / 20.31 | not in the spike | |
| S4 Playing, not the active window | 13.06 / 14.74 | 16.23 / 18.3 | 0.12 / 0.49 | 0.14 / 0.58 |
| S5 Interacting | 10.65 / 13.37 | 13.95 / 19.75 | not in the spike | |
| S5S Scrolling the whole library in 20 s, then the pointer across rows | | | **1.9 / 5.9** (324 real tracks) | |
| S6 Resizing | 14.15 / 17.12 | 16.95 / 19.69 | **2.12 / 5.82** | |
| S7 Minimised | 0.17 / 0.88 | 0.16 / 1.06 | 0.04 / 0.19 | 0.01 / 0.19 |
| S8 Fully covered | 0.18 / 6.75 | 0.15 / 0.68 | 0.04 / 0.49 | |
| S9 Ten track changes, one a second | 13.03 / 15.16 | 18.66 / 20.5 | **0.94 / 2.04** | 0.71 / 2.45 |
| S10 Rescan | 12.68 / 14.17 | 17.45 / 19.02 | not in the spike | |
| S6E Resizing an empty page (control) | 1.39 / 4.04 | 0.70 / 2.52 | 0.75 / 3.24 | |

GPU 3D (mean): today's app about 20% (Edge) and 12% (Electron) whenever visible; the spike 0% idle, 0.07% playing, about 1% while resizing or pouring. Memory: 1.3 to 3.2 GB (Edge), 0.9 to 2.2 GB (Electron, old interface), 0.4 to 0.6 GB (spike).

Reports in `design/perf/`: `2026-11-22-baseline-edge-m2*.json`, `2026-11-22-shell-old-ui.txt` (its JSON was lost to a runner bug, fixed since), `2026-11-23-spike*.json` (`spike-3` is the final one; `spike` has S4, S7, S8 and the control, taken before the last trims).

What they say:
- **Today's app redraws on every frame the display offers** (351 a second), paused or not. That is the whole of its cost: hidden, it uses 0.2%.
- **Electron costs about a third more than Edge per drawn frame** and the same or less when nothing is drawn. So a design that draws no frames at rest matters even more in the shell.
- **The spike draws nothing at rest** (0.02%), and "playing" (the seek line 5 times a second, the time once a second) is 0.13%.
- **CSS animations are the trap on this display.** The first spike faded palettes with a CSS animation: ten track changes cost 3.85% mean and 6.11% peak. Stepping the same fade from a 30-a-second timer: 0.94% and 2.04%. Same picture, a quarter of the cost. The plan's rule (no CSS animations for anything that lasts) is now measured.
- **Resizing** costs 2.1% mean and 5.8% peak against a floor of 0.75% and 3.2% for an empty page. Moving the "melt" of the panels from a CSS mask into the bake took the peak down from 7.4%.
- **Scrolling** the whole library in 20 seconds costs 1.9% mean and 5 to 6% at its worst second. That is the browser's own smooth scrolling, composited at 351 frames a second: keeping every thumbnail decoded changed nothing, and removing the rows' fade mask changed nothing. Turning smooth scrolling off would cut it but feel worse; I kept it.
- **The scheduler changed nothing measurable** (S1 0.01, S2 0.13 / 1.47, S9 0.77 / 2.55 after it), as intended: same rates, one owner.
- What the spike does **not** include: audio decoding, the real list with 400 rows, the spectrum, menus. Those arrive in stages 3 to 6 and get measured there.

**What these runs are not:** the brief asks for two runs each on the main monitor. The owner was using it, so every number here is one run on the second monitor. The page was still offered the main monitor's 351 frames a second there, so the frame-rate cost is represented; the 125% scale (56% more pixels) is not. The full set needs about 45 quiet minutes on the main monitor (see "Open tests").

Conditions for every run: DevTools attached on `127.0.0.1:9333`; audio muted at the browser (`--mute-audio`); never the active window; S8 with the occlusion check on, under a topmost cover.

## The machine

- Windows 11, 16 logical processors, RTX 3070, Node 24.14.0, Electron 45.3.2.
- Main monitor: 2560 x 1440 at **360 Hz**, scaled 125%. Second monitor: 1920 x 1080 at 120 Hz, 100%, to the left.
- **Chromium ticks at the main monitor's rate even for a window on the second one** (351 frames a second measured there). So `requestAnimationFrame` and any running CSS animation cost three times what they would at 120 Hz, on either monitor. The plan's frame rules follow from this.
- 5% of the machine is 0.8 of one logical processor.

## Decisions (what I chose and why)

- **Measurement runs stay out of the owner's way** (his instruction, 22 November: "run tests on my other monitor, I am using the one you are currently messing on"). The runner opens the window on the second monitor, pushes it to the bottom of the window stack, never activates it, and turns Chromium's occlusion check off so the page still renders. `--screen main` undoes all of that for a run on the main monitor when it is free.
- **Audio is muted at the browser for runs, not in Windows**, so no Windows setting is touched.
- **Focus is not emulated.** DevTools' focus emulation also makes a hidden page report itself visible, which would hide exactly what S7 and S8 test. It is switched on only for the two seconds S5 types into the search box.
- **The interim title bar is a plain 30 px drag strip** above today's interface. The glass title bar comes with stage 4.
- **The window's place is kept in memory and written once on exit**, not on the window's `close` event: a page calling `window.close()` (the Quit button does) never fires that event in Electron.
- **Fades are stepped from a timer (30 a second), never CSS animations or transitions that last.** Measured: a quarter of the cost on this display (see "Numbers"). Short CSS transitions on press and hover stay.
- **Panels that run down behind the ribbon melt away in the bake** (`melt` in `glass.js`), so their lower edges never show and no CSS mask is needed.
- **The seek line runs beside the cover, along the waist and under the bowls**, a constant distance above the ribbon's lower roll, instead of dipping under the cover as in the reference: on the bright roll under the cover it was hard to read, and this way it is also longer.
- **The demo library is injected by the capture tool** (`window.__demo`), not served: nothing about it ships in the app.
- **A small vivid accent keeps its hue.** The prototype's rule turns a cover silver when under 5% of its pixels are colourful. 14 of the owner's 119 covers fall under that and 16 more are blended. A black sleeve with a red-lit face is one of them, and its red is real, not invented. So when the few coloured pixels are strongly saturated, the palette keeps up to 40% of their hue. White and grey covers still go silver. The owner hasn't seen this; show him one such cover.
- **Smooth scrolling stays on**, at its measured cost (see "Numbers").
- **Evening-out measures RMS, not LUFS**, and applies from a track's second play. Simple, cheap, and needs no decoding ahead; the target is -18 dB RMS.
- **A slightly smaller ribbon than the references** (27% of the window's height, about 233 px at the default size, against roughly 300 in the mock-up), so more rows show. It is in the spike for the owner to judge.

## The owner's creative direction (22 November 2026, his words, shortened)

Act as Jusic's senior creative director and lead interaction designer, to the standard of a flagship app. Keep the exact Mercury glass identity and push its execution. The playing album's artwork directs the whole interface: a harmonious palette for glass tint, lit edges, bowls, the atmosphere and the spectrum, with coordinated colour transitions between tracks. Every hover, press, drag, scrub and view change tactile and physically connected to the glass. Elegant depth, subtle parallax, fluid transitions, restrained effects that respond to the actual music. A few breathtaking signature moments, with calm spacing, crisp type and effortless everyday use. Inspect it in motion as carefully as in screenshots. Target reaction: "Wait, this is a real, working app?"

My reading: this sits inside his standing motion rule (the glass stays still while music plays; only strong bass hits swell it slightly), not against it.

## Open tests

- **The full baseline and every later gate on the main monitor** (two runs, default and maximised, 360 Hz, 125%): about 45 minutes with the main monitor free and no game running. Ask the owner for a time.
- Physical media keys on the keyboard (the overlay path is proven; the keys themselves are not).
- A second launch focusing the open window (needs a run that is allowed to take the focus).

## Things that bit me (so they don't bite again)

- PowerShell names ignore case: `$h` was the `-H` height parameter, which made the test window 1,848 px tall for a while. The window handle is `$hwnd` now.
- A test launch without a position opens on the main monitor. One did, for a few seconds. Always pass `--perf=x,y` (the runner does).
- The owner's Mercury widget runs as `electron.exe` from this repo's `node_modules` (`tools/widget-proto/main.js`). Never stop `electron.exe` by name; `tools/perf/stop.ps1` matches on `--perf` and skips `widget-proto`.
- A cover window with `WS_EX_NOACTIVATE`, or one that isn't topmost, doesn't count as covering for Chromium. The cover is topmost and shown without activation.
- Don't edit `public/` while a run is going: S6E reloads the page.
- Scripted text replaces lose backslashes on the way through the shell; use the Edit tool for anything with a Windows path in it.
- `git checkout` writes Windows line endings here; normalise before scripted replaces.

## Hard rules (from the brief, restated so they're never missed)

- `Z:/jusic` is read-only. The daily install `C:\Users\g8rla\OneDrive\Documents\Claudington\jusic-player` is read-only (copy out, never in).
- No network except `127.0.0.1`, with one exception the owner approved on 13 December: the server may ask lrclib.net for a song's timed lyrics while "Find lyrics online" is on (`lib/lrclib.js`). Nothing else. Never commit to or merge into `main`. Don't touch `mercury-3d`, its worktree, the Mercury widget, or the real desktop and Start Menu shortcuts.
- Server API and port 5175 stay as they are; dev runs fall back to 5176 with their own profile in `data/`.

## Budgets so far

- Runtime code against `main`, counted 15 December: **+2,773 / -43 lines** (`git diff --shortstat main -- public lib server.js desktop package.json`), **about 270 over the allowance of +2,500** until stage 4 takes the old interface away. The lyrics are 834 of it (`lyrics.js` 510, `lyrics.css` 178, `lib/lrclib.js` 146); the audits' fixes account for most of the growth since the 13th. Choosing one finish gives some back. Stage 4 removes the spike page (260), `styles.css` (2,116) and `fx.js`, so the finished figure should land well under; until then nothing else large should be added. Before the lyrics it was +1,516 / -40, with the old interface still in place (the shell 187, kiln 249, glass 150, ribbon 71, palette 120, loop 58, vlist 54, `frosted.css` 134, the spike page 260, engine and settings about +190, server +45). The spike page goes when stage 4 lands, and stage 4 replaces `styles.css` (2,116 lines) and removes `fx.js` and the old layout code. Allowance: +2,500, aim +1,800.
- GLSL: about 170 lines (allowance about 400).
- Tools: 809 lines (`tools/perf/` 686, `tools/capture/shot.js` 56, `tools/demo/make-covers.js` 43, `tools/media-overlay.ps1` 24). Slightly over the aim of 800; the old Mercury capture scripts in `tools/capture/` (about 760 lines) are not counted and can go once nothing needs them.
- Binary assets added to `public/`: none. (The demo covers, 55 KB, live in `tools/demo/`.)
