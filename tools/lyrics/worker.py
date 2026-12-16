"""Jusic lyrics engine: word-synced lyrics from audio + text.

    python worker.py check [--models DIR] [--deep]
    python worker.py run --jobs JOBS.json [--models DIR] [--work DIR] [--device auto|cuda|cpu]
    python worker.py selftest [--models DIR] [--work DIR] [--device auto|cuda|cpu]

The contract (arguments, jobs.json, events, the timed record) is in
design/LYRICS_PLAN.md. In short: progress goes to stdout as one JSON object per
line and nothing else ever reaches stdout; logs go to stderr. Exit 0 when a run
finished, even with failed songs; non-zero only when it could not run at all
(then the last stderr line reads ``EngineError: <why>``).

Flow of one batch (at most 8 songs, see lib/lyrics/queue.js):

1. load the vocal separator once, separate every song, keep each song's
   vocals as a 16 kHz mono stem file in the work folder, free the separator
   (and the GPU memory it held);
2. load Whisper once and time every song: forced alignment of the known
   lyrics (textproc does parsing, mapping and checks), or a transcription when
   there is no text; write each record atomically as soon as it's done, and
   delete that song's stem.

One song failing (unreadable audio, an error in a model) only fails that
song. A model that can't be loaded at all is fatal for the batch.

Heavy imports (torch, audio_separator, stable_whisper, numpy) happen only
inside functions, after the environment (caches, threads, PATH) is set.

Tests replace the models with a fake: ``JUSIC_LYRICS_BACKEND=<file.py>`` names
a module whose ``create(...)`` returns an object with the same methods as
``RealBackend``. That's a test seam only; the server never sets it.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import platform
import shutil
import sys
import threading
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import media  # noqa: E402
import textproc as tp  # noqa: E402

WINDOWS = os.name == "nt"
CPU_THREADS = max(1, min(4, os.cpu_count() or 4))
STALE_WORK_SECONDS = 6 * 3600
HEARTBEAT_SECONDS = 60

# When the text can't be aligned, a transcription decides whether the text is
# simply hard to align (keep it) or belongs to another song (use the transcript).
MISMATCH_SIMILARITY = 0.25   # below: the transcript isn't these lyrics
MISMATCH_MIN_WORDS = 20      # transcripts shorter than this prove nothing
MISMATCH_MIN_CONF = 0.5      # and it has to be a confident transcript

EXIT_OK, EXIT_CRASH, EXIT_ENGINE, EXIT_USAGE = 0, 1, 2, 3


class EngineError(Exception):
    """The engine can't run at all."""


class JobError(Exception):
    """One song failed."""


# ---------------------------------------------------------------------------
# Output: events on the real stdout, everything else on stderr
# ---------------------------------------------------------------------------

class Events:
    """JSON lines on a private copy of stdout.

    ``isolate()`` moves the process's stdout (file descriptor 1 and, on
    Windows, the STD_OUTPUT_HANDLE) onto stderr, so prints, progress bars and
    native libraries can't corrupt the event stream; events go to a duplicate
    of the original stdout taken first.
    """

    def __init__(self, stream=None):
        self.stream = stream
        self.lock = threading.Lock()
        self.last = time.monotonic()

    @classmethod
    def isolate(cls) -> "Events":
        try:
            sys.stdout.flush()
        except Exception:
            pass
        try:
            fd = os.dup(1)
            os.dup2(2, 1)
            if WINDOWS:
                _set_std_handle()
            stream = os.fdopen(fd, "w", encoding="utf-8", newline="\n", buffering=1)
        except OSError:
            stream = sys.stdout
        sys.stdout = sys.stderr
        return cls(stream)

    def emit(self, event: str, **fields) -> None:
        obj = {"event": event}
        obj.update({k: v for k, v in fields.items() if v is not None})
        line = json.dumps(obj, ensure_ascii=True, separators=(",", ":"), allow_nan=False)
        with self.lock:
            self.stream.write(line + "\n")
            self.stream.flush()
            self.last = time.monotonic()

    def result(self, obj: dict) -> None:
        with self.lock:
            self.stream.write(json.dumps(obj, ensure_ascii=True, separators=(",", ":")) + "\n")
            self.stream.flush()


