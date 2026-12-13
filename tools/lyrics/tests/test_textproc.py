"""Tests for textproc: parsing, mapping, anchors, finalising, transcription."""

import random
import time
import unittest

from helpers import SONG, aligner_output, fake_align_from, flat_tokens, true_times
import textproc as tp


def texts(lines):
    return [ln.text for ln in lines]


class ParsingTests(unittest.TestCase):
    def setUp(self):
        self.lines = tp.parse_lyrics(SONG)

    def test_headers_are_dropped_and_start_stanzas(self):
        t = texts(self.lines)
        self.assertNotIn("[Intro: Lil Nobody]", t)
        self.assertFalse(any(x.startswith("[") for x in t))
        self.assertEqual(t[0], "Yeah, yeah (yeah)")
        self.assertFalse(self.lines[0].stanza, "the first line never starts a stanza")
        woke = t.index("Woke up at noon with a plan and a pen (skrrt)")
        self.assertTrue(self.lines[woke].stanza)
        self.assertFalse(self.lines[woke + 1].stanza)
        chorus = t.index("We don't sleep, we just ride through the night (ride)")
        self.assertTrue(self.lines[chorus].stanza)

    def test_label_with_lyric_keeps_the_lyric(self):
        t = texts(self.lines)
        # "Chorus: we don't sleep (x2)" is a sung line with a label, twice
        self.assertEqual(t.count("we don't sleep"), 2)
        i = t.index("we don't sleep")
        self.assertFalse(self.lines[i].stanza)
        self.assertFalse(self.lines[i + 1].stanza)

    def test_bare_labels_and_credits(self):
        for header in ["Hook", "(Chorus)", "Verse 2:", "{Outro x2}", "Pre-Chorus", "[Bridge]",
                       "Verse 1: Lil Nobody & Big Somebody", "(Chorus: Both)", "Bridge: J. Doe ft. K-9"]:
            self.assertTrue(tp.is_header(header), header)
        for lyric in ["Break it down now", "Part of me", "Intro: yeah we in here", "hook me up"]:
            self.assertFalse(tp.is_header(lyric), lyric)
        self.assertEqual(tp.split_label("Intro: yeah we in here"), (False, "yeah we in here"))

    def test_blank_lines_make_one_stanza_break(self):
        lines = tp.parse_lyrics("one two\n\n\n\nthree four\r\nfive six\r\n")
        self.assertEqual(texts(lines), ["one two", "three four", "five six"])
        self.assertEqual([ln.stanza for ln in lines], [False, True, False])

    def test_header_without_blank_line_still_breaks(self):
        lines = tp.parse_lyrics("one two\n[Chorus]\nthree four")
        self.assertEqual([ln.stanza for ln in lines], [False, True])

    def test_inline_adlibs_are_shown_but_not_aligned(self):
        line = next(ln for ln in self.lines if ln.text.startswith("Woke up"))
        skrrt = line.words[-1]
        self.assertEqual(skrrt.text, "(skrrt)")
        self.assertTrue(skrrt.adlib)
        self.assertFalse(skrrt.aligned)
        self.assertNotIn("skrrt", line.align_text())
        self.assertEqual(line.align_text(), "Woke up at noon with a plan and a pen")

    def test_adlib_only_lines_are_aligned(self):
        line = next(ln for ln in self.lines if ln.text == "(Ayy, ayy)")
        self.assertTrue(line.adlib_only)
        self.assertEqual(line.aligned_tokens, ["Ayy", "ayy"])

    def test_multiword_adlib(self):
        line = tp.parse_lyrics("Y'all can't see me (in the fog) yeah")[0]
        self.assertEqual([w.adlib for w in line.words], [False, False, False, False, True, True, True, False])
        self.assertEqual(line.aligned_tokens, ["Y'all", "can't", "see", "me", "yeah"])

    def test_unbalanced_bracket_does_not_crash(self):
        line = tp.parse_lyrics("I'm on the road (yeah yeah")[0]
        self.assertEqual(line.text, "I'm on the road (yeah yeah")
        self.assertEqual(line.aligned_tokens, ["I'm", "on", "the", "road"])
        line = tp.parse_lyrics("yeah) I'm back")[0]
        self.assertTrue(line.aligned_tokens)

    def test_curly_quotes_display_kept_tokens_straight(self):
        line = next(ln for ln in self.lines if ln.text.startswith("Mama said"))
        self.assertIn("“slow", line.text)
        self.assertIn("I’m", line.text)
        self.assertIn("slow", line.aligned_tokens)
        self.assertIn("I'm", line.aligned_tokens)
        self.assertTrue(line.align_text().endswith("movin' too fast"))  # the "(too fast)" ad-lib is left out

    def test_censored_words(self):
        self.assertEqual(tp.align_tokens("F*ck"), ["fuck"])
        self.assertEqual(tp.align_tokens("sh**t"), ["shit"])
        self.assertEqual(tp.align_tokens("b!tch,"), ["bitch"])
        self.assertEqual(tp.align_tokens("ca$h"), ["cash"])
        self.assertEqual(tp.align_tokens("d**n"), ["damn"])
        self.assertEqual(tp.align_tokens("a$$"), ["ass"])
        self.assertEqual(tp.align_tokens("$$$"), [])
        # not in the list: the mask characters just go
        self.assertEqual(tp.align_tokens("w**d"), ["wd"])
        # an exclamation at the end is punctuation, not a mask
        self.assertEqual(tp.align_tokens("Wow!"), ["Wow"])

    def test_censored_word_display_is_unchanged(self):
        line = next(ln for ln in self.lines if ln.text.startswith("F*ck"))
        self.assertEqual(line.words[0].text, "F*ck")
        self.assertEqual(line.words[0].tokens, ["fuck"])

    def test_numbers(self):
        self.assertEqual(tp.align_tokens("24/7"), ["24/7"])
        self.assertEqual(tp.align_tokens("'09,"), ["'09"])
        self.assertEqual(tp.align_tokens("$100"), ["100"])
        self.assertEqual(tp.align_tokens("2.0"), ["2.0"])
        self.assertEqual(tp.align_tokens("100%"), ["100"])

    def test_contractions_and_dashes(self):
        self.assertEqual(tp.align_tokens("'Cause"), ["'Cause"])
        self.assertEqual(tp.align_tokens("goin',"), ["goin'"])
        self.assertEqual(tp.align_tokens("Y'all"), ["Y'all"])
        self.assertEqual(tp.align_tokens("mom—I"), ["mom", "I"])
        self.assertEqual(tp.align_tokens("Two-tone"), ["Two-tone"])
        self.assertEqual(tp.align_tokens("..."), [])
        self.assertEqual(tp.align_tokens("drip..."), ["drip"])
        self.assertEqual(tp.align_tokens("—"), [])
        self.assertEqual(tp.align_tokens("'quoted'"), ["quoted"])

    def test_dash_word_stays_one_display_word(self):
        line = next(ln for ln in self.lines if ln.text.startswith("Sh*t got real"))
        word = next(w for w in line.words if w.text.startswith("mom"))
        self.assertEqual(word.text, "mom—I")
        self.assertEqual(word.tokens, ["mom", "I"])

    def test_repeat_marks(self):
        lines = tp.parse_lyrics("first line\n\nride out (x3)\nback home [2x]\ngo x2\nstop 2x")
        self.assertEqual(texts(lines), ["first line", "ride out", "ride out", "ride out",
                                        "back home", "back home", "go", "go", "stop", "stop"])
        self.assertEqual([ln.stanza for ln in lines][:4], [False, True, False, False])
        lines = tp.parse_lyrics("again and again (x12)")
        self.assertEqual(len(lines), tp.MAX_REPEAT)
        # a lone mark is not a line to repeat
        self.assertEqual(texts(tp.parse_lyrics("(x2)")), ["(x2)"])

    def test_unknown_marker_and_odd_spaces(self):
        lines = tp.parse_lyrics("I got the [?] in the back​ seat")
        self.assertEqual(texts(lines), ["I got the in the back seat"])

    def test_words_rebuild_text(self):
        for ln in self.lines:
            self.assertEqual(" ".join(w.text for w in ln.words), ln.text)

    def test_empty_and_none(self):
        self.assertEqual(tp.parse_lyrics(None), [])
        self.assertEqual(tp.parse_lyrics(""), [])
        self.assertEqual(tp.parse_lyrics("[Chorus]\n\n[Verse]"), [])

    def test_accents(self):
        line = tp.parse_lyrics("Mi corazón está en la calle")[0]
        self.assertIn("corazón", line.aligned_tokens)
        self.assertEqual(tp.match_key("Corazón!"), "corazon")

    def test_lines_without_tokens_stay_in_the_display(self):
        lines = tp.parse_lyrics("one two\n...\nthree")
        self.assertEqual(texts(lines), ["one two", "...", "three"])
        self.assertEqual(tp.alignment_lines(lines), ["one two", "three"])


