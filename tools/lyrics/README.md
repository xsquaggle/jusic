# Jusic lyrics engine

Times lyrics word by word for Jusic's lyrics view. The server
(`lib/lyrics/engine.js`, `lib/lyrics/queue.js`) runs `worker.py` in its own
Python environment. `design/LYRICS_PLAN.md` is the contract for the jobs file,
the events and the records.

How a song is timed:

1. **Separate the vocals.** audio-separator runs BS-RoFormer on the GPU, or
   htdemucs when there is less memory or no GPU.
2. **Align the known text.** stable-ts aligns it with Whisper large-v3 on the
   vocal stem.
3. **Fall back to transcription.** Whisper transcribes the song when there is
   no text, or when the text plainly doesn't match the audio.
4. **Clean up.** `textproc.py` turns the raw word times into the record:
   headers, ad-libs, LRCLIB line times as anchors, plausibility checks,
   confidence, and stanzas.

## Files

| File | What it does |
| --- | --- |
| `worker.py` | CLI with `check`, `run` and `selftest`. Writes the JSON events and the record files. |
| `textproc.py` | Text and timing logic. Standard library only. |
| `separate.py` | Vocal separation, with the fallback ladder used when GPU memory runs out. |
| `align.py` | Whisper/stable-ts loading, alignment and transcription. |
| `media.py` | Finds ffmpeg and decodes audio. |
| `setup.ps1` | Windows installer. The server runs it hidden. |
| `requirements.txt` | Pinned packages. `setup.ps1` installs PyTorch first. |
| `tests/` | Standard-library tests. Fakes stand in for torch and the models. |

## Install

On Windows, use the install button in Jusic. It runs:

    powershell -NoProfile -ExecutionPolicy Bypass -File tools\lyrics\setup.ps1

This puts everything under `%LOCALAPPDATA%\jusic\lyrics` (or
`JUSIC_LYRICS_HOME`):

- `uv\`: uv and its managed Python.
- `venv\`: Python 3.12, PyTorch 2.11 (CUDA when there is an NVIDIA card), and
  `ffmpeg\ffmpeg.exe`.
- `models\`: filled on the first run. About 0.6 GB for the separator and
  3 GB for Whisper.
- `setup.log`: the install log.

Running the installer again is safe.

On other systems, make a Python 3.12 venv yourself. Install `torch` and
`torchaudio` for your hardware, then run `pip install -r requirements.txt`, and
point `lyricsPython` in `config.json` at that venv's python.

## CLI

    python worker.py check [--models DIR] [--deep]
    python worker.py run --jobs jobs.json --models DIR --work DIR [--device auto|cuda|cpu]
    python worker.py selftest [--models DIR] [--work DIR]

How each command reports:

- **`check`** prints one JSON object. It never downloads anything.
- **`run`** prints one JSON event per line on stdout. Logs go to stderr.
  - It exits 0 once the batch has run, even if some songs failed.
  - It exits 2 when the engine could not run at all. The last stderr line is
    then `EngineError: ...`.
  - It exits 3 on a usage error.
- **`selftest`** builds a short spoken clip (Windows speech or espeak), times
  it end to end, and prints one JSON result.

`JUSIC_LYRICS_DEVICE` sets the default device.

## Tests

    cd /path/to/jusic && python3 -m unittest discover -s tools/lyrics/tests -v

The tests need only the standard library. A few decode tests also use numpy
and ffmpeg, and are skipped when those are missing. All lyrics in the tests are
invented.
