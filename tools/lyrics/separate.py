"""Vocal separation with audio-separator (BS-RoFormer, Demucs as fallback).

Imported only by the worker's real backend; torch and audio_separator are
imported inside the functions that need them.

Memory plan (8 GB cards)
------------------------
The separator is loaded once per batch, every song in the batch is
separated, then it is freed before Whisper is loaded, so the two models never
share the GPU. When the GPU runs out of memory, the separator steps down a
ladder and retries the same song; a step down holds for the rest of the batch:

1. BS-RoFormer (ep 317, SDR 12.98) on CUDA, native fp16, the model's own
   chunk size. audio-separator keeps RoFormer's overlap-add buffers on the CPU
   for CUDA, so VRAM use doesn't grow with song length.
2. The same model with smaller chunks (``segment_size`` 256): less VRAM,
   slightly worse separation at chunk edges.
3. htdemucs_ft on CUDA (one shift): a different, lighter architecture.
4. htdemucs on the CPU, with a warning. The single model, not the 4-model
   ``_ft`` bag, because the bag takes several times as long on a CPU.

The separated vocals are only used for alignment, so they're kept as 16 kHz
mono float32 (what Whisper wants), never written as audio files.
"""

from __future__ import annotations

import gc
import logging
import os
from typing import Callable, List, Optional

import media

ROFORMER = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"
DEMUCS_FT = "htdemucs_ft.yaml"
DEMUCS = "htdemucs.yaml"
MIX_RATE = 44100


class EngineError(Exception):
    """The engine can't run at all (fatal for the whole batch)."""


class JobError(Exception):
    """One song failed; the batch goes on."""


def is_oom(err: BaseException) -> bool:
    """True for GPU (and CUDA library) out-of-memory errors."""
    try:
        import torch

        if isinstance(err, torch.cuda.OutOfMemoryError):
            return True
    except Exception:
        pass
    text = str(err).lower()
    return ("out of memory" in text and "cuda" in text) or "cuda out of memory" in text \
        or "cublas_status_alloc_failed" in text or "cudnn_status_alloc_failed" in text \
        or "cudnn_status_not_enough_workspace" in text or (type(err).__name__ == "OutOfMemoryError")


def free_gpu() -> None:
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.synchronize()
            torch.cuda.empty_cache()
            torch.cuda.ipc_collect()
    except Exception:
        pass


def cuda_available() -> bool:
    try:
        import torch

        return bool(torch.cuda.is_available())
    except Exception:
        return False


def ladder(device: str, prefer: str = "bs_roformer") -> List[dict]:
    """The separation settings to try, best first (see the module docstring)."""
    gpu = [
        {"name": "bs_roformer", "model": ROFORMER, "device": "cuda", "fp16": True,
         "mdxc": {"segment_size": 256, "override_model_segment_size": False, "batch_size": 1, "overlap": 4}},
        {"name": "bs_roformer", "model": ROFORMER, "device": "cuda", "fp16": True,
         "mdxc": {"segment_size": 256, "override_model_segment_size": True, "batch_size": 1, "overlap": 4}},
        {"name": "htdemucs_ft", "model": DEMUCS_FT, "device": "cuda", "fp16": False,
         "demucs": {"segment_size": "Default", "shifts": 1, "overlap": 0.25, "segments_enabled": True}},
    ]
    cpu = [
        {"name": "htdemucs", "model": DEMUCS, "device": "cpu", "fp16": False,
         "demucs": {"segment_size": "Default", "shifts": 1, "overlap": 0.25, "segments_enabled": True}},
    ]
    steps = gpu + cpu if device == "cuda" else cpu
    if prefer and prefer.lower() in ("htdemucs_ft", "demucs", "htdemucs"):
        steps = [s for s in steps if not s["name"].startswith("bs_roformer")]
    return steps


def _model_files(model_dir: str, model: str) -> List[str]:
    base = os.path.splitext(model)[0]
    out = []
    try:
        for name in os.listdir(model_dir):
            if name == model or (name.startswith(base) and name.endswith((".ckpt", ".yaml"))):
                out.append(os.path.join(model_dir, name))
    except OSError:
        pass
    return out