class MappingTests(unittest.TestCase):
    def setUp(self):
        self.lines = tp.parse_lyrics(SONG)
        self.times, self.end = true_times(self.lines)
        self.duration = self.end + 10

    def assertTimed(self, li, ti, expected=None):
        ln = self.lines[li]
        self.assertIsNotNone(ln.tok_t[ti], (li, ti))
        if expected:
            self.assertAlmostEqual(ln.tok_t[ti], expected[0], places=3)
            self.assertAlmostEqual(ln.tok_e[ti], expected[1], places=3)

    def test_exact_output(self):
        stats = tp.apply_alignment(self.lines, aligner_output(self.lines, self.times), duration=self.duration)
        self.assertEqual(stats["matched"], stats["tokens"])
        for (li, ti), tt in self.times.items():
            self.assertTimed(li, ti, tt)
        for ln in self.lines:
            if ln.aligned_tokens:
                self.assertTrue(ln.ok, ln.text)
                self.assertAlmostEqual(ln.coverage, 1.0)

    def test_missing_words(self):
        drop = {(5, 1), (5, 2), (7, 0)}
        tp.apply_alignment(self.lines, aligner_output(self.lines, self.times, drop=drop, duration=self.duration),
                           duration=self.duration)
        for key in drop:
            self.assertIsNone(self.lines[key[0]].tok_t[key[1]])
        self.assertTimed(5, 0, self.times[(5, 0)])
        self.assertTimed(5, 3, self.times[(5, 3)])
        self.assertLess(self.lines[5].coverage, 1.0)

    def test_extra_words_are_ignored(self):
        extra = {(4, 2): "uh", (8, 0): "yeah", (8, 3): "what"}
        tp.apply_alignment(self.lines, aligner_output(self.lines, self.times, extra=extra), duration=self.duration)
        for (li, ti), tt in self.times.items():
            self.assertTimed(li, ti, tt)

    def test_misheard_words_still_map(self):
        mishear = {(4, 0): "Woken", (4, 3): "moon", (6, 2): "set"}
        tp.apply_alignment(self.lines, aligner_output(self.lines, self.times, mishear=mishear),
                           duration=self.duration)
        for key in mishear:
            self.assertTimed(key[0], key[1], self.times[key])
        # a misheard word counts for less
        self.assertLess(self.lines[4].tok_p[3], self.lines[4].tok_p[1])

    def test_merged_words(self):
        lines = tp.parse_lyrics("pull up town now")
        words = [{"word": " pull", "start": 1.0, "end": 1.2, "probability": 0.9},
                 {"word": " uptown", "start": 1.3, "end": 1.9, "probability": 0.9},
                 {"word": " now", "start": 2.0, "end": 2.3, "probability": 0.9}]
        tp.apply_alignment(lines, words)
        ln = lines[0]
        self.assertAlmostEqual(ln.tok_t[1], 1.3)
        self.assertAlmostEqual(ln.tok_e[2], 1.9)
        self.assertAlmostEqual(ln.tok_e[1], ln.tok_t[2])
        self.assertLess(ln.tok_e[1] - ln.tok_t[1], ln.tok_e[2] - ln.tok_t[2] + 1e-9)  # "up" < "town"

    def test_split_words(self):
        lines = tp.parse_lyrics("pull uptown now")
        words = [{"word": " pull", "start": 1.0, "end": 1.2, "probability": 0.9},
                 {"word": " up", "start": 1.3, "end": 1.5, "probability": 0.9},
                 {"word": " town", "start": 1.5, "end": 1.9, "probability": 0.9},
                 {"word": " now", "start": 2.0, "end": 2.3, "probability": 0.9}]
        tp.apply_alignment(lines, words)
        self.assertAlmostEqual(lines[0].tok_t[1], 1.3)
        self.assertAlmostEqual(lines[0].tok_e[1], 1.9)

    def test_failed_words_are_untimed(self):
        out = aligner_output(self.lines, self.times, drop={(0, 0)}, duration=self.duration)
        tp.apply_alignment(self.lines, out, duration=self.duration)
        self.assertIsNone(self.lines[0].tok_t[0])

    def test_repeated_hook_keeps_its_place(self):
        # The hook is sung twice; each copy must get its own times.
        hook = [i for i, ln in enumerate(self.lines) if ln.text.startswith("We don't sleep")]
        self.assertEqual(len(hook), 2)
        tp.apply_alignment(self.lines, aligner_output(self.lines, self.times), duration=self.duration)
        a, b = hook
        self.assertAlmostEqual(self.lines[a].tok_t[0], self.times[(a, 0)][0])
        self.assertAlmostEqual(self.lines[b].tok_t[0], self.times[(b, 0)][0])
        self.assertGreater(self.lines[b].tok_t[0], self.lines[a].tok_t[0] + 5)

    def test_repeated_hook_with_a_copy_missing_from_the_output(self):
        hook = [i for i, ln in enumerate(self.lines) if ln.text.startswith("We don't sleep")]
        a, b = hook
        drop = {(a, ti) for ti in range(len(self.lines[a].aligned_tokens))}
        tp.apply_alignment(self.lines, aligner_output(self.lines, self.times, drop=drop, duration=self.duration),
                           duration=self.duration)
        # the second copy keeps its own times; the first is untimed, not given the second's
        self.assertAlmostEqual(self.lines[b].tok_t[0], self.times[(b, 0)][0])
        self.assertFalse(self.lines[a].ok)

    def test_only_restricts_the_mapping(self):
        tp.apply_alignment(self.lines, aligner_output(self.lines, self.times), duration=self.duration)
        before = list(self.lines[1].tok_t)
        shifted = {k: (v[0] + 0.5, v[1] + 0.5) for k, v in self.times.items()}
        region = aligner_output(self.lines, shifted)
        region = [w for w in region if w["word"].strip() in self.lines[4].aligned_tokens]
        tp.apply_alignment(self.lines, region, only=[4], duration=self.duration)
        self.assertEqual(self.lines[1].tok_t, before)
        self.assertAlmostEqual(self.lines[4].tok_t[0], self.times[(4, 0)][0] + 0.5)

    def test_normalize_aligned_accepts_both_shapes_and_drops_junk(self):
        out = tp.normalize_aligned([
            {"word": " Hey", "start": 1, "end": 2, "probability": 0.5},
            {"w": "you", "t": 2, "e": 3, "p": 2.0},
            {"word": " ...", "start": 3, "end": 4},
            {"word": "x", "start": float("nan"), "end": 5},
            "junk", None,
        ])
        self.assertEqual([w["key"] for w in out], ["hey", "you", "x"])
        self.assertEqual(out[1]["p"], 1.0)
        self.assertIsNone(out[2]["t"])

    def test_large_disagreement_is_fast(self):
        rng = random.Random(3)
        vocab = ["money", "night", "ride", "city", "block", "paper", "grind", "slow", "fast", "pull"]
        ours = [rng.choice(vocab) for _ in range(900)]
        theirs = [rng.choice(vocab) for _ in range(900)]
        started = time.time()
        pairs = tp.match_sequences(ours, theirs)
        self.assertLess(time.time() - started, 10)
        used = [i for p in pairs for i in p[0]]
        self.assertEqual(used, sorted(used), "pairs keep our order")


