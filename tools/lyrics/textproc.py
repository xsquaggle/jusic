"""Lyrics text handling for the Jusic lyrics engine (standard library only).

This module is the pure part of the engine. It never touches audio or the GPU,
so everything here is unit-tested in a plain Python install.

What it does
------------
1. ``parse_lyrics`` turns lyrics text into display lines and words. It drops
   section headers (``[Chorus]``, ``[Verse 1: Some Artist]``, ``(Hook)``),
   keeps stanza breaks, expands repeat marks (``(x2)``), and works out, for
   every display word, the plain "alignment tokens" the aligner should hear
   (curly quotes straightened, censored words un-masked, punctuation dropped).

2. ``alignment_lines`` gives the text to send to the aligner, one string per
   line. ``apply_alignment`` maps the aligner's word timings back onto our
   tokens with an order-preserving sequence match that tolerates missing,
   extra, merged/split and misheard words.

3. ``plan_anchors`` / ``resolve_anchors`` cross-check the result against
   LRCLIB's line times when they exist (see "LRCLIB anchors" below).

4. ``finalize`` fills in words the aligner didn't time, caps absurd durations,
   enforces monotonic, non-overlapping times with a minimum word length, and
   decides per line whether the word timing is trustworthy (otherwise the line
   gets ``words: null`` and the view lights the whole line).

5. ``build_record`` produces the timed record from design/LYRICS_PLAN.md.

6. ``time_text`` runs 1-4 with an injected ``align(texts, start, end)``
   callable, so the worker only supplies audio and a model, and the whole
   flow is testable without either. ``lines_from_transcription`` and
   ``transcript_similarity`` cover songs with no usable text.

Headers vs. labelled lyrics (decision)
--------------------------------------
``[...]`` lines and bare section words (``Hook``, ``(Chorus)``, ``Verse 2:``,
``{Outro x2}``) are headers, and so are ``Label: Artist & Other`` credits.
But ``Chorus: we don't sleep`` is a sung line with a label in front of it, so
the label is dropped and the lyric kept; dropping the whole line would lose
words that are really sung. A label is only treated as a credit when what
follows looks like names (a few capitalised tokens joined by ``&``, ``ft.``,
``x`` and the like).

Confidence (decision)
---------------------
A line's confidence is the share of its tokens the aligner timed times the
square root of their mean probability; a line also needs ``MIN_COVERAGE``. On top of that, two
plausibility checks catch the aligner's typical failure modes on sung rap,
where its probabilities can still look fine: words crammed faster than
``MAX_WORDS_PER_SEC`` (it gave up and piled them up) and a pause longer than
``MAX_INNER_GAP`` inside one line (half the line landed in the wrong place).
Such lines have their confidence halved and count as failed. Lines under
``LOW_CONF`` get ``words: null``: a lit line is better than words that light
up at the wrong time.

Durations (decision)
--------------------
Aligners stretch a line's first word back into the silence before it and its
last word into the following pause. Both are cut when they are much longer
than the line's median word (``FIRST_WORD_*``, ``LAST_WORD_*``), a held last
note keeps at least ``LAST_WORD_SLACK`` seconds, and no word lasts longer
than ``WORD_MAX``. Untimed words (ad-libs, words the aligner missed) take at
most ``ADLIB_GAP_FACTOR`` times their natural length from the gap they sit
in, starting right after the word before them, instead of filling the whole
gap. Every word is at least ``MIN_WORD`` long; when there's truly no room the
line is squeezed evenly (never below ``MIN_SQUEEZE``), and lines never
overlap.

Ad-libs (decision)
------------------
Parenthesised words inside a line that also has normal words, e.g.
``I'm on the road (yeah, yeah)``, are usually background vocals that overlap
the lead. A forced aligner is strictly sequential, so if they were aligned they
would steal time from the lead words around them (and if they aren't audible at
all, everything after them drifts). So inline ad-libs are NOT sent to the
aligner. They stay in the line as their own words and get time from their
neighbours: the gap after the previous sung word (or before the next one), and
if there's no gap, a short slice borrowed from the neighbouring word. They light
up right after the word they follow, which is where they're heard.

A line made only of ad-libs (``(Woah, woah)``) is sung in its own time, so it
IS aligned like any other line; if the aligner can't find it, the normal
low-confidence handling applies.

LRCLIB anchors (decision)
-------------------------
LRCLIB line times are user-made and sometimes belong to another edit of the
song, so they are used as a cross-check, not as the truth:

* Our lines are matched to LRCLIB lines by text, in order.
* The typical offset between our confident lines and LRCLIB's is measured; a
  constant offset (a different intro length) is compensated. If LRCLIB
  disagrees with most of our confident lines even after that, it's ignored.
* A line whose aligned start lands more than ``ANCHOR_TOLERANCE`` seconds from
  its (offset-corrected) LRCLIB time, or that failed to align, is "suspect".
  Runs of suspect lines are re-aligned on their own, confined to the window
  LRCLIB gives (``plan_anchors`` returns those regions; the worker re-runs the
  aligner on just that slice of audio). If the re-aligned line now agrees,
  its words are kept; if not, the line falls back to LRCLIB's line time with
  ``words: null``.
* LRCLIB is hand-made, so a single line can carry a wrong time. A time that
  lands outside the gap between the neighbouring lines LRCLIB agrees with
  (by more than ``ANCHOR_ORDER_SLACK``) is LRCLIB's mistake: it's dropped
  and the line keeps its aligned words. A fallback line is never placed past
  the start of the next timed line, so one late LRCLIB time can't push the
  rest of the song.
"""

from __future__ import annotations

import difflib
import math
import re
import unicodedata
from dataclasses import dataclass, field
from typing import Iterable, List, Optional, Sequence

# ---------------------------------------------------------------------------
# Tunable constants (seconds unless stated)
# ---------------------------------------------------------------------------

MIN_WORD = 0.08          # shortest word we show (no zero-length words)
MIN_SQUEEZE = 0.02       # absolute floor when there is really no room
WORD_MAX = 4.0           # longest a single word may last (held notes included)
FIRST_WORD_SLACK = 1.5   # a line's first word longer than this ...
FIRST_WORD_FACTOR = 4.0  # ... and this many times the line's median is cut
INVALID_DUR = 0.01       # aligner words shorter than this count as failed
LOW_CONF = 0.30          # below this a line's words are not shown
MIN_COVERAGE = 0.60      # share of a line's tokens the aligner must have timed
ANCHOR_TOLERANCE = 1.5   # max distance between our line start and LRCLIB's
ANCHOR_CONFIDENT = 0.50  # lines at least this confident measure the offset
ANCHOR_MIN_AGREE = 0.50  # share of confident lines that must agree with LRCLIB
ANCHOR_ORDER_SLACK = 0.5  # an LRCLIB time this far outside its trusted neighbours is LRCLIB's error
REGION_PAD = 1.0         # extra audio around a re-alignment window
REGION_MAX = 90.0        # longest window worth re-aligning
REGION_MAX_COUNT = 16    # at most this many re-alignment windows per song
SEC_PER_WORD = 0.32      # estimate used when a line has no timing at all
QUALITY_MIN_SHARE = 0.25 # below this share of good lines the text is suspect
MAX_WORDS_PER_SEC = 12.0 # faster than the fastest rap: the aligner gave up
MAX_INNER_GAP = 7.0      # a pause this long inside one line: half of it is misplaced
LAST_WORD_SLACK = 2.5    # a line's last word longer than this ...
LAST_WORD_FACTOR = 6.0   # ... and this many times the line's median is cut
ADLIB_GAP_FACTOR = 1.5   # untimed words take at most this times their natural length
MAX_REPEAT = 4           # "(x8)" is expanded at most this many times

