"""A stand-in for the models, loaded by worker.py through JUSIC_LYRICS_BACKEND.

Standard library only. The "audio" files the tests hand the worker are JSON
descriptions of a song::

    {"duration": 60, "start": 5, "sung": "line one\\nline two",
     "fail": null | "separate" | "align" | "engine-in-align",
     "transcript": true}

The fake separator copies that description to the stem file (what the real
one does with vocals); the fake aligner "hears" the ``sung`` text at
synthetic times and returns stable-ts-shaped words, whatever text it is asked
to align, just like a real aligner listening to the audio.

Every call is appended to the file named by FAKE_LOG (JSON lines), so tests
can check the order of the stages and what was imported.
"""

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import textproc as tp  # noqa: E402

HEAVY = ("torch", "numpy", "audio_separator", "stable_whisper", "whisper", "scipy")


def note(**fields):
    path = os.environ.get("FAKE_LOG")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps(fields) + "\n")


class EngineError(Exception):
    pass


class JobError(Exception):
    pass


def sung_words(info, start=None, end=None):
    """What a perfect aligner would hear: every token of ``sung`` with times."""
    lines = tp.parse_lyrics(info.get("sung") or "")
    t = float(info.get("start", 5.0))
    words = []
    for ln in lines:
        if ln.stanza:
            t += 3.0
        for tok in ln.aligned_tokens:
            words.append({"word": " " + tok, "start": round(t, 3), "end": round(t + 0.3, 3), "probability": 0.85})
            t += 0.36
        t += 1.0
    if start is not None:
        words = [w for w in words if w["start"] >= start and w["end"] <= end]
    return words


class FakeBackend:
    whisper_name = "fake-whisper"

    def __init__(self, models_dir, work_dir, device, options, log, warn):
        self.models_dir = models_dir
        self.work_dir = work_dir
        self.options = options
        self.warn = warn
        self.sep_loaded = False
        self.aligner_loaded = False
        self.separator_name = None
        note(call="create", device=device, options=options, cwd=os.getcwd(),
             heavy=sorted(m for m in HEAVY if m in sys.modules),
             env={k: os.environ.get(k) for k in ("HF_HOME", "TORCH_HOME", "XDG_CACHE_HOME", "OMP_NUM_THREADS",
                                                 "AUDIO_SEPARATOR_MODEL_DIR")})
        if os.environ.get("FAKE_LOG"):  # only when run as the worker's backend
            # Library noise must never reach the event stream.
            print("this print from a library must go to stderr")
            os.write(1, b"so must this raw write to fd 1\n")

    # separation
    def load_separator(self):
        note(call="load_separator", aligner_loaded=self.aligner_loaded)
        if os.environ.get("FAKE_FAIL") == "load-separator":
            raise EngineError("Could not load a vocal separation model: no network")
        self.sep_loaded = True
        self.separator_name = "fake-separator"
        warn_at = os.environ.get("FAKE_WARN")
        if warn_at:
            self.warn(warn_at)

    def separate(self, audio_path, stem_path):
        note(call="separate", audio=audio_path)
        assert self.sep_loaded
        try:
            with open(audio_path, "r", encoding="utf-8") as f:
                info = json.load(f)
        except ValueError:
            raise JobError("Could not decode the audio: Invalid data found when processing input")
        if info.get("fail") == "separate":
            raise RuntimeError("the separator broke on this song")
        if info.get("fail") == "engine-in-separate":
            raise EngineError("the GPU fell off the bus")
        with open(stem_path, "w", encoding="utf-8") as f:
            json.dump(info, f)
        return stem_path

    def close_separator(self):
        note(call="close_separator")
        self.sep_loaded = False

    # alignment
    def load_aligner(self):
        note(call="load_aligner", separator_loaded=self.sep_loaded)
        if os.environ.get("FAKE_FAIL") == "load-aligner":
            raise EngineError("Could not load the Whisper large-v3 model: disk full")
        self.aligner_loaded = True

    def load_audio(self, stem_path):
        note(call="load_audio", stem=stem_path, exists=os.path.exists(stem_path))
        with open(stem_path, "r", encoding="utf-8") as f:
            return json.load(f)

    def duration(self, audio):
        return float(audio.get("duration", 60.0))

    def normalize_language(self, value):
        return value.lower()[:2] if value else None

    def detect_language(self, audio):
        note(call="detect_language")
        return audio.get("language", "en"), 0.9

    def align(self, audio, texts, language, start=None, end=None):
        note(call="align", lines=len(texts), language=language, window=[start, end])
        assert self.aligner_loaded
        if audio.get("fail") == "align":
            raise RuntimeError("alignment exploded")
        return sung_words(audio, start, end)

    def transcribe(self, audio, language):
        note(call="transcribe", language=language)
        words = sung_words(audio)
        segments = []
        for i in range(0, len(words), 6):
            segments.append({"words": words[i:i + 6]})
        return segments

    def close_aligner(self):
        note(call="close_aligner")
        self.aligner_loaded = False

    def devices(self):
        return {"separator": "fake", "whisper": "fake"}

    def make_selftest_clip(self, folder, lines):
        path = os.path.join(folder, "clip.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"duration": 30, "start": 2, "sung": "\n".join(lines)}, f)
        return path, True


def create(models_dir, work_dir, device, options, log, warn):
    return FakeBackend(models_dir, work_dir, device, options, log, warn)
