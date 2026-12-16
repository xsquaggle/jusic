"""Word alignment and transcription with stable-ts on Whisper large-v3.

Imported only by the worker's real backend; torch, whisper and stable_whisper
are imported inside methods.

Precision and memory
--------------------
Whisper checkpoints are stored in fp16, so on CUDA the model runs with fp16
weights (3.1 GB for large-v3 instead of 6.2 GB): every Linear and Conv layer
is fp16, LayerNorms stay fp32 (Whisper's LayerNorm runs in fp32 and would
fail with fp16 weights). Alignment runs under ``torch.autocast`` so its fp32
mel input is computed in fp16 too; if autocast ever fails, the call is
repeated without it, which is still correct because Whisper's layers cast
their weights to the input's dtype. The model is loaded on the CPU first and
moved to the GPU already halved, so the GPU never holds an fp32 copy. When
the GPU runs out of memory anyway, the model moves to the CPU (fp32) for the
rest of the batch, with a warning.

Alignment parameters for sung rap (``ALIGN_OPTIONS``)
-----------------------------------------------------
* ``original_split=True``: one segment per lyric line, each padded with
  ``gap_padding`` (" ...") so a line's first word isn't pulled early into the
  beat before it, and lines map back to ours one to one.
* ``token_step=250`` (default 100, max 442): fast verses carry 150-250
  tokens per 30 s window. With 100, a dense window needs several passes and
  every seam between passes is a place where words drift.
* ``max_word_dur=4.0`` (default 3.0), ``word_dur_factor=2.0``: sung words
  and held notes are longer than spoken ones; 4 s matches the longest word
  the view will show (textproc.WORD_MAX). Longer words get re-aligned.
* ``nonspeech_skip=5.0``: skip instrumental breaks of 5 s or more. This is
  reliable because we align the separated vocals, not the mix.
* ``suppress_silence=True``, ``vad=False``: silence detection from the
  waveform works well on a clean vocal stem; Silero VAD is tuned for speech
  and would need a model download from the internet at run time.
* ``fast_mode=False``: slower, more careful re-alignment of suspicious words.
* ``remove_instant_words=False``, ``failure_threshold=None``: words the
  aligner couldn't place come back with zero length and textproc treats them
  as untimed; textproc, not stable-ts, decides whether a line is trustworthy.
* ``verbose=None``: no console output at all (stdout is the event stream).

Transcription (no lyrics text, or text that doesn't match): language from
the vocals, ``condition_on_previous_text=False`` (stops one misheard hook
from repeating through the rest of the song), fp16 on CUDA, the same silence
handling.
"""

from __future__ import annotations

import contextlib
import gc
from typing import Callable, List, Optional, Sequence

from separate import EngineError, JobError, is_oom

SAMPLE_RATE = 16000

ALIGN_OPTIONS = dict(
    original_split=True,
    token_step=250,
    word_dur_factor=2.0,
    max_word_dur=4.0,
    nonspeech_skip=5.0,
    fast_mode=False,
    remove_instant_words=False,
    failure_threshold=None,
    suppress_silence=True,
    vad=False,
    verbose=None,
)

TRANSCRIBE_OPTIONS = dict(
    condition_on_previous_text=False,
    word_timestamps=True,
    suppress_silence=True,
    vad=False,
    verbose=None,
)

MODEL_FILES = {"large": "large-v3.pt", "turbo": "large-v3-turbo.pt"}


def model_file(name: str) -> str:
    """File name openai-whisper downloads a model to."""
    return MODEL_FILES.get(name, name + ".pt")


def normalize_language(value: Optional[str]) -> Optional[str]:
    """'en', 'EN', 'english', 'en-US' -> 'en'; unknown -> None."""
    if not value:
        return None
    try:
        from whisper.tokenizer import LANGUAGES, TO_LANGUAGE_CODE
    except Exception:  # pragma: no cover - whisper is installed with stable-ts
        return str(value).strip().lower()[:2] or None
    v = str(value).strip().lower().replace("_", "-")
    if v in LANGUAGES:
        return v
    if v.split("-")[0] in LANGUAGES:
        return v.split("-")[0]
    return TO_LANGUAGE_CODE.get(v)


def vocal_window(audio, seconds: float = 30.0) -> int:
    """Start sample of the ``seconds`` window with the most vocal energy."""
    import numpy as np

    n = int(seconds * SAMPLE_RATE)
    if len(audio) <= n:
        return 0
    hop = SAMPLE_RATE  # one-second blocks
    blocks = len(audio) // hop
    energy = np.square(audio[: blocks * hop].astype(np.float64)).reshape(blocks, hop).sum(axis=1)
    width = int(seconds)
    sums = np.convolve(energy, np.ones(width), mode="valid")
    return int(np.argmax(sums)) * hop