# ---------------------------------------------------------------------------
# Character normalisation
# ---------------------------------------------------------------------------

_ZERO_WIDTH = dict.fromkeys(map(ord, "​‌‍⁠﻿­"), None)
_SPACES_RE = re.compile(r"[\s   -   　]+")

_ALIGN_CHARS = {
    "‘": "'", "’": "'", "‚": "'", "‛": "'", "′": "'",
    "ʼ": "'", "`": "'", "´": "'",
    "“": '"', "”": '"', "„": '"', "‟": '"', "″": '"',
    "«": '"', "»": '"',
    "‐": "-", "‑": "-", "‒": "-",
    "–": " ", "—": " ", "―": " ",  # en/em dashes separate words
    "…": " ",
    "&": " and ",
    "×": "x",
}
_ALIGN_TABLE = str.maketrans(_ALIGN_CHARS)


def clean_display(text: str) -> str:
    """Whitespace-normalise a display line (keeps the characters themselves)."""
    text = unicodedata.normalize("NFC", text or "").translate(_ZERO_WIDTH)
    return _SPACES_RE.sub(" ", text).strip()


def match_key(text: str) -> str:
    """Comparison key: lower case, accents removed, letters and digits only."""
    text = unicodedata.normalize("NFKD", (text or "").translate(_ALIGN_TABLE))
    return "".join(ch for ch in text.lower() if ch.isalnum() and not unicodedata.combining(ch))


# Censored words: "f*ck", "sh**t", "b!tch", "a$$", "ca$h". Masked letters are
# guessed against this short list (alignment text only; display keeps the
# original spelling). Anything not in the list just loses its mask characters,
# which Whisper's aligner tolerates well.
_PROFANITY = (
    "motherfuckers", "motherfucker", "motherfuckin", "motherfucking",
    "fuckin", "fucking", "fucked", "fucker", "fuckers", "fucks", "fuck",
    "shitty", "shit", "bitches", "bitch", "bullshit", "damn", "goddamn",
    "dick", "pussy", "asshole", "ass", "hoes", "hoe", "crap", "hell",
)
_MASK_CHARS = "*#@%"


def _unmask_word(word: str) -> str:
    if "$" in word:
        word = re.sub(r"(?<=[^\W\d_])\$+|\$+(?=[^\W\d_])", lambda m: "s" * len(m.group(0)), word)
    if "!" in word:
        word = re.sub(r"(?<=[^\W\d_])!(?=[^\W\d_])", "i", word)
    if not any(c in word for c in _MASK_CHARS):
        return word
    letters = "".join(c for c in word if c.isalnum() or c in _MASK_CHARS)
    if any(c.isalpha() for c in letters):
        pattern = ""
        for run in re.findall(r"[%s]+|[^%s]+" % (re.escape(_MASK_CHARS), re.escape(_MASK_CHARS)), letters):
            if run[0] in _MASK_CHARS:
                pattern += "[a-z]{1,%d}" % (len(run) + 2)
            else:
                pattern += re.escape(run.lower())
        rx = re.compile("^" + pattern + "$")
        for cand in _PROFANITY:
            if rx.match(cand):
                # keep any surrounding punctuation; the guess replaces the core
                lead = re.match(r"^[^\w%s]*" % re.escape(_MASK_CHARS), word).group(0)
                trail = re.search(r"[^\w%s]*$" % re.escape(_MASK_CHARS), word).group(0)
                return lead + cand + trail
    return "".join(c for c in word if c not in _MASK_CHARS)


_TOKEN_STRIP_RE = re.compile(r"[^\w'\-/.%+]")


def align_tokens(word: str) -> List[str]:
    """Plain tokens the aligner should hear for one display word.

    ``"(Yeah,"`` -> ``["Yeah"]``; ``"know—I"`` -> ``["know", "I"]``;
    ``"f*ck"`` -> ``["fuck"]``; ``"..."`` -> ``[]``.
    """
    text = unicodedata.normalize("NFC", word).translate(_ALIGN_TABLE)
    out: List[str] = []
    for part in text.split():
        part = _unmask_word(part)
        part = _TOKEN_STRIP_RE.sub("", part.replace("_", ""))
        # punctuation allowed inside a token, not at its edges
        part = part.strip("-/.%+")
        # "'cause" and "goin'" keep their apostrophes; quotes around words don't
        while part.startswith("''"):
            part = part[1:]
        while part.endswith("''"):
            part = part[:-1]
        if part.startswith("'") and part.endswith("'") and len(part) > 2:
            inner = part[1:-1]
            if "'" not in inner:
                part = inner
        part = part.strip("-/.%+")
        # "." only survives between digits ("2.0"), "%" only after digits
        part = re.sub(r"(?<!\d)\.|\.(?!\d)", "", part)
        if any(ch.isalnum() for ch in part):
            out.append(part)
    return out


# ---------------------------------------------------------------------------
# Parsing
# ---------------------------------------------------------------------------

_SECTION_WORDS = (
    r"intro|outro|chorus|hook|pre[- ]?chorus|post[- ]?chorus|pre[- ]?hook|post[- ]?hook|"
    r"verse|bridge|refrain|interlude|breakdown|skit|instrumental|drop|break|part|segue"
)
_BRACKET_HEADER_RE = re.compile(r"^\s*\[[^\]]*\]\s*:?\s*$")
# A bare label: "Hook", "(Chorus)", "Verse 2:", "{Outro x2}".
_WORD_HEADER_RE = re.compile(
    r"^\s*[\(\{]?\s*(?:%s)(?:\s*\d+)?(?:\s*[x×]\s*\d+)?\s*[\)\}]?\s*:?\s*$" % _SECTION_WORDS,
    re.IGNORECASE,
)
# A label followed by a colon and more: "Verse 1: Lil Nobody" is a credit (so a
# header), "Chorus: money on my mind" is a sung line with a label in front.
_LABEL_COLON_RE = re.compile(
    r"^\s*([\(\{])?\s*(?:%s)(?:\s*\d+)?(?:\s*[x×]\s*\d+)?\s*:\s*(.*?)\s*$" % _SECTION_WORDS,
    re.IGNORECASE,
)
_CREDIT_JOINERS = {"&", "+", "x", "×", "and", "feat", "feat.", "ft", "ft.", "with", "/", "-", "|"}
_REPEAT_RE = re.compile(
    r"(?:\s*[\(\[]\s*(?:[x×]\s*(\d+)|(\d+)\s*[x×])\s*[\)\]]|\s+(?:[x×](\d+)|(\d+)[x×]))\s*$",
    re.IGNORECASE,
)
_UNKNOWN_RE = re.compile(r"\s*\[\?\]\s*")