class ConfidenceTests(unittest.TestCase):
    def _line(self, times, p=0.8):
        ln = tp.parse_lyrics(" ".join("w%d" % i for i in range(len(times))))[0]
        ln.tok_t = [t for t, _ in times]
        ln.tok_e = [e for _, e in times]
        ln.tok_p = [p] * len(times)
        tp.evaluate_line(ln, 300)
        return ln

    def test_good_line(self):
        self.assertTrue(self._line([(1 + i * 0.3, 1.25 + i * 0.3) for i in range(6)]).ok)

    def test_low_probability(self):
        self.assertFalse(self._line([(1 + i * 0.3, 1.25 + i * 0.3) for i in range(6)], p=0.02).ok)

    def test_low_coverage(self):
        times = [(1 + i * 0.3, 1.25 + i * 0.3) for i in range(6)]
        times[1] = times[2] = times[3] = (None, None)
        self.assertFalse(self._line(times).ok)

    def test_crammed_words(self):
        ln = self._line([(10 + i * 0.03, 10.02 + i * 0.03) for i in range(8)])
        self.assertFalse(ln.ok)
        self.assertLess(ln.conf, 0.5)

    def test_torn_line(self):
        times = [(1 + i * 0.3, 1.25 + i * 0.3) for i in range(3)] + [(30 + i * 0.3, 30.25 + i * 0.3) for i in range(3)]
        self.assertFalse(self._line(times).ok)

    def test_zero_length_words_fail(self):
        ln = self._line([(5, 5)] * 4 + [(6, 6.3)])
        self.assertLess(ln.coverage, 0.5)