def _set_std_handle() -> None:
    try:
        import ctypes

        k32 = ctypes.windll.kernel32
        k32.GetStdHandle.restype = ctypes.c_void_p
        k32.SetStdHandle.argtypes = [ctypes.c_ulong, ctypes.c_void_p]
        STD_OUTPUT_HANDLE = ctypes.c_ulong(-11 & 0xFFFFFFFF)
        STD_ERROR_HANDLE = ctypes.c_ulong(-12 & 0xFFFFFFFF)
        k32.SetStdHandle(STD_OUTPUT_HANDLE, k32.GetStdHandle(STD_ERROR_HANDLE))
    except Exception:
        pass


def _setup_stderr() -> None:
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    except Exception:
        pass


def log(message: str) -> None:
    try:
        sys.stderr.write("[lyrics] %s\n" % message)
        sys.stderr.flush()
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Process environment
# ---------------------------------------------------------------------------

def prepare_environment(models_dir: str, create: bool = True) -> None:
    """Caches under the engine's models folder, few CPU threads, quiet libraries.

    Must run before torch/numpy/audio_separator/whisper are imported.
    """
    for key, sub in (("HF_HOME", "hf"), ("TORCH_HOME", "torch"), ("XDG_CACHE_HOME", "cache"),
                     ("NUMBA_CACHE_DIR", os.path.join("cache", "numba"))):
        path = os.path.join(models_dir, sub)
        os.environ[key] = path
        if create:
            try:
                os.makedirs(path, exist_ok=True)
            except OSError:
                pass
    # audio-separator lets this variable override model_file_dir; ours wins.
    os.environ.pop("AUDIO_SEPARATOR_MODEL_DIR", None)
    for key in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "NUMEXPR_NUM_THREADS",
                "NUMBA_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
        os.environ[key] = str(CPU_THREADS)
    os.environ.setdefault("TQDM_DISABLE", "1")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    if not WINDOWS:  # not supported on Windows, where it only prints a warning
        os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
    os.environ.setdefault("PYTHONWARNINGS", "ignore")


def lower_priority() -> None:
    """Let games and the player keep the CPU: BELOW_NORMAL on Windows, nice 10 elsewhere."""
    try:
        if WINDOWS:
            import ctypes

            BELOW_NORMAL_PRIORITY_CLASS = 0x00004000
            k32 = ctypes.windll.kernel32
            k32.GetCurrentProcess.restype = ctypes.c_void_p
            k32.SetPriorityClass.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
            k32.SetPriorityClass(k32.GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS)
        else:
            os.nice(10)
    except Exception as err:  # never a reason not to run
        log("could not lower the priority: %s" % err)


def limit_torch_threads() -> None:
    try:
        import torch

        torch.set_num_threads(CPU_THREADS)
        try:
            torch.set_num_interop_threads(min(2, CPU_THREADS))
        except RuntimeError:
            pass
    except Exception:
        pass