class VocalSeparator:
    """Loads one separator for a batch and separates songs to 16 kHz mono vocals."""

    def __init__(self, models_dir: str, work_dir: str, device: str = "auto", prefer: str = "bs_roformer",
                 log: Callable[[str], None] = print, warn: Callable[[str], None] = print):
        self.model_dir = os.path.join(models_dir, "separator")
        self.work_dir = work_dir
        self.log = log
        self.warn = warn
        want_cuda = device in ("auto", "cuda")
        has_cuda = want_cuda and cuda_available()
        if device == "cuda" and not has_cuda:
            warn("CUDA was asked for but isn't available; separating on the CPU (slow)")
        self.steps = ladder("cuda" if has_cuda else "cpu", prefer)
        self.step = 0
        self.sep = None
        self.healed = set()

    # -- loading ---------------------------------------------------------------

    @property
    def current(self) -> dict:
        return self.steps[min(self.step, len(self.steps) - 1)]

    @property
    def name(self) -> str:
        return self.current["name"]

    @property
    def device(self) -> str:
        return self.current["device"]

    def _make(self, step: dict):
        from audio_separator.separator import Separator

        os.makedirs(self.model_dir, exist_ok=True)
        os.makedirs(self.work_dir, exist_ok=True)
        kwargs = dict(
            log_level=logging.WARNING,
            model_file_dir=self.model_dir,
            output_dir=self.work_dir,
            output_single_stem="Vocals",
            sample_rate=MIX_RATE,
            use_native_fp16=bool(step.get("fp16")) and step["device"] == "cuda",
        )
        if "mdxc" in step:
            kwargs["mdxc_params"] = dict(step["mdxc"], pitch_shift=0)
        if "demucs" in step:
            kwargs["demucs_params"] = dict(step["demucs"])
        sep = Separator(**kwargs)
        if step["device"] == "cpu":
            # Separator picks CUDA by itself whenever torch sees a GPU; this
            # forces the CPU for the last step of the ladder (set before
            # load_model, which hands the device to the model).
            sep.torch_device = sep.torch_device_cpu
            sep.onnx_execution_provider = ["CPUExecutionProvider"]
        try:
            sep.load_model(model_filename=step["model"])
        except SystemExit as err:
            # audio-separator calls sys.exit(1) when a checkpoint won't load
            raise RuntimeError("the separation model file could not be loaded (corrupt or incomplete?)") from err
        return sep

    def load(self) -> None:
        """Load the first step of the ladder that works. EngineError when none does."""
        last = None
        while self.step < len(self.steps):
            step = self.steps[self.step]
            try:
                self.log("loading separator %s on %s" % (step["model"], step["device"]))
                self.sep = self._make(step)
                return
            except Exception as err:  # noqa: BLE001 - every failure moves down the ladder
                last = err
                self.sep = None
                free_gpu()
                if is_oom(err):
                    self.log("separator %s: out of GPU memory while loading" % step["model"])
                    self._next(oom=True)
                    continue
                if step["model"] not in self.healed and _model_files(self.model_dir, step["model"]):
                    # A download that was cut off leaves a file that never
                    # loads; remove it once so it's fetched again.
                    self.healed.add(step["model"])
                    self.warn("the separation model %s didn't load (%s); downloading it again"
                              % (step["model"], _short(err)))
                    for path in _model_files(self.model_dir, step["model"]):
                        try:
                            os.remove(path)
                        except OSError:
                            pass
                    continue
                self.log("separator %s failed to load: %s" % (step["model"], _short(err)))
                self._next(oom=False)
        raise EngineError("Could not load a vocal separation model: %s" % _short(last))

    def _next(self, oom: bool) -> None:
        """Step down the ladder. A model that failed for another reason than
        memory is skipped altogether (smaller chunks won't fix a bad file)."""
        before = self.current
        self.step += 1
        if not oom:
            while self.step < len(self.steps) and self.steps[self.step]["model"] == before["model"]:
                self.step += 1
        if self.step >= len(self.steps):
            return
        after = self.current
        why = "the GPU ran out of memory" if oom else "%s didn't load" % before["name"]
        if after["device"] == "cpu" and before["device"] != "cpu":
            self.warn("%s; separating vocals on the CPU from now on (much slower)" % why)
        else:
            how = "smaller chunks" if after["name"] == before["name"] else "a lighter model"
            self.warn("%s; separating with %s (%s) instead" % (why, after["name"], how))

    def _downgrade(self) -> None:
        self.close()
        self._next(oom=True)
        self.load()

    # -- separating -------------------------------------------------------------

    def separate(self, audio_path: str, ffmpeg: Optional[str] = None):
        """Vocals of one song as a 16 kHz mono float32 numpy array."""
        mix = media.decode(audio_path, MIX_RATE, 2, ffmpeg=ffmpeg)
        while True:
            if self.sep is None:
                self.load()
            try:
                stems = self._run(mix, audio_path)
                break
            except Exception as err:  # noqa: BLE001
                if is_oom(err) and self.step + 1 < len(self.steps):
                    self.log("out of GPU memory separating %s" % os.path.basename(audio_path))
                    self._downgrade()
                    continue
                if is_oom(err):
                    raise JobError("Out of memory while separating the vocals") from err
                raise
        vocals = _pick_vocals(stems)
        del stems, mix
        return media.to_mono_16k(vocals, MIX_RATE)

    def _run(self, mix, audio_path: str):
        sep = self.sep
        try:
            if hasattr(sep, "separate_numpy"):
                return sep.separate_numpy(mix, MIX_RATE)
            return self._run_files(audio_path)
        finally:
            free_gpu()

    def _run_files(self, audio_path: str):
        """For audio-separator versions without separate_numpy: write the stem, read it back."""
        import numpy as np

        base = "vocals-%d" % os.getpid()
        names = self.sep.separate(audio_path, {"Vocals": base})
        path = None
        for name in names or []:
            full = name if os.path.isabs(name) else os.path.join(self.work_dir, name)
            if os.path.basename(full).startswith(base):
                path = full
        if not path:
            raise JobError("The separator wrote no vocals")
        try:
            stereo = media.decode(path, MIX_RATE, 2)
        finally:
            try:
                os.remove(path)
            except OSError:
                pass
        return {"Vocals": np.asarray(stereo, dtype="float32")}

    def close(self) -> None:
        self.sep = None
        free_gpu()


def _pick_vocals(stems):
    if not isinstance(stems, dict) or not stems:
        raise JobError("The separator returned no vocals")
    for key, value in stems.items():
        if str(key).lower() == "vocals":
            return value
    if len(stems) == 1:
        return next(iter(stems.values()))
    raise JobError("The separator returned no vocals stem (got %s)" % ", ".join(map(str, stems)))


def _short(err) -> str:
    if err is None:
        return "unknown error"
    text = str(err).strip().splitlines()
    msg = text[-1] if text else ""
    return (type(err).__name__ + (": " + msg if msg else ""))[:300]