class WhisperAligner:
    def __init__(self, models_dir: str, name: str = "large-v3", device: str = "auto",
                 refine: bool = False, log: Callable[[str], None] = print,
                 warn: Callable[[str], None] = print):
        import os

        self.download_root = os.path.join(models_dir, "whisper")
        self.name = name or "large-v3"
        self.want = device
        self.refine = refine
        self.log = log
        self.warn = warn
        self.model = None
        self.device = "cpu"

    # -- loading -------------------------------------------------------------------

    def load(self) -> None:
        import os

        import torch
        import stable_whisper

        os.makedirs(self.download_root, exist_ok=True)
        use_cuda = self.want in ("auto", "cuda") and torch.cuda.is_available()
        if self.want == "cuda" and not use_cuda:
            self.warn("CUDA was asked for but isn't available; aligning on the CPU (slow)")
        try:
            # Always to the CPU first: the download (first run) and the fp32
            # state dict stay in host memory; only the halved model goes to the GPU.
            model = stable_whisper.load_model(self.name, device="cpu", download_root=self.download_root)
        except Exception as err:
            raise EngineError("Could not load the Whisper %s model: %s" % (self.name, _short(err))) from err
        model.requires_grad_(False)
        model.eval()
        self.model = model
        if use_cuda:
            try:
                self._to_cuda()
                return
            except Exception as err:  # noqa: BLE001
                if not is_oom(err):
                    raise EngineError("Could not move Whisper to the GPU: %s" % _short(err)) from err
                self.warn("not enough GPU memory for Whisper; aligning on the CPU (much slower)")
                self._to_cpu()
        else:
            self._to_cpu()

    def _to_cuda(self) -> None:
        import torch

        model = self.model
        model.half()
        for module in model.modules():
            if isinstance(module, torch.nn.LayerNorm):
                module.float()
        model.to("cuda")
        self.device = "cuda"

    def _to_cpu(self) -> None:
        model = self.model
        model.to("cpu")
        model.float()
        self.device = "cpu"
        _free()

    def _fallback_to_cpu(self) -> None:
        self.warn("the GPU ran out of memory in Whisper; aligning on the CPU from now on (much slower)")
        self._to_cpu()

    def close(self) -> None:
        self.model = None
        _free()

    # -- running -----------------------------------------------------------------------

    @contextlib.contextmanager
    def _precision(self, autocast: bool):
        import torch

        with torch.no_grad():
            if autocast and self.device == "cuda":
                with torch.autocast(device_type="cuda", dtype=torch.float16):
                    yield
            else:
                yield

    def _call(self, fn, *, autocast: bool = True):
        """Run fn() with the right precision; handle OOM by moving to the CPU."""
        try:
            try:
                with self._precision(autocast):
                    return fn()
            except Exception as err:  # noqa: BLE001
                if self.device != "cuda" or is_oom(err) or not autocast:
                    raise
                # a dtype problem under autocast: same call in the model's own precision
                self.log("retrying without autocast: %s" % _short(err))
                with self._precision(False):
                    return fn()
        except Exception as err:  # noqa: BLE001
            if self.device == "cuda" and is_oom(err):
                _free()
                self._fallback_to_cpu()
                with self._precision(False):
                    return fn()
            raise

    def load_audio(self, path: str):
        import numpy as np

        return np.load(path, allow_pickle=False)

    @staticmethod
    def duration(audio) -> float:
        return len(audio) / SAMPLE_RATE

    def detect_language(self, audio) -> tuple:
        """(code, probability) from the 30 s of the vocals with the most singing."""
        import torch
        import whisper
        from whisper.decoding import detect_language

        start = vocal_window(audio)
        chunk = torch.from_numpy(audio[start:start + 30 * SAMPLE_RATE].copy())
        mel = whisper.log_mel_spectrogram(whisper.pad_or_trim(chunk), n_mels=self.model.dims.n_mels)

        def run():
            dtype = torch.float16 if self.device == "cuda" else torch.float32
            _, probs = detect_language(self.model, mel.to(self.model.device, dtype=dtype))
            return probs

        probs = self._call(run, autocast=False)
        probs = probs[0] if isinstance(probs, list) else probs
        code = max(probs, key=probs.get)
        return code, float(probs[code])

    def align(self, audio, texts: Sequence[str], language: str, start: Optional[float] = None,
              end: Optional[float] = None) -> List[dict]:
        """Align lines of text to the vocals; word dicts in song time."""
        offset = 0.0
        clip = audio
        if start is not None or end is not None:
            a = max(0, int((start or 0.0) * SAMPLE_RATE))
            b = len(audio) if end is None else min(len(audio), int(end * SAMPLE_RATE))
            if b - a < SAMPLE_RATE // 2:
                return []
            clip = audio[a:b]
            offset = a / SAMPLE_RATE
        text = "\n".join(t for t in texts if t and t.strip())
        if not text:
            return []

        def run():
            result = self.model.align(clip, text, language=language, **ALIGN_OPTIONS)
            if result is not None and self.refine:
                self.model.refine(clip, result, inplace=True, verbose=None)
            return result

        result = self._call(run)
        return _words(result, offset)

    def transcribe(self, audio, language: Optional[str]) -> List[dict]:
        def run():
            return self.model.transcribe(audio, language=language, fp16=self.device == "cuda",
                                         **TRANSCRIBE_OPTIONS)

        result = self._call(run, autocast=False)
        out = []
        for seg in getattr(result, "segments", None) or []:
            words = _segment_words(seg, 0.0)
            if words:
                out.append({"words": words, "text": getattr(seg, "text", "")})
        return out


def _segment_words(seg, offset: float) -> List[dict]:
    out = []
    for w in getattr(seg, "words", None) or []:
        out.append({
            "word": getattr(w, "word", ""),
            "start": None if getattr(w, "start", None) is None else float(w.start) + offset,
            "end": None if getattr(w, "end", None) is None else float(w.end) + offset,
            "probability": float(getattr(w, "probability", 0.0) or 0.0),
        })
    return out


def _words(result, offset: float) -> List[dict]:
    if result is None:
        return []
    out = []
    for seg in getattr(result, "segments", None) or []:
        out.extend(_segment_words(seg, offset))
    return out


def _free() -> None:
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def _short(err) -> str:
    text = str(err).strip().splitlines()
    msg = text[-1] if text else ""
    return (type(err).__name__ + (": " + msg if msg else ""))[:300]


__all__ = ["WhisperAligner", "ALIGN_OPTIONS", "TRANSCRIBE_OPTIONS", "normalize_language", "model_file",
           "vocal_window", "JobError"]