@dataclass
class Word:
    text: str                     # display text, punctuation attached
    tokens: List[str]             # what the aligner hears ([] for "...")
    adlib: bool = False           # inside (...) or [...]
    aligned: bool = False         # its tokens are sent to the aligner
    t: Optional[float] = None
    e: Optional[float] = None
    p: Optional[float] = None
    interpolated: bool = False


@dataclass
class Line:
    text: str
    words: List[Word]
    stanza: bool = False
    adlib_only: bool = False
    # filled by apply_alignment / evaluate
    tok_t: List[Optional[float]] = field(default_factory=list)
    tok_e: List[Optional[float]] = field(default_factory=list)
    tok_p: List[Optional[float]] = field(default_factory=list)
    conf: float = 0.0
    coverage: float = 0.0
    ok: bool = False
    # filled by the LRCLIB anchors
    anchor: Optional[float] = None
    anchor_next: Optional[float] = None
    suspect: bool = False
    fallback: bool = False        # times from LRCLIB / interpolation, words null
    # final times
    t: Optional[float] = None
    e: Optional[float] = None

    @property
    def aligned_tokens(self) -> List[str]:
        return [tok for w in self.words if w.aligned for tok in w.tokens]

    @property
    def has_tokens(self) -> bool:
        return any(w.tokens for w in self.words)

    def align_text(self) -> str:
        return " ".join(self.aligned_tokens)


def _split_repeat(line: str):
    m = _REPEAT_RE.search(line)
    if not m:
        return line, 1
    count = int(next(g for g in m.groups() if g))
    rest = line[: m.start()].rstrip()
    if not rest or count < 1:
        return line, 1
    return rest, max(1, min(count, MAX_REPEAT))


def _looks_like_credit(text: str) -> bool:
    """"Lil Nobody & Big Somebody", "Both", "J. Doe ft. K-9": names, not lyrics."""
    parts = text.replace(",", " , ").split()
    names = [p for p in parts if p.lower() not in _CREDIT_JOINERS and p != ","]
    if not names or len(names) > 6:
        return False
    for p in names:
        core = p.strip("()[]{}.,'\"*")
        if not core:
            continue
        first = core[0]
        if not (first.isupper() or first.isdigit() or first in "$@"):
            return False
    return True


def split_label(line: str):
    """``(is_header, rest)`` for one cleaned line.

    ``rest`` is the lyric left once a leading section label is removed
    ("Chorus: money on my mind" -> "money on my mind"); it is the line itself
    when there's no label, and "" for a header.
    """
    s = line.strip()
    if not s:
        return False, ""
    if _BRACKET_HEADER_RE.match(s) or _WORD_HEADER_RE.match(s):
        return True, ""
    m = _LABEL_COLON_RE.match(s)
    if m:
        opened, rest = m.group(1), m.group(2)
        if opened and rest and rest[-1] in ")}":
            rest = rest[:-1].rstrip()
        if not rest or _looks_like_credit(rest):
            return True, ""
        return False, rest
    return False, s


def is_header(line: str) -> bool:
    return split_label(line)[0]


def _words_with_adlib_flags(line: str) -> List[Word]:
    # depth of (...) / [...] for each character
    words: List[Word] = []
    depth = 0
    cur = []
    first_inside: Optional[bool] = None
    first_alnum_inside: Optional[bool] = None

    def flush():
        nonlocal cur, first_inside, first_alnum_inside
        if cur:
            text = "".join(cur)
            inside = first_alnum_inside if first_alnum_inside is not None else bool(first_inside)
            words.append(Word(text=text, tokens=align_tokens(text), adlib=inside))
        cur = []
        first_inside = None
        first_alnum_inside = None

    for ch in line:
        if ch == " ":
            flush()
            continue
        if ch in "([{":
            depth += 1
        cur.append(ch)
        if first_inside is None:
            first_inside = depth > 0
        if first_alnum_inside is None and ch.isalnum():
            first_alnum_inside = depth > 0
        if ch in ")]}":
            depth = max(0, depth - 1)
    flush()
    return words