def run_flow(lines_text, times, duration, synced=None, **kw):
    lines = tp.parse_lyrics(lines_text)
    align = fake_align_from(lines, times, **kw)
    return tp.time_text(lines_text, synced, duration, align)


class FinalizeTests(unittest.TestCase):
    def setUp(self):
        self.lines = tp.parse_lyrics(SONG)
        self.times, self.end = true_times(self.lines, seed=7)
        self.duration = self.end + 8

    def finalize(self, **kw):
        tp.apply_alignment(self.lines, aligner_output(self.lines, self.times, **kw), duration=self.duration)
        out = tp.finalize(self.lines, self.duration)
        self.assertEqual(tp.check_record({"lines": out}), [])
        return out

    def test_clean_alignment(self):
        out = self.finalize()
        self.assertEqual(len(out), len(self.lines))
        for rec, ln in zip(out, self.lines):
            self.assertIsNotNone(rec["words"], rec["text"])
            self.assertEqual(" ".join(w["w"] for w in rec["words"]), rec["text"])
            self.assertEqual(rec["stanza"], ln.stanza)
        # sung words keep their aligned times
        for li, ln in enumerate(self.lines):
            sung = [rec for rec, word in zip(out[li]["words"], ln.words) if word.aligned]
            starts = [self.times[(li, ti)][0] for ti in range(len(ln.aligned_tokens))]
            if len(sung) == len(starts):  # one token per display word
                for rec, t in zip(sung, starts):
                    self.assertAlmostEqual(rec["t"], t, places=2)

    def test_monotonic_inside_bounds_minimum_length(self):
        out = self.finalize(drop={(4, 2), (6, 0), (6, 1)})
        prev_e = 0
        for rec in out:
            self.assertGreaterEqual(rec["t"], prev_e)
            prev_e = rec["e"]
            for w in rec["words"] or []:
                self.assertGreaterEqual(w["e"] - w["t"], tp.MIN_WORD - 1e-3)
                self.assertGreaterEqual(w["t"], rec["t"])
                self.assertLessEqual(w["e"], rec["e"])

    def test_adlib_follows_its_word_with_a_natural_length(self):
        out = self.finalize()
        rec = next(r for r in out if r["text"].startswith("Woke up"))
        pen, skrrt = rec["words"][-2], rec["words"][-1]
        self.assertEqual(skrrt["w"], "(skrrt)")
        self.assertGreaterEqual(skrrt["t"], pen["e"] - 1e-6)
        self.assertLess(skrrt["e"] - skrrt["t"], 1.2)

    def test_adlib_in_a_long_pause_stays_short(self):
        lines = tp.parse_lyrics("pull up (skrrt) right now")
        words = [{"word": " pull", "start": 1.0, "end": 1.3, "probability": 0.9},
                 {"word": " up", "start": 1.35, "end": 1.6, "probability": 0.9},
                 {"word": " right", "start": 6.0, "end": 6.3, "probability": 0.9},
                 {"word": " now", "start": 6.35, "end": 6.7, "probability": 0.9}]
        tp.apply_alignment(lines, words, duration=20)
        out = tp.finalize(lines, 20)
        skrrt = out[0]["words"][2]
        self.assertAlmostEqual(skrrt["t"], 1.6, places=2)
        self.assertLess(skrrt["e"] - skrrt["t"], 1.0)
        self.assertEqual(tp.check_record({"lines": out}), [])

    def test_adlib_with_no_room_borrows_from_neighbours(self):
        lines = tp.parse_lyrics("pull up (skrrt) right now")
        words = [{"word": " pull", "start": 1.0, "end": 1.3, "probability": 0.9},
                 {"word": " up", "start": 1.3, "end": 1.8, "probability": 0.9},
                 {"word": " right", "start": 1.8, "end": 2.3, "probability": 0.9},
                 {"word": " now", "start": 2.3, "end": 2.7, "probability": 0.9}]
        tp.apply_alignment(lines, words, duration=20)
        out = tp.finalize(lines, 20)
        self.assertEqual(tp.check_record({"lines": out}), [])
        skrrt = out[0]["words"][2]
        self.assertGreaterEqual(skrrt["e"] - skrrt["t"], tp.MIN_WORD - 1e-3)

    def test_low_confidence_lines_have_no_words(self):
        li = 5
        drop = {(li, ti) for ti in range(len(self.lines[li].aligned_tokens) - 1)}
        out = self.finalize(drop=drop, duration=self.duration)
        self.assertIsNone(out[li]["words"])
        self.assertLess(out[li]["conf"], tp.LOW_CONF)
        # it still gets a time between its neighbours
        self.assertGreaterEqual(out[li]["t"], out[li - 1]["e"])
        self.assertLessEqual(out[li]["e"], out[li + 1]["t"])

    def test_stretched_first_word_is_cut(self):
        lines = tp.parse_lyrics("yeah I been on the road")
        starts = [2.0, 8.5, 8.8, 9.1, 9.4, 9.7]
        words = [{"word": " " + w, "start": s, "end": s + 0.25 if i else 8.4, "probability": 0.9}
                 for i, (w, s) in enumerate(zip("yeah I been on the road".split(), starts))]
        tp.apply_alignment(lines, words, duration=30)
        out = tp.finalize(lines, 30)
        first = out[0]["words"][0]
        self.assertAlmostEqual(first["e"], 8.4, places=2)
        self.assertLessEqual(first["e"] - first["t"], tp.FIRST_WORD_SLACK + 1e-6)

    def test_stretched_last_word_is_cut_held_note_allowed(self):
        lines = tp.parse_lyrics("ride through the night")
        base = [(1.0, 1.25), (1.3, 1.55), (1.6, 1.85), (1.9, 12.0)]
        words = [{"word": " " + w, "start": s, "end": e, "probability": 0.9}
                 for w, (s, e) in zip("ride through the night".split(), base)]
        tp.apply_alignment(lines, words, duration=30)
        out = tp.finalize(lines, 30)
        night = out[0]["words"][-1]
        self.assertAlmostEqual(night["t"], 1.9)
        self.assertLessEqual(night["e"] - night["t"], tp.WORD_MAX + 1e-6)
        self.assertGreaterEqual(night["e"] - night["t"], tp.LAST_WORD_SLACK - 1e-6)

    def test_durations_are_capped(self):
        lines = tp.parse_lyrics("I been on it all day")
        spans = [(1, 1.2), (1.3, 1.5), (1.6, 9.0), (9.1, 9.3), (9.4, 9.6), (9.7, 9.9)]
        words = [{"word": " " + w, "start": s, "end": e, "probability": 0.9}
                 for w, (s, e) in zip("I been on it all day".split(), spans)]
        tp.apply_alignment(lines, words, duration=30)
        out = tp.finalize(lines, 30)
        for w in out[0]["words"]:
            self.assertLessEqual(w["e"] - w["t"], tp.WORD_MAX + 1e-6)

    def test_overlapping_lines_trim_the_stretched_last_word(self):
        lines = tp.parse_lyrics("first line here now\nsecond line starts")
        w = lambda s, a, b: {"word": " " + s, "start": a, "end": b, "probability": 0.9}
        words = [w("first", 1, 1.3), w("line", 1.35, 1.6), w("here", 1.65, 1.9), w("now", 1.95, 3.5),
                 w("second", 3.0, 3.3), w("line", 3.35, 3.6), w("starts", 3.65, 3.9)]
        tp.apply_alignment(lines, words, duration=30)
        out = tp.finalize(lines, 30)
        self.assertEqual(tp.check_record({"lines": out}), [])
        self.assertAlmostEqual(out[0]["e"], 3.0, places=3)
        self.assertAlmostEqual(out[1]["t"], 3.0, places=3)

    def test_untimed_lines_are_interpolated(self):
        lines = tp.parse_lyrics("a b c d\ne f g h\ni j k l\nm n o p")
        w = lambda s, a: {"word": " " + s, "start": a, "end": a + 0.25, "probability": 0.9}
        words = [w(x, 1 + i * 0.3) for i, x in enumerate("a b c d".split())]
        words += [w(x, 20 + i * 0.3) for i, x in enumerate("m n o p".split())]
        tp.apply_alignment(lines, words, duration=40)
        out = tp.finalize(lines, 40)
        self.assertEqual(tp.check_record({"lines": out}), [])
        self.assertIsNone(out[1]["words"])
        self.assertIsNone(out[2]["words"])
        self.assertGreaterEqual(out[1]["t"], out[0]["e"])
        self.assertLess(out[2]["e"], 20.0 + 1e-6)

    def test_leading_untimed_lines_end_before_the_first_timed_line(self):
        lines = tp.parse_lyrics("intro words here\nmain line goes now")
        words = [{"word": " " + x, "start": 30 + i * 0.3, "end": 30.25 + i * 0.3, "probability": 0.9}
                 for i, x in enumerate("main line goes now".split())]
        tp.apply_alignment(lines, words, duration=60)
        out = tp.finalize(lines, 60)
        self.assertEqual(tp.check_record({"lines": out}), [])
        self.assertLessEqual(out[0]["e"], 30.0)
        self.assertGreater(out[0]["t"], 20.0, "a leading run ends where singing starts")

    def test_nothing_aligned_at_all(self):
        lines = tp.parse_lyrics(SONG)
        tp.apply_alignment(lines, [], duration=200)
        out = tp.finalize(lines, 200)
        self.assertEqual(tp.check_record({"lines": out}), [])
        self.assertTrue(all(r["words"] is None for r in out))
        self.assertLessEqual(out[-1]["e"], 200)

    def test_everything_crammed_at_the_end(self):
        out = self.finalize(drop=set(self.times), duration=self.duration)
        self.assertTrue(all(r["words"] is None for r in out))

    def test_random_perturbations_keep_the_invariants(self):
        keys = sorted(self.times)
        for seed in range(25):
            rng = random.Random(seed)
            lines = tp.parse_lyrics(SONG)
            times = dict(self.times)
            # jitter, overlaps, swaps of neighbours' ends, stretched words
            for k in keys:
                t, e = times[k]
                t += rng.uniform(-0.4, 0.4)
                e = max(t, e + rng.uniform(-0.3, 2.5 if rng.random() < 0.1 else 0.3))
                times[k] = (round(t, 3), round(e, 3))
            # keep starts in order, as an aligner would
            prev = 0
            for k in keys:
                t, e = times[k]
                t = max(t, prev)
                times[k] = (t, max(e, t))
                prev = t
            drop = {k for k in keys if rng.random() < 0.15}
            mishear = {k: "zz" + str(rng.randint(0, 9)) for k in keys if rng.random() < 0.1}
            words = aligner_output(lines, times, drop=drop, mishear=mishear, prob=rng.uniform(0.05, 0.95),
                                   duration=self.duration)
            tp.apply_alignment(lines, words, duration=self.duration)
            out = tp.finalize(lines, self.duration)
            self.assertEqual(tp.check_record({"lines": out}), [], "seed %d" % seed)
            for rec in out:
                if rec["words"] is not None:
                    self.assertEqual(" ".join(w["w"] for w in rec["words"]), rec["text"])
                self.assertLessEqual(rec["e"], round(self.duration, 3))

    def test_times_are_rounded_to_milliseconds(self):
        out = self.finalize()
        for rec in out:
            self.assertEqual(rec["t"], round(rec["t"], 3))
            for w in rec["words"]:
                self.assertEqual(w["e"], round(w["e"], 3))


