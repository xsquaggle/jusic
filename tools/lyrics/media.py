"""Audio input for the lyrics engine: finding ffmpeg and decoding with it.

Standard library only at import time; numpy is imported where arrays are
made. ffmpeg comes from the engine's own venv (setup copies the binary from
the imageio-ffmpeg wheel to ``<home>/venv/ffmpeg/ffmpeg.exe``), so nothing
has to be installed system-wide. audio-separator also calls a plain
``ffmpeg`` on PATH, which is why ``ensure_ffmpeg_on_path`` puts that folder
first on PATH for this process and its children.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from typing import List, Optional

WINDOWS = os.name == "nt"
EXE = "ffmpeg.exe" if WINDOWS else "ffmpeg"
# ffmpeg must never open a console window next to the player.
NO_WINDOW = 0x08000000 if WINDOWS else 0  # CREATE_NO_WINDOW


class MediaError(Exception):
    """The audio could not be read."""


def engine_home() -> str:
    """Where the engine keeps its venv, models and work files."""
    env = os.environ.get("JUSIC_LYRICS_HOME")
    if env:
        return os.path.abspath(env)
    if WINDOWS:
        base = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Local")
        return os.path.join(base, "jusic", "lyrics")
    return os.path.join(os.path.expanduser("~"), ".local", "share", "jusic", "lyrics")


def _candidates() -> List[str]:
    out = []
    env = os.environ.get("JUSIC_FFMPEG")
    if env:
        out.append(env)
    out.append(os.path.join(engine_home(), "venv", "ffmpeg", EXE))
    # the interpreter's own venv, when the server points "lyricsPython" elsewhere
    out.append(os.path.join(sys.prefix, "ffmpeg", EXE))
    return out


def find_ffmpeg() -> Optional[str]:
    """Path of a usable ffmpeg, or None. Never downloads anything."""
    for path in _candidates():
        if path and os.path.isfile(path):
            return path
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:  # the wheel ships the binary; get_ffmpeg_exe() only looks it up
        import imageio_ffmpeg  # type: ignore

        path = imageio_ffmpeg.get_ffmpeg_exe()
        if path and os.path.isfile(path):
            return path
    except Exception:
        pass
    return None


def ensure_ffmpeg_on_path(work_dir: Optional[str] = None) -> Optional[str]:
    """Make ``ffmpeg`` callable by name (audio-separator needs that).

    Returns the ffmpeg path, or None when there is none. When the binary we
    found isn't named ffmpeg (the imageio-ffmpeg wheel names it after its
    version), it's copied once to ``<work_dir>/ffmpeg/``.
    """
    path = find_ffmpeg()
    if not path:
        return None
    folder = os.path.dirname(os.path.abspath(path))
    if os.path.basename(path).lower() != EXE and work_dir:
        folder = os.path.join(work_dir, "ffmpeg")
        target = os.path.join(folder, EXE)
        try:
            if not os.path.isfile(target) or os.path.getsize(target) != os.path.getsize(path):
                os.makedirs(folder, exist_ok=True)
                shutil.copy2(path, target)
            path = target
        except OSError:
            folder = os.path.dirname(os.path.abspath(path))
    parts = os.environ.get("PATH", "").split(os.pathsep)
    if not parts or os.path.normcase(parts[0]) != os.path.normcase(folder):
        os.environ["PATH"] = os.pathsep.join([folder] + [p for p in parts if p])
    return path


def ffmpeg_version(path: Optional[str]) -> Optional[str]:
    if not path:
        return None
    try:
        out = subprocess.run([path, "-hide_banner", "-version"], stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20,
                             creationflags=NO_WINDOW)
        first = out.stdout.decode("utf-8", "replace").splitlines()
        if first:
            words = first[0].split()
            return words[2] if len(words) > 2 and words[0] == "ffmpeg" else first[0][:80]
    except (OSError, subprocess.SubprocessError):
        return None
    return None


def _last_line(data: bytes) -> str:
    lines = [ln.strip() for ln in data.decode("utf-8", "replace").splitlines() if ln.strip()]
    return lines[-1][:300] if lines else ""


def decode(path: str, sample_rate: int, channels: int, ffmpeg: Optional[str] = None,
           start: Optional[float] = None, end: Optional[float] = None):
    """Decode the first audio stream of ``path`` to float32.

    Returns a numpy array: shape (frames,) for mono, (frames, channels)
    otherwise. Works for any path ffmpeg can open (spaces, drive letters,
    non-ASCII names; the argument list goes to CreateProcessW as Unicode).
    """
    import numpy as np

    ffmpeg = ffmpeg or find_ffmpeg()
    if not ffmpeg:
        raise MediaError("ffmpeg was not found; reinstall the lyrics engine")
    if not os.path.isfile(path):
        raise MediaError("The audio file is missing")
    cmd = [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error"]
    if start:
        cmd += ["-ss", "%.3f" % start]
    cmd += ["-i", path]
    if end is not None:
        cmd += ["-t", "%.3f" % max(0.0, end - (start or 0.0))]
    cmd += ["-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", str(channels), "-ar", str(sample_rate),
            "-f", "f32le", "-acodec", "pcm_f32le", "-"]
    try:
        proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              creationflags=NO_WINDOW)
    except OSError as err:
        raise MediaError("Could not run ffmpeg: %s" % err) from err
    if proc.returncode != 0:
        why = _last_line(proc.stderr) or "exit code %d" % proc.returncode
        raise MediaError("Could not decode the audio: %s" % why)
    audio = np.frombuffer(proc.stdout, dtype="<f4")
    usable = len(audio) - len(audio) % channels
    audio = audio[:usable].astype(np.float32, copy=True)
    if channels > 1:
        audio = audio.reshape(-1, channels)
    if not len(audio):
        raise MediaError("The audio file has no sound in it")
    if not np.isfinite(audio).all():
        audio = np.nan_to_num(audio, nan=0.0, posinf=0.0, neginf=0.0)
    return audio


def to_mono_16k(audio, sample_rate: int):
    """(frames, channels) or (frames,) float audio at ``sample_rate`` -> 16 kHz mono float32."""
    import numpy as np

    audio = np.asarray(audio, dtype=np.float32)
    if audio.ndim == 2:
        # stems come as (frames, channels); be lenient about (channels, frames)
        if audio.shape[0] <= 8 and audio.shape[1] > audio.shape[0]:
            audio = audio.T
        audio = audio.mean(axis=1)
    if sample_rate == 16000:
        return np.ascontiguousarray(audio, dtype=np.float32)
    try:
        from math import gcd

        from scipy.signal import resample_poly  # audio-separator depends on scipy

        g = gcd(16000, int(sample_rate))
        out = resample_poly(audio, 16000 // g, int(sample_rate) // g)
    except Exception:
        n = int(round(len(audio) * 16000 / sample_rate))
        x_old = np.arange(len(audio), dtype=np.float64) / sample_rate
        x_new = np.arange(n, dtype=np.float64) / 16000
        out = np.interp(x_new, x_old, audio)
    return np.ascontiguousarray(out, dtype=np.float32)