def parse_lyrics(text: Optional[str]) -> List[Line]:
    """Split lyrics text into display lines with words and alignment tokens."""
    lines: List[Line] = []
    pending_break = False
    raw_lines = (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    for raw in raw_lines:
        s = clean_display(raw)
        if not s:
            pending_break = True
            continue
        header, s = split_label(s)
        if header:
            pending_break = True
            continue
        s = clean_display(_UNKNOWN_RE.sub(" ", s))
        if not s:
            continue
        s, repeat = _split_repeat(s)
        for k in range(repeat):
            words = _words_with_adlib_flags(s)
            if not words:
                continue
            line = Line(text=" ".join(w.text for w in words), words=words)
            line.stanza = bool(lines) and pending_break and k == 0
            _mark_aligned(line)
            lines.append(line)
            pending_break = False
    return lines


def _mark_aligned(line: Line) -> None:
    main = [w for w in line.words if not w.adlib and w.tokens]
    if main:
        line.adlib_only = False
        for w in line.words:
            w.aligned = (not w.adlib) and bool(w.tokens)
    else:
        line.adlib_only = any(w.tokens for w in line.words)
        for w in line.words:
            w.aligned = bool(w.tokens)


def lines_from_synced(synced: Optional[Sequence[dict]]) -> Optional[str]:
    """Plain text built from LRCLIB synced lines (used when no plain text came)."""
    if not synced:
        return None
    out = []
    for item in synced:
        txt = clean_display(str((item or {}).get("text") or ""))
        out.append(txt)
    text = "\n".join(out).strip()
    return text or None


def alignment_lines(lines: Sequence[Line]) -> List[str]:
    """Text for the aligner: one string per line that has aligned tokens."""
    return [ln.align_text() for ln in lines if ln.aligned_tokens]


# ---------------------------------------------------------------------------
# Mapping aligner output back onto our tokens
# ---------------------------------------------------------------------------

def _num(x) -> Optional[float]:
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    if math.isnan(v) or math.isinf(v):
        return None
    return v


def normalize_aligned(words: Iterable[dict]) -> List[dict]:
    """Accept {w|word|text, t|start, e|end, p|probability}; drop junk entries."""
    out = []
    for w in words or []:
        if not isinstance(w, dict):
            continue
        text = w.get("w", w.get("word", w.get("text", "")))
        text = str(text or "")
        t = _num(w.get("t", w.get("start")))
        e = _num(w.get("e", w.get("end")))
        p = _num(w.get("p", w.get("probability")))
        key = match_key(text)
        if not key:
            continue
        out.append({"w": text.strip(), "t": t, "e": e, "p": 0.0 if p is None else max(0.0, min(1.0, p)), "key": key})
    return out


def _sim(a: str, b: str) -> float:
    if a == b:
        return 1.0
    if not a or not b:
        return 0.0
    return difflib.SequenceMatcher(None, a, b, autojunk=False).ratio()


def _score(sim: float) -> float:
    return sim - 0.3


_GAP = -0.4
_DP_LIMIT = 250_000


def _fuzzy_pairs(ours: Sequence[str], theirs: Sequence[str]):
    """Order-preserving fuzzy alignment of two short key lists.

    Returns a list of (our_indices, their_indices, similarity). Moves allowed:
    1:1 (match or substitution), 2:1 and 1:2 (merged/split words), and gaps.
    """
    n, m = len(ours), len(theirs)
    if n == 0 or m == 0:
        return []
    if n * m > _DP_LIMIT:
        # Huge disagreement: pair by position only, as a last resort.
        pairs = []
        for i in range(n):
            j = min(m - 1, int(i * m / n))
            pairs.append(([i], [j], _sim(ours[i], theirs[j])))
        return pairs
    neg = float("-inf")
    score = [[neg] * (m + 1) for _ in range(n + 1)]
    back = [[None] * (m + 1) for _ in range(n + 1)]
    score[0][0] = 0.0
    for i in range(n + 1):
        for j in range(m + 1):
            cur = score[i][j]
            if cur == neg:
                continue
            if i < n and j < m:
                s = _sim(ours[i], theirs[j])
                v = cur + _score(s)
                if v > score[i + 1][j + 1]:
                    score[i + 1][j + 1] = v
                    back[i + 1][j + 1] = (i, j, 1, 1, s)
            if i + 1 < n and j < m:
                s = _sim(ours[i] + ours[i + 1], theirs[j])
                v = cur + _score(s) + 0.05
                if v > score[i + 2][j + 1]:
                    score[i + 2][j + 1] = v
                    back[i + 2][j + 1] = (i, j, 2, 1, s)
            if i < n and j + 1 < m:
                s = _sim(ours[i], theirs[j] + theirs[j + 1])
                v = cur + _score(s) + 0.05
                if v > score[i + 1][j + 2]:
                    score[i + 1][j + 2] = v
                    back[i + 1][j + 2] = (i, j, 1, 2, s)
            if i < n:
                v = cur + _GAP
                if v > score[i + 1][j]:
                    score[i + 1][j] = v
                    back[i + 1][j] = (i, j, 1, 0, 0.0)
            if j < m:
                v = cur + _GAP
                if v > score[i][j + 1]:
                    score[i][j + 1] = v
                    back[i][j + 1] = (i, j, 0, 1, 0.0)
    pairs = []
    i, j = n, m
    while (i, j) != (0, 0):
        pi, pj, di, dj, s = back[i][j]
        if di and dj:
            pairs.append((list(range(pi, pi + di)), list(range(pj, pj + dj)), s))
        i, j = pi, pj
    pairs.reverse()
    return pairs


def match_sequences(ours: Sequence[str], theirs: Sequence[str]):
    """Map our keys onto their keys. Returns [(our_idx_list, their_idx_list, sim)]."""
    sm = difflib.SequenceMatcher(None, list(ours), list(theirs), autojunk=False)
    out = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            for k in range(i2 - i1):
                out.append(([i1 + k], [j1 + k], 1.0))
        elif tag in ("replace", "delete", "insert"):
            for oi, tj, s in _fuzzy_pairs(ours[i1:i2], theirs[j1:j2]):
                out.append(([i1 + x for x in oi], [j1 + x for x in tj], s))
    return out


def apply_alignment(lines: List[Line], words: Iterable[dict], only: Optional[Sequence[int]] = None,
                    duration: Optional[float] = None) -> dict:
    """Put the aligner's word times onto our tokens.

    ``only`` restricts the mapping to those line indexes (re-alignment of a
    region); other lines keep what they had. Returns small stats for logging.
    """
    targets = list(range(len(lines))) if only is None else list(only)
    flat = []  # (line_idx, token_idx_in_line, key, text)
    for li in targets:
        line = lines[li]
        toks = line.aligned_tokens
        line.tok_t = [None] * len(toks)
        line.tok_e = [None] * len(toks)
        line.tok_p = [None] * len(toks)
        for ti, tok in enumerate(toks):
            flat.append((li, ti, match_key(tok), tok))
    theirs = normalize_aligned(words)
    pairs = match_sequences([f[2] for f in flat], [w["key"] for w in theirs])
    matched = 0
    for oi, tj, sim in pairs:
        ws = [theirs[j] for j in tj]
        t = ws[0]["t"]
        e = ws[-1]["e"]
        if t is None or e is None:
            continue
        p = sum(w["p"] for w in ws) / len(ws)
        if sim < 1.0:
            p *= max(0.0, sim)
        if len(oi) == 1:
            spans = [(t, e)]
        else:
            # one aligner word covers several of ours: split by length
            lens = [max(1, len(flat[i][2])) for i in oi]
            total = float(sum(lens))
            spans, acc = [], t
            for ln in lens:
                nxt = acc + (e - t) * ln / total
                spans.append((acc, nxt))
                acc = nxt
        for i, (st, en) in zip(oi, spans):
            li, ti = flat[i][0], flat[i][1]
            line = lines[li]
            line.tok_t[ti] = st
            line.tok_e[ti] = en
            line.tok_p[ti] = p
            matched += 1
    for li in targets:
        evaluate_line(lines[li], duration)
    return {"tokens": len(flat), "words": len(theirs), "matched": matched}


def _valid(t, e, duration=None) -> bool:
    if t is None or e is None:
        return False
    if e - t < INVALID_DUR:
        return False
    if t < -0.5:
        return False
    if duration and t > duration + 0.5:
        return False
    return True


def evaluate_line(line: Line, duration: Optional[float] = None) -> None:
    """Coverage, confidence and the aligned span of one line."""
    n = len(line.tok_t)
    if not n:
        line.coverage = 0.0
        line.conf = 0.0
        line.ok = False
        return
    good = [i for i in range(n) if _valid(line.tok_t[i], line.tok_e[i], duration)]
    good_set = set(good)
    for i in range(n):
        if i not in good_set:
            line.tok_t[i] = line.tok_e[i] = None
    line.coverage = len(good) / n
    if good:
        mean_p = sum(line.tok_p[i] or 0.0 for i in good) / len(good)
    else:
        mean_p = 0.0
    line.conf = line.coverage * math.sqrt(max(0.0, mean_p))
    if good and not _plausible(line, good):
        # The aligner "found" the words, but not as anyone could sing them.
        line.conf *= 0.5
        line.ok = False
        return
    line.ok = line.conf >= LOW_CONF and line.coverage >= MIN_COVERAGE


def _plausible(line: Line, good: List[int]) -> bool:
    """False when a line's timed words are crammed together or torn apart.

    A failed forced alignment typically piles a run of words into a fraction
    of a second (where the aligner gave up) or splits a line across a long
    stretch of audio (half of it matched to the wrong place).
    """
    starts = [line.tok_t[i] for i in good]
    ends = [line.tok_e[i] for i in good]
    if len(good) >= 4:
        span = max(ends) - min(starts)
        if len(good) / max(span, 1e-3) > MAX_WORDS_PER_SEC:
            return False
    for k in range(1, len(good)):
        if starts[k] - ends[k - 1] > MAX_INNER_GAP:
            return False
    return True


def line_span(line: Line):
    ts = [t for t in line.tok_t if t is not None]
    es = [e for e in line.tok_e if e is not None]
    if not ts:
        return None
    return min(ts), max(es)


# ---------------------------------------------------------------------------
# LRCLIB anchors
# ---------------------------------------------------------------------------

def _median(values: List[float]) -> float:
    v = sorted(values)
    n = len(v)
    if not n:
        return 0.0
    mid = n // 2
    return v[mid] if n % 2 else (v[mid - 1] + v[mid]) / 2.0


def match_lines(lines: Sequence[Line], synced: Sequence[dict]):
    """Pair our lines with LRCLIB lines by text, in order.

    Returns {our_index: synced_index}. Empty synced lines are skipped.
    """
    ours = [match_key(ln.text) for ln in lines]
    theirs_idx = [i for i, s in enumerate(synced) if match_key(str(s.get("text") or ""))]
    theirs = [match_key(str(synced[i].get("text") or "")) for i in theirs_idx]
    n, m = len(ours), len(theirs)
    if not n or not m:
        return {}
    neg = float("-inf")
    score = [[neg] * (m + 1) for _ in range(n + 1)]
    back = [[None] * (m + 1) for _ in range(n + 1)]
    score[0][0] = 0.0
    for i in range(n + 1):
        for j in range(m + 1):
            cur = score[i][j]
            if cur == neg:
                continue
            if i < n and j < m:
                s = _sim(ours[i], theirs[j])
                if s >= 0.6:
                    v = cur + s
                    if v > score[i + 1][j + 1]:
                        score[i + 1][j + 1] = v
                        back[i + 1][j + 1] = (i, j, True)
            if i < n and cur > score[i + 1][j]:
                score[i + 1][j] = cur
                back[i + 1][j] = (i, j, False)
            if j < m and cur > score[i][j + 1]:
                score[i][j + 1] = cur
                back[i][j + 1] = (i, j, False)
    out = {}
    i, j = n, m
    while (i, j) != (0, 0):
        pi, pj, is_match = back[i][j]
        if is_match:
            out[pi] = theirs_idx[pj]
        i, j = pi, pj
    return out


@dataclass
class AnchorPlan:
    used: bool = False
    offset: float = 0.0
    agree: Optional[float] = None
    matched: int = 0
    regions: List[dict] = field(default_factory=list)
    reason: str = ""
    dropped: int = 0          # LRCLIB times ignored because they contradict their neighbours


def _synced_times(synced: Sequence[dict]):
    out = []
    for s in synced or []:
        t = _num((s or {}).get("t"))
        out.append(t)
    return out


def plan_anchors(lines: List[Line], synced: Optional[Sequence[dict]], duration: Optional[float]) -> AnchorPlan:
    """Decide whether LRCLIB's line times can be trusted and which lines to redo."""
    plan = AnchorPlan()
    if not synced or not lines:
        plan.reason = "no synced lines"
        return plan
    synced = [s for s in synced if isinstance(s, dict)]
    times = _synced_times(synced)
    pairing = match_lines(lines, synced)
    pairing = {li: si for li, si in pairing.items() if times[si] is not None}
    plan.matched = len(pairing)
    if len(pairing) < max(2, len(lines) // 4):
        plan.reason = "too few lines match LRCLIB"
        return plan
    residuals = []
    for li, si in pairing.items():
        line = lines[li]
        span = line_span(line)
        if span and line.ok and line.conf >= ANCHOR_CONFIDENT:
            residuals.append(span[0] - times[si])
    offset = 0.0
    if len(residuals) >= 4:
        med = _median(residuals)
        if abs(med) >= 0.25:
            offset = med
        agree = sum(1 for r in residuals if abs(r - offset) <= ANCHOR_TOLERANCE) / len(residuals)
        plan.agree = agree
        if agree < ANCHOR_MIN_AGREE:
            plan.reason = "LRCLIB disagrees with the confident lines (different version?)"
            return plan
    plan.used = True
    plan.offset = offset
    _set_anchors(lines, pairing, times, offset, set())
    # LRCLIB is hand-made: a single line can carry a wrong time. A time that
    # contradicts the lines around it which LRCLIB itself agrees with is
    # LRCLIB's mistake, not the aligner's, so it's dropped (the line keeps
    # its aligned words, or is interpolated if it has none).
    bad = _contradicting_anchors(lines, pairing, duration)
    if bad:
        plan.dropped = len(bad)
        _set_anchors(lines, pairing, times, offset, bad)
    plan.regions = _regions(lines, duration)
    return plan


def _set_anchors(lines: List[Line], pairing: dict, times: List[Optional[float]], offset: float,
                 skip: set) -> None:
    """Each paired line's LRCLIB time and the next LRCLIB time after it."""
    for line in lines:
        line.anchor = line.anchor_next = None
    for li, si in pairing.items():
        if si in skip:
            continue
        line = lines[li]
        line.anchor = max(0.0, times[si] + offset)
        nxt = None
        for k in range(si + 1, len(times)):
            if k not in skip and times[k] is not None and times[k] > times[si]:
                nxt = times[k] + offset
                break
        line.anchor_next = nxt
    for line in lines:
        line.suspect = _is_suspect(line)


def _contradicting_anchors(lines: List[Line], pairing: dict, duration: Optional[float]) -> set:
    """LRCLIB indices whose time falls outside the gap left by trusted neighbours."""
    trusted = [i for i, ln in enumerate(lines) if ln.anchor is not None and not ln.suspect and ln.ok
               and line_span(ln)]
    bad = set()
    for li, si in pairing.items():
        line = lines[li]
        if line.anchor is None or not line.suspect:
            continue
        prev = [k for k in trusted if k < li]
        nxt = [k for k in trusted if k > li]
        lo = line_span(lines[prev[-1]])[1] if prev else 0.0
        hi = line_span(lines[nxt[0]])[0] if nxt else duration
        if line.anchor < lo - ANCHOR_ORDER_SLACK or (hi is not None and line.anchor > hi + ANCHOR_ORDER_SLACK):
            bad.add(si)
    return bad


def _is_suspect(line: Line) -> bool:
    if line.anchor is None:
        return False
    span = line_span(line)
    if not span or not line.ok:
        return True
    if abs(span[0] - line.anchor) > ANCHOR_TOLERANCE:
        return True
    if line.anchor_next is not None and span[1] > line.anchor_next + ANCHOR_TOLERANCE:
        return True
    return False


def _regions(lines: List[Line], duration: Optional[float]) -> List[dict]:
    regions = []
    i = 0
    n = len(lines)
    while i < n:
        if not lines[i].suspect or not lines[i].aligned_tokens:
            i += 1
            continue
        j = i
        while j + 1 < n and lines[j + 1].suspect and lines[j + 1].aligned_tokens:
            j += 1
        idx = list(range(i, j + 1))
        start = lines[i].anchor - REGION_PAD
        end_anchor = lines[j].anchor_next if lines[j].anchor_next is not None else (
            lines[j].anchor + SEC_PER_WORD * max(1, len(lines[j].words)) * 2)
        end = end_anchor + REGION_PAD
        # never overlap the confident neighbours
        if i > 0:
            prev = line_span(lines[i - 1]) if not lines[i - 1].suspect and lines[i - 1].ok else None
            if prev:
                start = max(start, prev[1])
        if j + 1 < n:
            nxt = line_span(lines[j + 1]) if not lines[j + 1].suspect and lines[j + 1].ok else None
            if nxt:
                end = min(end, nxt[0])
        start = max(0.0, start)
        if duration:
            end = min(end, duration)
        if end - start >= 0.5 and end - start <= REGION_MAX:
            regions.append({"lines": idx, "start": round(start, 3), "end": round(end, 3),
                            "text": [lines[k].align_text() for k in idx]})
        i = j + 1
    return regions[:REGION_MAX_COUNT]


def resolve_anchors(lines: List[Line]) -> int:
    """After any re-alignment: lines still disagreeing with LRCLIB use its time."""
    count = 0
    for line in lines:
        if line.anchor is None:
            continue
        line.suspect = _is_suspect(line)
        if line.suspect:
            line.fallback = True
            count += 1
    return count


# ---------------------------------------------------------------------------
# Finalising times
# ---------------------------------------------------------------------------

def _word_weight(w: Word) -> float:
    return max(1.0, float(len(match_key(w.text)) or 1))


def _tokens_to_words(line: Line) -> None:
    """Word times from token times (aligned words only)."""
    k = 0
    for w in line.words:
        w.t = w.e = w.p = None
        w.interpolated = False
        if not w.aligned:
            continue
        ts, es, ps = [], [], []
        for _ in w.tokens:
            if k < len(line.tok_t) and line.tok_t[k] is not None:
                ts.append(line.tok_t[k])
                es.append(line.tok_e[k])
                ps.append(line.tok_p[k] or 0.0)
            k += 1
        if ts:
            w.t, w.e, w.p = min(ts), max(es), sum(ps) / len(ps)


def _cap_durations(line: Line) -> None:
    timed = [w for w in line.words if w.t is not None]
    if not timed:
        return
    durs = sorted(w.e - w.t for w in timed)
    med = durs[len(durs) // 2]
    first, last = timed[0], timed[-1]
    for w in timed:
        d = w.e - w.t
        if w is first and len(timed) > 1:
            # DTW tends to stretch a line's first word back over the pause
            # before it: keep its end (where the next word starts), move its start.
            if d > FIRST_WORD_SLACK and d > FIRST_WORD_FACTOR * med:
                w.t = w.e - max(MIN_WORD, min(WORD_MAX, FIRST_WORD_FACTOR * med, FIRST_WORD_SLACK))
                d = w.e - w.t
            if d > WORD_MAX:
                w.t = w.e - WORD_MAX
        elif w is last and len(timed) > 1:
            # ... and the last word forward over the pause after it. A held
            # last note is real, so this cut is gentler than the first word's.
            if d > LAST_WORD_SLACK and d > LAST_WORD_FACTOR * med:
                w.e = w.t + max(LAST_WORD_SLACK, min(WORD_MAX, LAST_WORD_FACTOR * med))
                d = w.e - w.t
            if d > WORD_MAX:
                w.e = w.t + WORD_MAX
        elif d > WORD_MAX:
            w.e = w.t + WORD_MAX


def _place_run(run: List[Word], lo: float, hi: float) -> None:
    """Spread untimed words over [lo, hi] by length."""
    weights = [_word_weight(w) for w in run]
    total = sum(weights)
    acc = lo
    for w, wt in zip(run, weights):
        nxt = acc + (hi - lo) * wt / total
        w.t, w.e = acc, nxt
        w.interpolated = True
        w.p = None
        acc = nxt


def _fill_words(line: Line, lo: float, hi: float) -> None:
    """Give every untimed word in a line a slot between its timed neighbours.

    ``lo``/``hi`` bound the line (previous line's end, next line's start).
    """
    words = line.words
    n = len(words)
    i = 0
    while i < n:
        if words[i].t is not None:
            i += 1
            continue
        j = i
        while j < n and words[j].t is None:
            j += 1
        run = words[i:j]
        prev = words[i - 1] if i > 0 else None
        nxt = words[j] if j < n else None
        need = len(run) * MIN_WORD
        est = sum(SEC_PER_WORD * min(2.0, _word_weight(w) / 4.0 + 0.5) for w in run)
        if prev is None and nxt is None:
            left, right = lo, min(hi, lo + est)
        elif prev is None:
            right = nxt.t
            left = max(lo, right - est)
        elif nxt is None:
            left = prev.e
            right = min(hi, left + est)
        else:
            # Right after the word they follow (where an echo or ad-lib is
            # heard), at about their natural length: a short "(yeah)" must not
            # stay lit through a whole pause before the next sung word.
            left = prev.e
            right = min(nxt.t, left + max(need, est * ADLIB_GAP_FACTOR))
        if right - left < need:
            # borrow from the neighbouring words (at most half of each)
            if prev is not None:
                can = max(0.0, (prev.e - prev.t) - max(MIN_WORD, (prev.e - prev.t) / 2))
                take = min(can, need - (right - left))
                prev.e -= take
                left = prev.e
            if right - left < need and nxt is not None:
                can = max(0.0, (nxt.e - nxt.t) - max(MIN_WORD, (nxt.e - nxt.t) / 2))
                take = min(can, need - (right - left))
                nxt.t += take
                right = nxt.t
            if right - left < need:
                if prev is None and nxt is not None:
                    left = max(lo, right - need)
                elif nxt is None and prev is not None:
                    right = min(hi, left + need) if hi - left >= need else left + need
        if right <= left:
            right = left + MIN_SQUEEZE * len(run)
        _place_run(run, left, right)
        i = j


def _squeeze(words: List[Word], lo: float, hi: float) -> None:
    """Make words ordered, non-overlapping, >= MIN_WORD, inside [lo, hi]."""
    n = len(words)
    if not n:
        return
    span = hi - lo
    min_d = MIN_WORD if span >= n * MIN_WORD else max(MIN_SQUEEZE, span / n) if span > 0 else MIN_SQUEEZE
    # forward pass: starts not before the previous end, durations >= min_d
    floor = lo
    for w in words:
        w.t = max(w.t, floor)
        w.e = max(w.e, w.t + min_d)
        floor = w.e
    # backward pass: keep inside hi
    ceil = max(hi, lo + n * min_d)
    for w in reversed(words):
        if w.e > ceil:
            w.e = ceil
        if w.t > w.e - min_d:
            w.t = w.e - min_d
        ceil = w.t
    # one more forward pass in case the backward pass crossed lo
    floor = lo
    for w in words:
        if w.t < floor:
            w.t = floor
        if w.e < w.t + min_d:
            w.e = w.t + min_d
        floor = w.e


def finalize(lines: List[Line], duration: Optional[float]) -> List[dict]:
    """Final times for every line; returns the record's ``lines`` list."""
    dur = duration if duration and duration > 0 else None
    # 1) word times from tokens, caps
    for line in lines:
        _tokens_to_words(line)
        if line.fallback:
            continue
        _cap_durations(line)
    # 2) line spans: timed lines first
    spans: List[Optional[tuple]] = []
    for line in lines:
        timed = [w for w in line.words if w.t is not None]
        if line.fallback or not timed or not line.ok:
            spans.append(None)
        else:
            spans.append((min(w.t for w in timed), max(w.e for w in timed)))
    # 3) untimed lines get LRCLIB anchors or interpolation between neighbours
    n = len(lines)
    for i, line in enumerate(lines):
        if spans[i] is not None:
            continue
        line.fallback = True
    i = 0
    while i < n:
        if spans[i] is not None:
            i += 1
            continue
        j = i
        while j < n and spans[j] is None:
            j += 1
        prev_end = spans[i - 1][1] if i > 0 else 0.0
        next_start = spans[j][0] if j < n else (dur if dur else None)
        _place_untimed_lines(lines, i, j, prev_end, next_start, spans, dur)
        i = j
    # 4) one pass in order: every line starts at or after the previous line's
    #    end, and its words sit inside it, ordered, none shorter than MIN_WORD
    #    where there's room (MIN_SQUEEZE where there really isn't).
    out = []
    prev_e = 0.0
    for i, line in enumerate(lines):
        t, e = spans[i]
        next_t = spans[i + 1][0] if i + 1 < n else dur
        t = max(t, prev_e)
        words_out = None
        if not line.fallback and line.ok:
            ws = line.words
            hi = next_t if next_t is not None else max(e, t) + 30.0
            _fill_words(line, prev_e, max(hi, t + MIN_WORD))
            # line bounds now include ad-libs placed around the sung words
            t = max(prev_e, min(t, min(w.t for w in ws)))
            e = max(e, max(w.e for w in ws))
            # Overlap with the next line usually means this line's last word was
            # stretched over the next one's start: trim that word, but never so
            # far that the line has to be crammed (then the next line moves).
            last_start = max(t, max(w.t for w in ws))
            e = min(e, max(hi, last_start + MIN_WORD))
            _squeeze(ws, t, max(e, t + MIN_SQUEEZE * len(ws)))
            t, e = ws[0].t, ws[-1].e
            words_out = [{"t": _r(w.t), "e": _r(w.e), "w": w.text} for w in ws]
        else:
            hi = next_t if next_t is not None else e
            e = min(e, max(hi, t + MIN_WORD))
            e = max(e, t + MIN_SQUEEZE)
        line.t, line.e = t, e
        prev_e = e
        out.append({
            "t": _r(t),
            "e": _r(e),
            "text": line.text,
            "words": words_out,
            "conf": round(line.conf, 2),
            "stanza": bool(line.stanza),
        })
    return out


def _estimate(line: Line) -> float:
    return max(1.0, SEC_PER_WORD * len(line.words) + 0.4)


def _place_untimed_lines(lines, i, j, prev_end, next_start, spans, dur):
    """Times for lines i..j-1 that have no usable word timing."""
    k = i
    while k < j:
        line = lines[k]
        if line.anchor is not None:
            t = max(line.anchor, prev_end)
            if next_start is not None:
                # never past the next timed line (LRCLIB times can run late or
                # out of order); leave room for the rest of this run
                t = max(prev_end, min(t, next_start - MIN_WORD * (j - k)))
            limit = line.anchor_next if line.anchor_next is not None else t + _estimate(line) * 2.5
            if next_start is not None:
                limit = min(limit, next_start)
            e = min(limit, t + max(_estimate(line) * 2.5, 1.0))
            if e <= t:
                e = t + MIN_WORD
            spans[k] = (t, e)
            prev_end = e
            k += 1
            continue
        # interpolate the run of un-anchored lines up to the next anchored one
        m = k
        while m < j and lines[m].anchor is None:
            m += 1
        right = lines[m].anchor if m < j else next_start
        ests = [_estimate(lines[x]) for x in range(k, m)]
        total = sum(ests)
        if right is None:
            right = prev_end + total
        avail = max(0.0, right - prev_end)
        if avail >= total:
            # natural lengths: a leading run ends where the first timed line
            # starts; any other run starts right after the previous line
            start = max(0.0, right - total) if k == 0 else prev_end
            scale = 1.0
        else:
            start = prev_end
            scale = avail / total if total else 0.0
        acc = start
        for x, est in zip(range(k, m), ests):
            d = max(MIN_WORD, est * scale)
            spans[x] = (acc, acc + d)
            acc += d
        prev_end = acc
        k = m


def _r(x: Optional[float]) -> Optional[float]:
    if x is None:
        return None
    return round(float(x) + 0.0, 3)


# ---------------------------------------------------------------------------
# Transcription (no lyrics text known)
# ---------------------------------------------------------------------------

_HALLUCINATIONS = (
    "thank you for watching", "thanks for watching", "subscribe", "like and subscribe",
    "please subscribe", "subtitles by", "amara org", "translated by",
)
TRANSCRIBE_MIN_P = 0.15     # lines below this mean probability are dropped
TRANSCRIBE_MAX_WORDS = 12   # longer segments are split at their widest pause
TRANSCRIBE_STANZA_GAP = 3.5


def lines_from_transcription(segments: Iterable[dict], duration: Optional[float]):
    """Record lines from transcribed segments [{words:[{w,t,e,p}]}].

    Returns ``(record_lines, Line objects)``.
    """
    groups: List[List[dict]] = []
    for seg in segments or []:
        words = []
        for w in (seg or {}).get("words") or []:
            text = clean_display(str(w.get("w", w.get("word", "")) or ""))
            t, e = _num(w.get("t", w.get("start"))), _num(w.get("e", w.get("end")))
            p = _num(w.get("p", w.get("probability"))) or 0.0
            if not text or not match_key(text) or t is None or e is None:
                continue
            if set(text) <= set("♪♫♬#*-"):
                continue
            words.append({"w": text, "t": t, "e": max(e, t), "p": max(0.0, min(1.0, p))})
        if words:
            groups.extend(_split_long(words))
    out_lines: List[Line] = []
    prev_end = None
    for words in groups:
        text = " ".join(w["w"] for w in words)
        key = match_key(text)
        if any(match_key(h) in key for h in _HALLUCINATIONS) and len(words) <= 8:
            continue
        mean_p = sum(w["p"] for w in words) / len(words)
        if mean_p < TRANSCRIBE_MIN_P:
            continue
        ws = [Word(text=w["w"], tokens=[w["w"]], aligned=True) for w in words]
        line = Line(text=text, words=ws)
        _mark_aligned(line)
        line.tok_t = [w["t"] for w in words]
        line.tok_e = [w["e"] for w in words]
        line.tok_p = [w["p"] for w in words]
        evaluate_line(line, duration)
        start = words[0]["t"]
        line.stanza = bool(out_lines) and prev_end is not None and start - prev_end >= TRANSCRIBE_STANZA_GAP
        prev_end = words[-1]["e"]
        out_lines.append(line)
    return finalize(out_lines, duration), out_lines


def _split_long(words: List[dict]) -> List[List[dict]]:
    if len(words) <= TRANSCRIBE_MAX_WORDS:
        return [words]
    # split at the widest pause in the middle half
    lo, hi = len(words) // 4, len(words) - len(words) // 4
    best, best_gap = None, -1.0
    for k in range(max(1, lo), min(len(words) - 1, hi) + 1):
        gap = words[k]["t"] - words[k - 1]["e"]
        if gap > best_gap:
            best, best_gap = k, gap
    if best is None:
        best = len(words) // 2
    return _split_long(words[:best]) + _split_long(words[best:])


# ---------------------------------------------------------------------------
# The timed record
# ---------------------------------------------------------------------------

def quality(lines: Sequence[Line]) -> float:
    """Share of lyric lines whose words we trust (0..1)."""
    real = [ln for ln in lines if ln.aligned_tokens]
    if not real:
        return 0.0
    return sum(1 for ln in real if ln.ok and not ln.fallback) / len(real)


def overall_conf(record_lines: Sequence[dict]) -> Optional[float]:
    vals = [ln["conf"] for ln in record_lines if ln.get("conf") is not None]
    if not vals:
        return None
    return round(sum(vals) / len(vals), 2)


def build_record(track_id: str, duration: Optional[float], text_source: str, lines: List[dict],
                 engine: dict, created_at_ms: int) -> dict:
    return {
        "version": 1,
        "trackId": track_id,
        "duration": _r(duration) if duration else None,
        "textSource": text_source,
        "timing": "words",
        "offsetMs": 0,
        "lines": lines,
        "engine": engine,
        "createdAt": int(created_at_ms),
    }


# ---------------------------------------------------------------------------
# The whole flow for known lyrics (the worker supplies the aligner)
# ---------------------------------------------------------------------------

@dataclass
class TimingResult:
    lines: List[dict]                 # the record's "lines"
    parsed: List[Line]
    quality: float                    # share of lyric lines with trusted words
    anchors: dict                     # what the LRCLIB cross-check did
    stats: dict


def time_text(text: Optional[str], synced: Optional[Sequence[dict]], duration: Optional[float],
              align, log=None) -> TimingResult:
    """Time known lyrics.

    ``align(lines, start, end)`` runs the aligner on one string per line and
    returns word dicts ``{word|w, start|t, end|e, probability|p}`` in song
    time; ``start``/``end`` are None for the whole song, or a window (seconds)
    to re-align a few lines in. An exception from a window re-alignment only
    loses that window; one from the whole-song alignment propagates.
    """
    log = log or (lambda message: None)
    lines = parse_lyrics(text)
    anchors = {"used": False, "offset": 0.0, "matched": 0, "regions": 0, "fallbacks": 0, "dropped": 0,
               "reason": ""}
    if not lines:
        return TimingResult([], lines, 0.0, anchors, {"tokens": 0, "words": 0, "matched": 0})
    texts = alignment_lines(lines)
    words = align(texts, None, None) if texts else []
    stats = apply_alignment(lines, words, duration=duration)

    plan = plan_anchors(lines, synced, duration)
    anchors.update(used=plan.used, offset=round(plan.offset, 3), matched=plan.matched, reason=plan.reason,
                   dropped=plan.dropped)
    if plan.used:
        for region in plan.regions:
            try:
                rwords = align(region["text"], region["start"], region["end"])
            except Exception as err:  # one window failing only loses that window
                log("re-aligning %.1f-%.1f s failed: %s" % (region["start"], region["end"], err))
                continue
            apply_alignment(lines, rwords, only=region["lines"], duration=duration)
            anchors["regions"] += 1
        anchors["fallbacks"] = resolve_anchors(lines)
    out = finalize(lines, duration)
    return TimingResult(out, lines, quality(lines), anchors, stats)


def transcript_similarity(lines: Sequence[Line], transcript: Sequence[dict]) -> float:
    """How much of a transcription appears, in order, in the given lyrics (0..1).

    Used to tell "the aligner struggled" (the words are right, the audio is
    hard) from "these are the wrong lyrics" (another song or version).
    """
    ours = [match_key(tok) for ln in lines for w in ln.words for tok in w.tokens]
    ours = [k for k in ours if k]
    theirs = [match_key(tok) for ln in transcript for tok in str(ln.get("text") or "").split()]
    theirs = [k for k in theirs if k]
    if not ours or not theirs:
        return 0.0
    sm = difflib.SequenceMatcher(None, ours, theirs, autojunk=False)
    same = sum(b.size for b in sm.get_matching_blocks())
    return same / len(theirs)


def count_words(record_lines: Sequence[dict]) -> int:
    return sum(len(ln["words"]) for ln in record_lines if ln.get("words"))


def check_record(record: dict) -> List[str]:
    """Problems with a timed record (empty list when it's sound)."""
    problems = []
    lines = record.get("lines") or []
    prev_t = -1.0
    prev_e = -1.0
    for i, ln in enumerate(lines):
        t, e = ln.get("t"), ln.get("e")
        if t is None or e is None:
            problems.append("line %d has no times" % i)
            continue
        if e < t:
            problems.append("line %d ends before it starts" % i)
        if t < prev_t:
            problems.append("line %d starts before line %d" % (i, i - 1))
        if t < prev_e - 1e-6:
            problems.append("line %d overlaps line %d" % (i, i - 1))
        prev_t, prev_e = t, e
        words = ln.get("words")
        if words is None:
            continue
        if " ".join(w["w"] for w in words) != ln.get("text"):
            problems.append("line %d words do not rebuild its text" % i)
        wp = t
        for k, w in enumerate(words):
            if w["e"] - w["t"] <= 0:
                problems.append("line %d word %d has no length" % (i, k))
            if w["t"] < wp - 1e-6:
                problems.append("line %d word %d is out of order" % (i, k))
            if w["t"] < t - 1e-6 or w["e"] > e + 1e-6:
                problems.append("line %d word %d is outside its line" % (i, k))
            if w["e"] - w["t"] > WORD_MAX + 1e-6:
                problems.append("line %d word %d is too long" % (i, k))
            wp = w["e"]
    return problems
