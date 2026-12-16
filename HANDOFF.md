# Handoff: Jusic in frosted Mercury glass

The brief is `design/FABLE_PROMPT_FROSTED.md`; the plan is `design/FROSTED_PLAN.md`. This file is where things actually stand. **"Current status" is rewritten at every checkpoint**; a fresh session carries on from it alone. The Mercury widget work's handoff is archived at `design/archive/HANDOFF-mercury.md`.

## Current status

**16 December 2026: stage 4 is built. The main window is in the new look.** The owner chose style B ("go with the frosted slabs and slim ribbon"), opened the new app, saw that only the lyrics were new, and said: "overhaul the shit out of everything. Improve graphics, visual complexity, and intriguingness by absolutely any means possible. No time limit or anything, just perfectly pure chaos." Branch `frosted`, pushed. He has not seen the result yet.

### The look, and where it lives

- **The room is the playing cover dissolved into ink** (`public/js/ink.js`, one shader). The cover's own colours are carried along folded noise into plumes and threads, lit like something wet. Where a slab of glass lies over it the ink is frosted, dimmed and bent at the slab's edge, and its brightness is capped so white text stays readable on any cover. A new cover's ink pours out of the player bar's cover over the old. It is a still picture: painted on a new cover or size, drifting six small pictures a second only while music plays in a window that has the focus, and breathing on strong bass hits.
- **Glass** (`public/js/look.js` says what is glass; `glass.js` and `kiln.js` bake it): three slabs, the slim player bar (`barShape`: it swells around the cover, the buttons and the volume), cover frames, bowls, pills, highlights, menus, dialogs, toasts, the EQ. Highlights pour from option to option (`slide` in `fx.js`: the leading edge runs ahead), and one glass bar pours to whichever row is playing and fills with ink as the song goes on.
- **The seek line is the song's own shape** (`wave.js`; the approved idea 1). A song is decoded once, small, 2.5 s after it first starts, and its 240-point shape is kept in `data/loudness.json` (`wave`).
- **The line being sung** shows under the title in the right panel, word by word (`followLine` in `look.js`). Click it, or either cover, for the full view. **Resting on Next** shows the coming song (approved idea 5).
- **The lyrics view lies on the same ink**: the window's slabs fade away and it borrows the room (`stage` in `look.js`). Both finishes are still there (`G`); he has not chosen.
- **Stylesheets:** `app.css` (the window), `surfaces.css` (menus, dialogs, EQ, settings, shelves, eras timeline, toasts; written by a helper agent from the same tokens), `lyrics.css`. `styles.css`, the spike page, `frosted.css` and `ribbon.js` are gone.
- **Only the rows on screen exist** (`vlist.js`, for the list and the queue). Anything that needs "all rows" must use `currentList()`.

### Lyrics: what was wrong with "Outta Time", and the engine

- He reported its timing as far off. It was not timing: **the words lrclib returned belong to another song** (same title and artist, length within 3 s). Checked by listening: the website's text is 3% similar to what is sung. Nothing in the text can show that, so any looked-up song can have it.
- **The engine that can tell was already on this PC**: the daily app's, installed by the owner at `Z:\jusic-lyrics` (user variable `JUSIC_LYRICS_HOME`; separates the voice, then Whisper large-v3 on the GPU). Its scripts are copied to `tools/lyrics/`. `lib/timing.js` drives it: four songs per start, website words kept only if they are what is sung, otherwise written down from the audio; records in `data/lyrics/<id>.json`. It looks at the graphics card every 15 s and stops for a game (another program above 45%), resuming after two quiet minutes.
- **It runs only when he asks:** "Refresh lyrics" asks once whether the PC may listen to the songs (setting `lyricsListen`). About 75 s a song measured on "Outta Time", so roughly eight hours for 379 songs.
- **Not run on the library.** My attempts to start it in bulk, and then for 12 songs, were refused by the permission system, so it is left to his button. "Outta Time" itself is done (three test runs), and the six songs the daily app had already timed are copied in. `lib/timing.js` was tested against a pretend engine and game (pausing, resuming, stopping, skipping finished songs), **never end to end with the real engine**.
- The lyrics view says where words come from: "Words heard by this PC. Some may be wrong.", or "Word timing is a guess." for looked-up songs.
- Places, best first: a `.lrc` beside the music file, `data/lyrics/<id>.json`, `data/lyrics/<id>.lrc`; a duplicate of the same length shares its original's.
- `tools/lyrics/time-library.js` does the same from a terminal.

### Checked

`node tools/capture/window-check.js` works through the window in the running test app (every view, sort, search, playing, seeking, skipping, queue, menu, dialogs, EQ, lyrics, and that everything rests when paused): 43 of 43 on 16 December, no page errors. It does not cover: drag and drop in the queue, the era picker, playlists' dialogs, the output-device switch.

