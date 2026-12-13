"""Shared test helpers: import path, invented lyrics, a synthetic aligner.

Every lyric in these tests is made up for the tests (rap-style on purpose:
ad-libs, hooks, headers, censored words, numbers). Nothing here is from a
real song.
"""

import os
import random
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE_DIR = os.path.dirname(HERE)
if ENGINE_DIR not in sys.path:
    sys.path.insert(0, ENGINE_DIR)

import textproc  # noqa: E402  (after the path tweak)

SONG = """[Intro: Lil Nobody]
Yeah, yeah (yeah)
It's a cold night on the east side, uh

[Verse 1: Lil Nobody]
Woke up at noon with a plan and a pen (skrrt)
Countin' up paper, then countin' again
Mama said “slow down,” I’m movin' too fast (too fast)
Pull up in a coupe that I paid for in ca$h
F*ck what they say, I been grindin' 24/7
'Cause I been on this since '09, no lie

[Chorus: Lil Nobody & Big Somebody]
We don't sleep, we just ride through the night (ride)
Neon on the dash, got the whole block in sight (woo)
(Ayy, ayy)
We don't sleep, we just ride through the night (ride)

[Verse 2: Big Somebody]
Two-tone on my wrist and it's tickin' like a bomb
Sh*t got real when I lost my mom—I stayed calm
Y'all can't see me, I'm a ghost in the fog (in the fog)
Chorus: we don't sleep (x2)

[Outro]
(Yeah, yeah)
"""


def flat_tokens(lines):
    """[(line index, token)] in alignment order."""
    return [(li, tok) for li, ln in enumerate(lines) for tok in ln.aligned_tokens]


def true_times(lines, start=5.0, word=0.28, gap=0.06, line_gap=1.2, seed=None):
    """Plausible "real" times for every aligned token: {(li, ti): (t, e)}."""
    rng = random.Random(seed)
    out = {}
    t = start
    for li, ln in enumerate(lines):
        toks = ln.aligned_tokens
        if not toks:
            continue
        if ln.stanza:
            t += 4.0
        for ti, _ in enumerate(toks):
            d = word * (rng.uniform(0.7, 1.4) if seed is not None else 1.0)
            out[(li, ti)] = (round(t, 3), round(t + d, 3))
            t += d + gap
        t += line_gap
    return out, t


def aligner_output(lines, times, prob=0.8, drop=(), extra=(), mishear=None, fail_tail=0, duration=None):
    """What stable-ts would return: words with a leading space, in order.

    drop: set of (li, ti) the aligner returns as failed (zero length at the
    end of the song, like stable-ts does for words it couldn't place).
    extra: {(li, ti): "word"} inserts an unexpected word after that token.
    mishear: {(li, ti): "heard"} replaces the text of that token.
    """
    mishear = mishear or {}
    extra = dict(extra) if not isinstance(extra, dict) else extra
    words = []
    failed = []
    for li, ln in enumerate(lines):
        for ti, tok in enumerate(ln.aligned_tokens):
            key = (li, ti)
            text = mishear.get(key, tok)
            if key in drop:
                failed.append(text)
            else:
                t, e = times[key]
                words.append({"word": " " + text, "start": t, "end": e, "probability": prob})
            if key in extra:
                t, e = times[key]
                words.append({"word": " " + extra[key], "start": e, "end": e + 0.05, "probability": 0.2})
    end = duration if duration is not None else (words[-1]["end"] + 5 if words else 10.0)
    for text in failed:
        words.append({"word": " " + text, "start": end, "end": end, "probability": 0.0})
    return words


def fake_align_from(lines_all, times, **kw):
    """An align(lines, start, end) callable that answers from known times."""
    def align(texts, start=None, end=None):
        out = aligner_output(lines_all, times, **kw)
        if start is None:
            return out
        return [w for w in out if w["start"] >= start - 1e-6 and w["end"] <= end + 1e-6]
    return align