class AnchorTests(unittest.TestCase):
    def setUp(self):
        self.text = SONG
        self.lines = tp.parse_lyrics(SONG)
        self.times, self.end = true_times(self.lines, seed=11)
        self.duration = self.end + 10

    def synced(self, shift=0.0, only=None, noise=0.0, seed=0):
        rng = random.Random(seed)
        out = []
        for li, ln in enumerate(self.lines):
            if (li, 0) not in self.times or (only is not None and li not in only):
                continue
            t = self.times[(li, 0)][0] - shift + rng.uniform(-noise, noise)
            out.append({"t": round(max(0.0, t), 2), "text": ln.text})
        return out

    def test_agreeing_lrclib_changes_nothing(self):
        result = run_flow(self.text, self.times, self.duration, synced=self.synced(noise=0.3))
        self.assertTrue(result.anchors["used"])
        self.assertEqual(result.anchors["fallbacks"], 0)
        self.assertEqual(result.anchors["regions"], 0)
        self.assertTrue(all(r["words"] for r in result.lines))

    def test_constant_offset_is_measured(self):
        result = run_flow(self.text, self.times, self.duration, synced=self.synced(shift=2.5))
        self.assertTrue(result.anchors["used"])
        self.assertAlmostEqual(result.anchors["offset"], 2.5, places=1)
        self.assertEqual(result.anchors["fallbacks"], 0)

    def test_other_version_is_ignored(self):
        rng = random.Random(5)
        synced = [{"t": round(rng.uniform(0, self.duration), 2), "text": s["text"]} for s in self.synced()]
        synced.sort(key=lambda s: s["t"])
        result = run_flow(self.text, self.times, self.duration, synced=synced)
        self.assertFalse(result.anchors["used"])
        self.assertTrue(all(r["words"] for r in result.lines))

    def test_too_few_matching_lines(self):
        synced = [{"t": 3.0, "text": "something else entirely"}, {"t": 9.0, "text": "nothing like it"}]
        result = run_flow(self.text, self.times, self.duration, synced=synced)
        self.assertFalse(result.anchors["used"])

    def misplaced(self, li):
        """Times where line li was aligned 20 s too late (into the wrong part)."""
        bad = dict(self.times)
        for ti in range(len(self.lines[li].aligned_tokens)):
            t, e = bad[(li, ti)]
            bad[(li, ti)] = (t + 20, e + 20)
        return bad

    def test_misplaced_line_is_realigned_in_its_window(self):
        li = 6
        bad = self.misplaced(li)
        lines = tp.parse_lyrics(self.text)
        calls = []

        def align(texts, start=None, end=None):
            calls.append((start, end))
            src = bad if start is None else self.times
            out = aligner_output(lines, src)
            if start is not None:
                out = [w for w in out if w["start"] >= start and w["end"] <= end]
            return out

        result = tp.time_text(self.text, self.synced(noise=0.2), self.duration, align)
        self.assertTrue(result.anchors["used"])
        self.assertGreaterEqual(result.anchors["regions"], 1)
        self.assertIsNotNone(result.lines[li]["words"])
        self.assertAlmostEqual(result.lines[li]["t"], self.times[(li, 0)][0], places=1)
        self.assertEqual(tp.check_record({"lines": result.lines}), [])
        windowed = [c for c in calls if c[0] is not None]
        self.assertTrue(windowed)
        start, end = windowed[0]
        self.assertLessEqual(start, self.times[(li, 0)][0])
        self.assertGreaterEqual(end, self.times[(li, len(self.lines[li].aligned_tokens) - 1)][1] - 0.5)

    def test_line_that_still_disagrees_falls_back_to_lrclib(self):
        li = 6
        bad = self.misplaced(li)
        lines = tp.parse_lyrics(self.text)

        def align(texts, start=None, end=None):
            if start is not None:
                return []  # the window finds nothing
            return aligner_output(lines, bad)

        synced = self.synced(noise=0.1)
        result = tp.time_text(self.text, synced, self.duration, align)
        self.assertIsNone(result.lines[li]["words"])
        expected = next(s["t"] for s in synced if s["text"] == lines[li].text)
        self.assertAlmostEqual(result.lines[li]["t"], expected, delta=0.6)
        self.assertGreaterEqual(result.anchors["fallbacks"], 1)
        self.assertEqual(tp.check_record({"lines": result.lines}), [])

    def test_one_wrong_lrclib_time_does_not_override_the_aligner(self):
        for shift in (9.0, -9.0):
            synced = self.synced()
            li = 7
            k = next(i for i, s in enumerate(synced) if s["text"] == self.lines[li].text)
            synced[k] = dict(synced[k], t=round(synced[k]["t"] + shift, 2))
            result = run_flow(self.text, self.times, self.duration, synced=synced)
            self.assertTrue(result.anchors["used"])
            self.assertEqual(result.anchors["dropped"], 1, shift)
            self.assertEqual(result.anchors["fallbacks"], 0, shift)
            self.assertIsNotNone(result.lines[li]["words"])
            self.assertAlmostEqual(result.lines[li]["t"], self.times[(li, 0)][0], places=2)
            for i in (li - 1, li + 1):
                self.assertAlmostEqual(result.lines[i]["t"], self.times[(i, 0)][0], places=2)

    def test_noisy_lrclib_keeps_the_invariants(self):
        for seed in range(15):
            rng = random.Random(seed)
            synced = self.synced(noise=0.6, seed=seed)
            for s in rng.sample(synced, 3):  # a few hand-made mistakes
                s["t"] = round(max(0.0, s["t"] + rng.choice([-1, 1]) * rng.uniform(3, 30)), 2)
            drop = {k for k in self.times if rng.random() < 0.1}
            result = run_flow(self.text, self.times, self.duration, synced=synced, drop=drop)
            self.assertEqual(tp.check_record({"lines": result.lines}), [], "seed %d" % seed)
            with_words = sum(1 for r in result.lines if r["words"])
            self.assertGreater(with_words, len(result.lines) * 0.6, "seed %d" % seed)

    def test_a_late_fallback_line_does_not_push_the_next_line(self):
        lines = tp.parse_lyrics("first words go here\nsecond line was missed\nthird one comes later")
        w = lambda s, a: {"word": " " + s, "start": a, "end": a + 0.25, "probability": 0.9}
        words = [w(x, 1 + i * 0.3) for i, x in enumerate("first words go here".split())]
        words += [w(x, 6 + i * 0.3) for i, x in enumerate("third one comes later".split())]
        tp.apply_alignment(lines, words, duration=30)
        lines[1].anchor, lines[1].anchor_next = 7.5, 6.0   # LRCLIB says after the third line
        lines[1].fallback = True
        out = tp.finalize(lines, 30)
        self.assertEqual(tp.check_record({"lines": out}), [])
        self.assertAlmostEqual(out[2]["t"], 6.0, places=3)
        self.assertLessEqual(out[1]["e"], 6.0)

    def test_region_failure_is_contained(self):
        li = 6
        bad = self.misplaced(li)
        lines = tp.parse_lyrics(self.text)
        logs = []

        def align(texts, start=None, end=None):
            if start is not None:
                raise RuntimeError("window broke")
            return aligner_output(lines, bad)

        result = tp.time_text(self.text, self.synced(), self.duration, align, log=logs.append)
        self.assertTrue(any("window broke" in m for m in logs))
        self.assertEqual(tp.check_record({"lines": result.lines}), [])

    def test_failed_alignment_uses_lrclib_line_times(self):
        lines = tp.parse_lyrics(self.text)
        synced = self.synced()
        result = tp.time_text(self.text, synced, self.duration, lambda texts, s=None, e=None: [])
        self.assertTrue(all(r["words"] is None for r in result.lines))
        by_text = {}
        for s in synced:
            by_text.setdefault(s["text"], []).append(s["t"])
        hits = 0
        for rec in result.lines:
            if rec["text"] in by_text and any(abs(rec["t"] - t) < 0.05 for t in by_text[rec["text"]]):
                hits += 1
        self.assertGreater(hits, len(lines) * 0.6)
        self.assertEqual(tp.check_record({"lines": result.lines}), [])