class Heartbeat:
    """Keeps the server's stall timer (45 min without a stdout line) from
    killing a worker that is busy for a long time: a first-run model download
    (several GB) or a song separated on the CPU.

    It only speaks while something visibly happens: the models folder grows
    (``download`` event with megabytes so far) or the process burns CPU time
    (``busy``). A worker that is truly stuck stays silent and still gets
    stopped. Both events are ignored by the server's queue.
    """

    def __init__(self, events: Events, models_dir: str, every: float = HEARTBEAT_SECONDS):
        self.events = events
        self.models_dir = models_dir
        self.every = every
        self.stop_flag = threading.Event()
        self.thread = threading.Thread(target=self._loop, name="heartbeat", daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.stop_flag.set()
        self.thread.join(timeout=2)

    def _size(self) -> int:
        total = 0
        for root, _dirs, files in os.walk(self.models_dir):
            for name in files:
                try:
                    total += os.path.getsize(os.path.join(root, name))
                except OSError:
                    pass
        return total

    def _loop(self) -> None:
        mark_time, mark_size, mark_cpu = self.events.last, self._size(), time.process_time()
        while not self.stop_flag.wait(min(10.0, self.every)):
            if self.events.last != mark_time:
                # something was reported: a new quiet window starts now
                mark_time, mark_size, mark_cpu = self.events.last, self._size(), time.process_time()
                continue
            if time.monotonic() - mark_time < self.every:
                continue
            size, cpu = self._size(), time.process_time()
            if size > mark_size + 1024 * 1024:
                self.events.emit("download", mb=int(size / (1024 * 1024)))
            elif cpu > mark_cpu + 1.0:
                self.events.emit("busy")
            # nothing moved: keep the window open, so slow progress still adds up


# ---------------------------------------------------------------------------
# Files
# ---------------------------------------------------------------------------

def write_json_atomic(path: str, obj) -> None:
    """Write next to the target, fsync, then rename over it.

    On Windows the rename can fail for a moment while the server reads the
    old file; it's retried for a few seconds.
    """
    folder = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(folder, exist_ok=True)
    tmp = os.path.join(folder, ".%s.%d.%d.tmp" % (os.path.basename(path), os.getpid(), threading.get_ident()))
    data = json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        for attempt in range(25):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:
                if attempt == 24:
                    raise
                time.sleep(0.2)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def clean_stale_work(work_dir: str) -> None:
    """Remove run folders left behind by workers that were killed long ago."""
    try:
        names = os.listdir(work_dir)
    except OSError:
        return
    now = time.time()
    for name in names:
        if not (name.startswith("run-") or name.startswith("selftest-")):
            continue
        path = os.path.join(work_dir, name)
        try:
            if now - os.path.getmtime(path) > STALE_WORK_SECONDS:
                shutil.rmtree(path, ignore_errors=True)
        except OSError:
            pass


def clean_partial_downloads(models_dir: str) -> None:
    """Drop half-finished model downloads of killed workers (each can be GBs).

    audio-separator downloads to ``<file>.<pid>.partial`` and renames when
    done; Whisper re-checks its file's SHA-256 by itself.
    """
    now = time.time()
    for root, _dirs, files in os.walk(models_dir):
        for name in files:
            if name.endswith(".partial"):
                path = os.path.join(root, name)
                try:
                    if now - os.path.getmtime(path) > 3 * 3600:
                        os.remove(path)
                except OSError:
                    pass


def remove(path) -> None:
    if path and os.path.exists(path):
        try:
            os.remove(path)
        except OSError:
            pass


def default_models_dir() -> str:
    return os.path.join(media.engine_home(), "models")


def default_work_dir() -> str:
    return os.path.join(media.engine_home(), "work")


# ---------------------------------------------------------------------------
# The real backend (models); tests swap in a fake with the same methods
# ---------------------------------------------------------------------------

class RealBackend:
    """audio-separator for the vocals, stable-ts/Whisper for the words."""

    def __init__(self, models_dir, work_dir, device, options, log, warn):
        self.models_dir = models_dir
        self.work_dir = work_dir
        self.device = device
        self.options = options or {}
        self.log = log
        self.warn = warn
        self.sep = None
        self.aligner = None
        self.ffmpeg = None

    # separation ---------------------------------------------------------------
    def load_separator(self):
        self.ffmpeg = media.ensure_ffmpeg_on_path(self.work_dir)
        if not self.ffmpeg:
            raise EngineError("ffmpeg was not found; reinstall the lyrics engine")
        try:
            import separate
            import torch  # noqa: F401
        except Exception as err:
            raise EngineError("The lyrics engine's Python packages are broken: %s" % _short(err)) from err
        limit_torch_threads()
        self.sep = separate.VocalSeparator(self.models_dir, self.work_dir, self.device,
                                           str(self.options.get("separator") or "bs_roformer"),
                                           log=self.log, warn=self.warn)
        try:
            self.sep.load()
        except separate.EngineError as err:
            raise EngineError(str(err)) from err

    def separate(self, audio_path, stem_path):
        import numpy as np

        import separate

        try:
            vocals = self.sep.separate(audio_path, self.ffmpeg)
        except media.MediaError as err:
            raise JobError(str(err)) from err
        except separate.JobError as err:
            raise JobError(str(err)) from err
        except separate.EngineError as err:
            raise EngineError(str(err)) from err
        np.save(stem_path, vocals, allow_pickle=False)
        return stem_path if stem_path.endswith(".npy") else stem_path + ".npy"

    def close_separator(self):
        if self.sep is not None:
            self._sep_name = self.sep.name
            self._sep_device = self.sep.device
            self.sep.close()
        self.sep = None
        import separate

        separate.free_gpu()

    _sep_name = None
    _sep_device = None

    @property
    def separator_name(self):
        return self.sep.name if self.sep is not None else self._sep_name

    # alignment ------------------------------------------------------------------
    def load_aligner(self):
        import align

        name = str(self.options.get("whisper") or "large-v3")
        self.aligner = align.WhisperAligner(self.models_dir, name, self.device,
                                            refine=bool(self.options.get("refine")),
                                            log=self.log, warn=self.warn)
        try:
            self.aligner.load()
        except align.EngineError as err:
            raise EngineError(str(err)) from err

    def load_audio(self, stem_path):
        return self.aligner.load_audio(stem_path)

    def duration(self, audio):
        return self.aligner.duration(audio)

    def detect_language(self, audio):
        return self.aligner.detect_language(audio)

    def normalize_language(self, value):
        import align

        return align.normalize_language(value)

    def align(self, audio, texts, language, start=None, end=None):
        return self.aligner.align(audio, texts, language, start, end)

    def transcribe(self, audio, language):
        return self.aligner.transcribe(audio, language)

    def close_aligner(self):
        if self.aligner is not None:
            self.aligner.close()
        self.aligner = None

    @property
    def whisper_name(self):
        return str(self.options.get("whisper") or "large-v3")

    def devices(self):
        return {
            "separator": self.sep.device if self.sep is not None else self._sep_device,
            "whisper": self.aligner.device if self.aligner is not None else None,
        }

    # selftest ---------------------------------------------------------------------
    def make_selftest_clip(self, folder, lines):
        return make_clip(folder, lines, self.work_dir)


def load_backend(models_dir, work_dir, device, options, warn):
    path = os.environ.get("JUSIC_LYRICS_BACKEND")
    if not path:
        return RealBackend(models_dir, work_dir, device, options, log, warn)
    spec = importlib.util.spec_from_file_location("jusic_lyrics_test_backend", path)
    if spec is None or spec.loader is None:
        raise EngineError("Could not load the backend %s" % path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.create(models_dir=models_dir, work_dir=work_dir, device=device, options=options,
                         log=log, warn=warn)


# ---------------------------------------------------------------------------
# One song's timing (after separation)
# ---------------------------------------------------------------------------

def pick_language(backend, job, audio):
    wanted = backend.normalize_language(job.get("language"))
    if wanted:
        return wanted
    try:
        code, prob = backend.detect_language(audio)
        log("%s: language %s (%.2f)" % (job["id"], code, prob))
        return code if prob >= 0.4 else "en"
    except Exception as err:  # noqa: BLE001
        if _is_engine_error(err):
            raise
        log("%s: language detection failed (%s); using English" % (job["id"], _short(err)))
        return "en"


def time_song(backend, job, audio, stage):
    """The record's lines and text source for one song.

    ``stage(name)`` reports progress. Returns (lines, text_source, info).
    """
    duration = backend.duration(audio) or job.get("duration")
    text = job.get("text") if isinstance(job.get("text"), str) else None
    language = pick_language(backend, job, audio)
    info = {"language": language}
    source = job.get("textSource") or "manual"

    if text and tp.parse_lyrics(text):
        stage("align")
        synced = job.get("synced") if isinstance(job.get("synced"), list) else None

        def align(texts, start=None, end=None):
            return backend.align(audio, texts, language, start, end)

        result = tp.time_text(text, synced, duration, align, log=lambda m: log("%s: %s" % (job["id"], m)))
        info.update(quality=round(result.quality, 2), anchors=result.anchors)
        lines = result.lines
        if result.quality < tp.QUALITY_MIN_SHARE and not result.anchors.get("used") and source != "manual":
            # Almost nothing aligned. Either the audio is hard, or this text
            # belongs to another song (or a different version): ask Whisper
            # what is actually sung and compare.
            stage("transcribe")
            segments = backend.transcribe(audio, language)
            heard, _ = tp.lines_from_transcription(segments, duration)
            similarity = tp.transcript_similarity(result.parsed, heard)
            conf = tp.overall_conf(heard) or 0.0
            info["similarity"] = round(similarity, 2)
            log("%s: lyrics quality %.2f, transcript similarity %.2f (%d words, conf %.2f)"
                % (job["id"], result.quality, similarity, tp.count_words(heard), conf))
            if tp.count_words(heard) >= MISMATCH_MIN_WORDS and similarity < MISMATCH_SIMILARITY \
                    and conf >= MISMATCH_MIN_CONF:
                info["note"] = "The lyrics text doesn't match the audio; using a transcription instead"
                return heard, "transcribed", info
        return lines, source, info

    stage("transcribe")
    segments = backend.transcribe(audio, language)
    lines, _ = tp.lines_from_transcription(segments, duration)
    if not lines:
        info["note"] = "No singing was found"
    return lines, "transcribed", info


# ---------------------------------------------------------------------------
# run
# ---------------------------------------------------------------------------

def read_jobs(path):
    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            data = json.load(f)
    except (OSError, ValueError) as err:
        raise EngineError("Could not read the jobs file: %s" % _short(err)) from err
    if not isinstance(data, dict) or not isinstance(data.get("jobs"), list):
        raise EngineError("The jobs file has no job list")
    options = data.get("options") if isinstance(data.get("options"), dict) else {}
    return data["jobs"], options


def run_batch(args, events: Events) -> int:
    models_dir = os.path.abspath(args.models or default_models_dir())
    work_root = os.path.abspath(args.work or default_work_dir())
    jobs, options = read_jobs(args.jobs)
    os.makedirs(models_dir, exist_ok=True)
    os.makedirs(work_root, exist_ok=True)
    clean_stale_work(work_root)
    clean_partial_downloads(models_dir)
    work_dir = os.path.join(work_root, "run-%d-%d" % (os.getpid(), int(time.time())))
    os.makedirs(work_dir, exist_ok=True)

    warn = lambda message: (log("warning: " + message), events.emit("warning", message=message))  # noqa: E731
    n = len(jobs)
    events.emit("start", n=n, pid=os.getpid())
    ok = failed = 0
    # (job, i, stem path, ms spent so far)
    ready = []

    def fail(job, message):
        nonlocal failed
        failed += 1
        events.emit("error", id=job.get("id"), message=str(message)[:500])

    try:
        todo = []
        for i, job in enumerate(jobs, 1):
            if not isinstance(job, dict) or not isinstance(job.get("id"), str) or not job.get("id"):
                log("skipping a job without an id")
                failed += 1
                continue
            if not job.get("out"):
                fail(job, "The job has no output path")
            elif not isinstance(job.get("audio"), str) or not os.path.isfile(job["audio"]):
                fail(job, "The audio file is missing")
            else:
                todo.append((job, i))
        if todo:
            backend = load_backend(models_dir, work_dir, args.device, options, warn)
            with Heartbeat(events, models_dir):
                events.emit("stage", stage="load-separator")
                backend.load_separator()
                for job, i in todo:
                    events.emit("stage", stage="separate", id=job["id"], i=i, n=n)
                    started = time.monotonic()
                    stem = os.path.join(work_dir, "stem-%d.npy" % i)
                    try:
                        stem = backend.separate(job["audio"], stem)
                        ready.append((job, i, stem, time.monotonic() - started))
                    except EngineError:
                        raise
                    except Exception as err:  # noqa: BLE001
                        if _is_engine_error(err):
                            raise
                        log("%s: separation failed:\n%s" % (job["id"], traceback.format_exc()))
                        fail(job, _job_message(err, "separating the vocals"))
                        remove(stem)
                separator_name = backend.separator_name
                backend.close_separator()

                if ready:
                    events.emit("stage", stage="load-whisper")
                    backend.load_aligner()
                for job, i, stem, spent in ready:
                    started = time.monotonic()
                    try:
                        audio = backend.load_audio(stem)
                        lines, source, info = time_song(
                            backend, job, audio,
                            lambda name, job=job, i=i: events.emit("stage", stage=name, id=job["id"], i=i, n=n))
                        events.emit("stage", stage="write", id=job["id"], i=i, n=n)
                        ms = int(round((spent + time.monotonic() - started) * 1000))
                        engine = {"separator": separator_name, "whisper": backend.whisper_name, "ms": ms,
                                  "language": info.get("language")}
                        devices = backend.devices() if hasattr(backend, "devices") else None
                        if devices:
                            engine["devices"] = devices
                        if info.get("note"):
                            engine["note"] = info["note"]
                        record = tp.build_record(job["id"], backend.duration(audio) or job.get("duration"),
                                                 source, lines, engine, time.time() * 1000)
                        problems = tp.check_record(record)
                        if problems:  # should never happen; finalize() guarantees these
                            log("%s: record check: %s" % (job["id"], "; ".join(problems[:5])))
                        write_json_atomic(job["out"], record)
                        ok += 1
                        events.emit("done", id=job["id"], timing="words", lines=len(lines), ms=ms,
                                    textSource=source, note=info.get("note"))
                    except EngineError:
                        raise
                    except Exception as err:  # noqa: BLE001
                        if _is_engine_error(err):
                            raise
                        log("%s: timing failed:\n%s" % (job["id"], traceback.format_exc()))
                        fail(job, _job_message(err, "timing the lyrics"))
                    finally:
                        audio = None
                        remove(stem)
                backend.close_aligner()
        events.emit("end", ok=ok, failed=failed)
        return EXIT_OK
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def _is_engine_error(err) -> bool:
    return isinstance(err, EngineError) or type(err).__name__ == "EngineError"


def _job_message(err, doing) -> str:
    if isinstance(err, JobError) or type(err).__name__ in ("JobError", "MediaError"):
        return str(err)
    return "Failed while %s: %s" % (doing, _short(err))


def _short(err) -> str:
    text = str(err).strip().splitlines()
    msg = text[-1] if text else ""
    return (type(err).__name__ + (": " + msg if msg else ""))[:300]


# ---------------------------------------------------------------------------
# check
# ---------------------------------------------------------------------------

DISTRIBUTIONS = ("torch", "torchaudio", "audio-separator", "stable-ts", "openai-whisper", "numpy",
                 "onnxruntime", "imageio-ffmpeg")
REQUIRED = ("torch", "audio-separator", "stable-ts", "openai-whisper", "numpy")


def check(args) -> dict:
    from importlib import metadata

    models_dir = os.path.abspath(args.models or default_models_dir())
    result = {
        "ok": True,
        "python": platform.python_version(),
        "torch": None,
        "cuda": False,
        "gpu": None,
        "vramGb": None,
        "versions": {},
        "models": {"separator": False, "whisper": False},
    }
    errors = []
    for name in DISTRIBUTIONS:
        try:
            result["versions"][name] = metadata.version(name)
        except metadata.PackageNotFoundError:
            result["versions"][name] = None
    missing = [name for name in REQUIRED if not result["versions"].get(name)]
    if missing:
        errors.append("Missing Python packages: " + ", ".join(missing))

    ffmpeg = media.find_ffmpeg()
    result["versions"]["ffmpeg"] = media.ffmpeg_version(ffmpeg)
    result["ffmpeg"] = ffmpeg
    if not ffmpeg:
        errors.append("ffmpeg was not found")

    try:
        import separate
        import align as align_mod

        sep_dir = os.path.join(models_dir, "separator")
        result["models"]["separator"] = os.path.isfile(os.path.join(sep_dir, separate.ROFORMER))
        result["models"]["whisper"] = os.path.isfile(os.path.join(models_dir, "whisper", align_mod.model_file("large-v3")))
    except Exception as err:  # noqa: BLE001
        errors.append("The engine's own files are broken: %s" % _short(err))

    if result["versions"].get("torch"):
        try:
            import torch

            result["torch"] = torch.__version__.split("+")[0]
            result["torchCuda"] = torch.version.cuda
            result["cuda"] = bool(torch.cuda.is_available())
            if result["cuda"]:
                props = torch.cuda.get_device_properties(0)
                result["gpu"] = props.name
                result["vramGb"] = round(props.total_memory / (1024 ** 3), 1)
                if float(result["vramGb"]).is_integer():
                    result["vramGb"] = int(result["vramGb"])
            elif torch.version.cuda is None:
                result["warning"] = "PyTorch has no CUDA support here; songs will be timed on the CPU (slow)"
            else:
                result["warning"] = "No usable NVIDIA GPU was found; songs will be timed on the CPU (slow)"
        except Exception as err:  # noqa: BLE001
            errors.append("PyTorch doesn't work: %s" % _short(err))

    if args.deep and not errors:
        # Import everything the run needs, without loading or downloading models.
        for module in ("numpy", "scipy.signal", "audio_separator.separator", "whisper", "stable_whisper"):
            try:
                importlib.import_module(module)
            except Exception as err:  # noqa: BLE001
                errors.append("Could not import %s: %s" % (module, _short(err)))

    if errors:
        result["ok"] = False
        result["error"] = "; ".join(errors)
    return result


# ---------------------------------------------------------------------------
# selftest
# ---------------------------------------------------------------------------

# Made up for the test clip.
SELFTEST_LINES = [
    "Testing one two three, the engine is awake",
    "Lights on the screen and the bass on the floor",
    "We keep it moving, we keep it real",
    "One more line and the test is done",
]


def _hidden_run(cmd, timeout=180, **kw):
    import subprocess

    return subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          timeout=timeout, creationflags=media.NO_WINDOW, **kw)


def _speak(folder, lines):
    """Spoken lines as a WAV file (Windows speech, else espeak), or None."""
    wav = os.path.join(folder, "speech.wav")
    if WINDOWS:
        text_file = os.path.join(folder, "lines.txt")
        with open(text_file, "w", encoding="utf-8") as f:
            f.write("\n".join(lines))
        script = (
            "$ErrorActionPreference='Stop';"
            "Add-Type -AssemblyName System.Speech;"
            "$s=New-Object System.Speech.Synthesis.SpeechSynthesizer;"
            "$p=New-Object System.Speech.Synthesis.PromptBuilder;"
            "$p.AppendBreak([TimeSpan]::FromMilliseconds(2500));"
            "foreach($l in [IO.File]::ReadAllLines($env:JUSIC_SELFTEST_TEXT,[Text.Encoding]::UTF8))"
            "{$p.AppendText($l);$p.AppendBreak([TimeSpan]::FromMilliseconds(1500))};"
            "$s.SetOutputToWaveFile($env:JUSIC_SELFTEST_WAV);$s.Speak($p);$s.Dispose()"
        )
        env = dict(os.environ, JUSIC_SELFTEST_TEXT=text_file, JUSIC_SELFTEST_WAV=wav)
        try:
            proc = _hidden_run(["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                                "-Command", script], env=env)
            if proc.returncode == 0 and os.path.isfile(wav) and os.path.getsize(wav) > 1000:
                return wav
            log("speech synthesis failed: %s" % proc.stderr.decode("utf-8", "replace")[-300:])
        except Exception as err:  # noqa: BLE001
            log("speech synthesis failed: %s" % err)
        return None
    for exe in ("espeak-ng", "espeak"):
        path = shutil.which(exe)
        if not path:
            continue
        try:
            text = " ... ".join(lines)
            proc = _hidden_run([path, "-w", wav, "-s", "150", text])
            if proc.returncode == 0 and os.path.isfile(wav):
                return wav
        except Exception:  # noqa: BLE001
            pass
    return None


def make_clip(folder, lines, work_dir):
    """A short test song: spoken lines over a simple kick-drum beat.

    Returns (path, has_speech). Without a speech synthesizer it's the beat
    alone, which still runs every stage of the pipeline.
    """
    ffmpeg = media.ensure_ffmpeg_on_path(work_dir)
    if not ffmpeg:
        raise EngineError("ffmpeg was not found; reinstall the lyrics engine")
    speech = _speak(folder, lines)
    out = os.path.join(folder, "selftest clip.wav")
    beat = "aevalsrc='0.5*sin(2*PI*55*t)*exp(-10*mod(t,0.5))|0.5*sin(2*PI*55*t)*exp(-10*mod(t,0.5))':s=44100:d=%d"
    if speech:
        cmd = [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", speech,
               "-f", "lavfi", "-i", beat % 40,
               "-filter_complex", "[0:a]aresample=44100,pan=stereo|c0=c0|c1=c0,apad=pad_dur=3[v];"
                                  "[v][1:a]amix=inputs=2:duration=first:weights='1 0.35'[m]",
               "-map", "[m]", "-ar", "44100", out]
    else:
        cmd = [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", beat % 20,
               "-ar", "44100", out]
    proc = _hidden_run(cmd)
    if proc.returncode != 0:
        raise EngineError("Could not make the test clip: %s" % proc.stderr.decode("utf-8", "replace")[-300:])
    return out, bool(speech)


def selftest(args, events: Events) -> dict:
    models_dir = os.path.abspath(args.models or default_models_dir())
    work_root = os.path.abspath(args.work or default_work_dir())
    os.makedirs(models_dir, exist_ok=True)
    os.makedirs(work_root, exist_ok=True)
    clean_partial_downloads(models_dir)
    folder = os.path.join(work_root, "selftest-%d" % os.getpid())
    os.makedirs(folder, exist_ok=True)
    started = time.monotonic()
    result = {"ok": False}
    try:
        warn = lambda message: (log("warning: " + message), events.emit("warning", message=message))  # noqa: E731
        backend = load_backend(models_dir, folder, args.device, {}, warn)
        clip, speech = backend.make_selftest_clip(folder, SELFTEST_LINES)
        job = {"id": "selftest", "audio": clip, "out": os.path.join(folder, "selftest.json"),
               "text": "\n".join(SELFTEST_LINES), "synced": None, "textSource": "manual",
               "language": "en", "duration": None}
        with Heartbeat(events, models_dir):
            events.emit("stage", stage="load-separator")
            backend.load_separator()
            events.emit("stage", stage="separate", id="selftest", i=1, n=1)
            stem = backend.separate(clip, os.path.join(folder, "stem.npy"))
            separator_name = backend.separator_name
            backend.close_separator()
            events.emit("stage", stage="load-whisper")
            backend.load_aligner()
            audio = backend.load_audio(stem)
            lines, source, info = time_song(
                backend, job, audio, lambda name: events.emit("stage", stage=name, id="selftest", i=1, n=1))
            devices = backend.devices() if hasattr(backend, "devices") else None
            backend.close_aligner()
        timed = [ln for ln in lines if ln.get("words")]
        result = {
            "ok": True,
            "speech": speech,
            "lines": len(lines),
            "linesWithWords": len(timed),
            "words": tp.count_words(lines),
            "conf": tp.overall_conf(lines),
            "quality": info.get("quality"),
            "language": info.get("language"),
            "separator": separator_name,
            "whisper": backend.whisper_name,
            "devices": devices,
            "problems": tp.check_record({"lines": lines}),
            "firstLine": ({"t": timed[0]["t"], "text": timed[0]["text"]} if timed else None),
        }
        if result["problems"]:
            result["ok"] = False
            result["error"] = "The timing failed its own checks"
        elif speech and len(timed) < len(SELFTEST_LINES) / 2:
            result["ok"] = False
            result["error"] = "Only %d of %d test lines could be timed" % (len(timed), len(SELFTEST_LINES))
        elif not speech:
            result["note"] = "No speech synthesizer was found, so the clip had no words; the pipeline ran"
    except Exception as err:  # noqa: BLE001
        log(traceback.format_exc())
        result = {"ok": False, "error": _short(err) if not _is_engine_error(err) else str(err)}
    finally:
        shutil.rmtree(folder, ignore_errors=True)
    result["ms"] = int((time.monotonic() - started) * 1000)
    return result


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

def parse_args(argv):
    parser = argparse.ArgumentParser(prog="worker.py", description="Jusic lyrics engine")
    sub = parser.add_subparsers(dest="command")
    p = sub.add_parser("check", help="report what is installed (fast, never downloads)")
    p.add_argument("--models")
    p.add_argument("--deep", action="store_true", help="also import every library the run needs")
    p = sub.add_parser("run", help="time a batch of songs")
    p.add_argument("--jobs", required=True)
    p.add_argument("--models")
    p.add_argument("--work")
    p.add_argument("--device", choices=("auto", "cuda", "cpu"), default=None)
    p = sub.add_parser("selftest", help="run the whole pipeline on a generated clip")
    p.add_argument("--models")
    p.add_argument("--work")
    p.add_argument("--device", choices=("auto", "cuda", "cpu"), default=None)
    args = parser.parse_args(argv)
    if getattr(args, "device", None) is None and args.command in ("run", "selftest"):
        env = (os.environ.get("JUSIC_LYRICS_DEVICE") or "auto").lower()
        args.device = env if env in ("auto", "cuda", "cpu") else "auto"
    return parser, args


def main(argv=None) -> int:
    _setup_stderr()
    events = Events.isolate()
    try:
        parser, args = parse_args(sys.argv[1:] if argv is None else argv)
    except SystemExit as err:  # argparse printed its message to stderr (stdout is stderr now)
        return EXIT_USAGE if err.code else EXIT_OK
    if not args.command:
        parser.print_help(sys.stderr)
        return EXIT_USAGE
    models_dir = os.path.abspath(getattr(args, "models", None) or default_models_dir())
    try:
        if args.command == "check":
            prepare_environment(models_dir, create=False)
            result = check(args)
            events.result(result)
            return EXIT_OK if result["ok"] else EXIT_CRASH
        prepare_environment(models_dir)
        lower_priority()
        if args.command == "run":
            return run_batch(args, events)
        result = selftest(args, events)
        events.result(result)
        if not result.get("ok"):
            sys.stderr.write("SelftestError: %s\n" % result.get("error", "failed"))
        return EXIT_OK if result.get("ok") else EXIT_CRASH
    except KeyboardInterrupt:
        sys.stderr.write("KeyboardInterrupt: stopped\n")
        return 130
    except Exception as err:  # noqa: BLE001
        if _is_engine_error(err):
            log(traceback.format_exc())
            sys.stderr.write("EngineError: %s\n" % err)
            return EXIT_ENGINE
        traceback.print_exc()
        return EXIT_CRASH
    finally:
        try:
            sys.stderr.flush()
        except Exception:
            pass


if __name__ == "__main__":
    code = main()
    try:
        sys.stdout.flush()
    except Exception:
        pass
    sys.exit(code)