**Exact next step:** his reaction. Then: the items in "Open tests"; the approved ideas not built (sleep fade, drag onto the ribbon or a playlist, album-aware crossfade); stage 5, the now-playing focus view, which the lyrics view may already have replaced (ask him); commit-safe captures (the real window shows his covers: `tools/demo` needs a way into the real app).

### Two copies of the app, and they have drifted (found 15 December)

- **The `jusic` shortcut runs the daily install** (`C:\Users\g8rla\OneDrive\Documents\Claudington\jusic-player`, port 5175), never this folder. **`Jusic frosted`** on his desktop opens this build, on 5176 even when 5175 is free: the daily app's shortcut opens whatever answers on 5175. **When this build replaces the daily app, take the `port += 1` out of `desktop/main.js`.**
- **The daily install is no longer the code this branch started from.** Files dated 12 December carry its own lyrics feature (about 4,900 lines) and changes across `public/js`, `styles.css` and `lib/library.js`. Its engine is now here; the rest has to be compared and brought over or dropped on purpose, with the owner, before this replaces it. Routes and file names clash.
- **Saved data is separate.** `data/state.json` was refreshed from the daily one on 15 December; changes in one do not reach the other.

### Finding lyrics online

`lib/lrclib.js` asks lrclib.net (the one approved exception to local-only), one request a second, honouring `Retry-After`: the site refuses more than about 90 a minute and bans clients that ignore it. Hits are kept; a miss is remembered (30 days; 7 for the button). A full refresh found words for 161 of 413 songs. The User-Agent is the generic `LocalMusicPlayer/1.0`; the site would like a link or an email, which is the owner's to give.

### The lyrics view

`public/js/lyrics.js` and `lyrics.css`: one line in focus, words filling with the cover's ink as they are sung, each line on its own spring, beads in long gaps. Five audits (security, ease of access, the viewer, visual design, animation) were applied on 15 December; their reports and scores are in this file's history (commit `f1e394c`). Left from them: during a crossfade the old song's last lines are not shown; a sidecar `.lrc` in UTF-16 is read as UTF-8; Japanese and Chinese lines wipe as one word; the clear finish still switches to hollow letters in one step.

### Before this

Stage 0 (baseline), stage 1 (the Electron shell, `desktop/`), stage 2 (the glass), stage 3 (two-deck player with crossfade, evening out volume, the one scheduler `loop.js`). All five ideas in `design/FROSTED_PLAN.md` section 5 are approved.

## Numbers

### The new main window (16 December 2026)

Real library, Electron, second monitor, muted, one run each at 0.6 of the usual length, the owner's own programs running; `--awake` (the page believes it has the focus, so the ink drifts). % of the whole machine; `design/perf/2026-12-16-window-final.json`. "Before" is the daily interface in Edge (22 November).

| | Before, mean / worst second | Default window | Maximised | GPU mean / max, maximised |
|---|---|---|---|---|
| Paused | 8.3 / 14.5 | 0.01 / 0.1 | see below | |
| Playing | 13.3 / 16.3 | 0.6 / 2.7 | 0.8 / 3.6 | 0.4 / 1.5 |
| Using it hard (scrolling everything, menus, EQ, typing) | 10.7 / 13.4 | 3.9 / 8.3 | 4.0 / 9.6 | 1.6 / 5.0 |
| Ten tracks skipped, one a second | 13.0 / 15.2 | 5.5 / 7.6 | 6.2 / 8.2 | 3.1 / 4.4 |
| Lyrics open | | 1.9 / 3.1 | 1.8 / 4.6 | 1.7 / 2.8 |
| Minimised | 0.2 / 0.9 | 0.2 / 0.5 | 0.2 / 0.6 | |

Playing is far under his 7%; nothing passed 10%, but hard use at full size came close (9.6%). The paused figure at full size read 0.7 because the runner had left the music playing after the lyrics scenario (checked by hand: with lyrics closed and the song paused, no task is left running); it was 0.01 in the first run of the day. Fully covered (S8) gave no result this time. **What cost the most and why:** all 379 rows existing at once (hard use peaked at 12.7%), then fading the colour variables on `:root` in 13 steps, each of which repaints every tinted thing (a track change cost 1.7 CPU seconds; three steps: 1.0). The ink pour itself is nearly free.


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

- Runtime code against `main`, counted 16 December with stage 4 in: **+3,874 / -2,655, so +1,219 net** (`git diff --shortstat main -- public lib server.js desktop package.json`), half the allowance of +2,500.
- GLSL: about 230 lines (allowance about 400): the kiln and the ink.
- Tools: 809 lines (`tools/perf/` 686, `tools/capture/shot.js` 56, `tools/demo/make-covers.js` 43, `tools/media-overlay.ps1` 24). Slightly over the aim of 800; the old Mercury capture scripts in `tools/capture/` (about 760 lines) are not counted and can go once nothing needs them.
- Binary assets added to `public/`: none. (The demo covers, 55 KB, live in `tools/demo/`.)