class TranscriptionTests(unittest.TestCase):
    @staticmethod
    def seg(words, start=1.0, step=0.35, p=0.7):
        return {"words": [{"word": " " + w, "start": start + i * step, "end": start + i * step + 0.3,
                           "probability": p} for i, w in enumerate(words.split())]}

    def test_lines_from_segments(self):
        segs = [self.seg("we ride at night with the windows down"),
                self.seg("got the city in my rear view", start=5),
                self.seg("yeah yeah", start=14)]
        out, lines = tp.lines_from_transcription(segs, 30)
        self.assertEqual([r["text"] for r in out],
                         ["we ride at night with the windows down", "got the city in my rear view", "yeah yeah"])
        self.assertEqual([r["stanza"] for r in out], [False, False, True])
        self.assertEqual(tp.check_record({"lines": out}), [])
        self.assertTrue(all(r["words"] for r in out))

    def test_long_segments_are_split_at_the_widest_pause(self):
        words = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen".split()
        seg = {"words": []}
        t = 1.0
        for i, w in enumerate(words):
            seg["words"].append({"word": " " + w, "start": t, "end": t + 0.3, "probability": 0.8})
            t += 0.35 + (1.5 if w == "seven" else 0)
        out, _ = tp.lines_from_transcription([seg], 30)
        self.assertEqual(len(out), 2)
        self.assertTrue(out[0]["text"].endswith("seven"))

    def test_hallucinations_and_noise_are_dropped(self):
        segs = [self.seg("thanks for watching"), self.seg("we ride", start=4),
                self.seg("mumble mumble", start=8, p=0.05), {"words": [{"word": " ♪", "start": 9, "end": 10}]}]
        out, _ = tp.lines_from_transcription(segs, 30)
        self.assertEqual([r["text"] for r in out], ["we ride"])

    def test_empty(self):
        out, lines = tp.lines_from_transcription([], 30)
        self.assertEqual(out, [])

    def test_similarity(self):
        lines = tp.parse_lyrics(SONG)
        same = [{"text": "we don't sleep we just ride through the night"},
                {"text": "neon on the dash got the whole block in sight"}]
        other = [{"text": "sunshine over meadows soft and green"},
                 {"text": "butterflies are dancing in between"}]
        self.assertGreater(tp.transcript_similarity(lines, same), 0.8)
        self.assertLess(tp.transcript_similarity(lines, other), 0.4)
        self.assertEqual(tp.transcript_similarity([], same), 0.0)


class RecordTests(unittest.TestCase):
    def test_build_record(self):
        rec = tp.build_record("abc", 213.41234, "genius", [], {"whisper": "large-v3"}, 1765580000000.7)
        self.assertEqual(rec["version"], 1)
        self.assertEqual(rec["timing"], "words")
        self.assertEqual(rec["duration"], 213.412)
        self.assertEqual(rec["createdAt"], 1765580000000)
        self.assertEqual(rec["offsetMs"], 0)

    def test_time_text_with_no_lines(self):
        result = tp.time_text("[Chorus]\n", None, 100, lambda *a: self.fail("no aligner call"))
        self.assertEqual(result.lines, [])

    def test_check_record_finds_problems(self):
        bad = {"lines": [
            {"t": 2, "e": 1, "text": "a", "words": None},
            {"t": 0.5, "e": 3, "text": "b c", "words": [{"t": 0.5, "e": 0.5, "w": "b"}, {"t": 0.4, "e": 9, "w": "c"}]},
        ]}
        problems = tp.check_record(bad)
        self.assertTrue(any("ends before" in p for p in problems))
        self.assertTrue(any("no length" in p for p in problems))
        self.assertTrue(any("out of order" in p for p in problems))
        self.assertTrue(any("outside" in p for p in problems))

    def test_full_flow_on_the_whole_song(self):
        lines = tp.parse_lyrics(SONG)
        times, end = true_times(lines, seed=2)
        result = run_flow(SONG, times, end + 5)
        self.assertGreater(result.quality, 0.95)
        self.assertEqual(tp.count_words(result.lines), sum(len(ln.words) for ln in lines))
        self.assertEqual(len(flat_tokens(lines)), result.stats["tokens"])


if __name__ == "__main__":
    unittest.main()
