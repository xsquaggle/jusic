"""worker.py end to end, with a fake backend instead of the models.

The worker runs as a real subprocess (like the server runs it) on folders
with spaces and non-ASCII characters in their names.
"""

import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest

from helpers import ENGINE_DIR, HERE
import textproc as tp

WORKER = os.path.join(ENGINE_DIR, "worker.py")
FAKE = os.path.join(HERE, "fake_backend.py")

# Same as summarizeError() in lib/lyrics/engine.js.
ERROR_LINE = re.compile(r"^[A-Za-z_.]*(?:Error|Exception|Interrupt|Exit)\b.*:")

# Invented lyrics for these tests.
NIGHT_SHIFT = """[Intro]
Uh, yeah (yeah)

[Verse 1: Lil Nobody]
Clocked in at midnight, the city still loud (loud)
Headlights on the freeway like a river of clouds
I been on the night shift, countin' every mile
Mama on the phone sayin' "rest for a while"

[Hook]
Night shift, night shift (ayy)
We don't stop till the sun come up
Night shift, night shift (ayy)
We don't stop till the sun come up
"""

PAPER_PLANES = """Folded up a dollar, made a paper plane
Threw it out the window in the summer rain
Everybody watchin' but they never say a thing
Paper planes flyin', yeah, that's how I came
Look at it soar now, look at it glide
Ridin' on the wind with my day ones on the side
"""

UNRELATED = """Sunlight on the meadow where the daisies grow
Grandma's apple pie is cooling by the window
Butterflies are dancing in a gentle breeze
Counting all the bluebirds sitting in the trees
Little stream is singing as it rolls along
Everything is peaceful in this quiet song
"""


def synced_for(text, start=5.0):
    """LRCLIB-style line times matching what the fake aligner "hears"."""
    from fake_backend import sung_words

    lines = tp.parse_lyrics(text)
    words = sung_words({"sung": text, "start": start})
    out, k = [], 0
    for ln in lines:
        if ln.aligned_tokens:
            out.append({"t": round(words[k]["start"], 2), "text": ln.text})
            k += len(ln.aligned_tokens)
    return out


class WorkerCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="jusic lyrics ✓ ")
        self.root = os.path.join(self.tmp, "Mús ic", "Disc 1")
        self.models = os.path.join(self.tmp, "engine home", "models")
        self.work = os.path.join(self.tmp, "engine home", "work")
        self.outdir = os.path.join(self.tmp, "data", "lyrics")
        os.makedirs(self.root)
        self.log = os.path.join(self.tmp, "fake log.jsonl")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def audio(self, name, **info):
        path = os.path.join(self.root, name)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(info, f)
        return path

    def job(self, jid, audio, text=None, synced=None, source=None, language="en"):
        return {"id": jid, "audio": audio, "out": os.path.join(self.outdir, jid + ".json"), "text": text,
                "synced": synced, "textSource": source if text else None, "language": language,
                "duration": 60.0}

    def run_worker(self, jobs, options=None, extra_env=None, args=None, command="run"):
        jobs_file = os.path.join(self.tmp, "jobs ✓.json")
        with open(jobs_file, "w", encoding="utf-8") as f:
            json.dump({"jobs": jobs, "options": options or {"separator": "bs_roformer", "whisper": "large-v3",
                                                             "refine": False}}, f)
        env = dict(os.environ)
        env.update({"JUSIC_LYRICS_BACKEND": FAKE, "FAKE_LOG": self.log, "PYTHONUNBUFFERED": "1",
                    "PYTHONIOENCODING": "utf-8", "JUSIC_LYRICS_HOME": os.path.join(self.tmp, "engine home"),
                    "AUDIO_SEPARATOR_MODEL_DIR": os.path.join(self.tmp, "elsewhere")})
        env.pop("FAKE_FAIL", None)
        env.update(extra_env or {})
        if args is None:
            args = [command, "--jobs", jobs_file, "--models", self.models, "--work", self.work]
        proc = subprocess.run([sys.executable, WORKER] + args, cwd=os.path.dirname(ENGINE_DIR),
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, timeout=120)
        out = proc.stdout.decode("utf-8")
        events = []
        for line in out.splitlines():
            self.assertTrue(line.startswith("{"), "non-JSON on stdout: %r" % line)
            events.append(json.loads(line))
        return proc.returncode, events, proc.stderr.decode("utf-8", "replace")

    def calls(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log, encoding="utf-8") as f:
            return [json.loads(line) for line in f]

    def last_error_line(self, stderr):
        lines = [ln.strip() for ln in stderr.splitlines() if ERROR_LINE.match(ln.strip())]
        return lines[-1] if lines else None


class RunTests(WorkerCase):
    def test_a_mixed_batch(self):
        good = self.audio("01 Night Shift.json", duration=80, start=5, sung=NIGHT_SHIFT)
        heard = self.audio("02 Paper Planes (Live).json", duration=50, start=3, sung=PAPER_PLANES)
        broken = self.audio("03 broken.json")
        with open(broken, "w") as f:
            f.write("not audio at all")
        boom = self.audio("04 boom.json", duration=40, sung=PAPER_PLANES, fail="separate")
        misaligned = self.audio("05 crash.json", duration=40, sung=PAPER_PLANES, fail="align")
        jobs = [
            self.job("aaa111", good, NIGHT_SHIFT, synced_for(NIGHT_SHIFT), "lrclib"),
            self.job("bbb222", heard, None, language=None),
            self.job("ccc333", os.path.join(self.root, "missing.mp3"), NIGHT_SHIFT, source="genius"),
            self.job("ddd444", broken, PAPER_PLANES, source="genius"),
            self.job("eee555", boom, PAPER_PLANES, source="genius"),
            self.job("fff666", misaligned, PAPER_PLANES, source="genius"),
        ]
        code, events, stderr = self.run_worker(jobs)
        self.assertEqual(code, 0, stderr)
        kinds = [e["event"] for e in events]
        self.assertEqual(events[0], {"event": "start", "n": 6})
        self.assertEqual(events[-1], {"event": "end", "ok": 2, "failed": 4})

        errors = {e["id"]: e["message"] for e in events if e["event"] == "error"}
        self.assertEqual(set(errors), {"ccc333", "ddd444", "eee555", "fff666"})
        self.assertEqual(errors["ccc333"], "The audio file is missing")
        self.assertIn("Could not decode the audio", errors["ddd444"])
        self.assertIn("separating the vocals", errors["eee555"])
        self.assertIn("alignment exploded", errors["fff666"])

        # stage order: all separation before Whisper is loaded
        stages = [(e["stage"], e.get("id")) for e in events if e["event"] == "stage"]
        names = [s for s, _ in stages]
        self.assertEqual(names[0], "load-separator")
        self.assertLess(names.index("load-whisper"), names.index("align"))
        self.assertGreater(names.index("load-whisper"), max(i for i, s in enumerate(names) if s == "separate"))
        self.assertIn(("transcribe", "bbb222"), stages)
        self.assertIn(("write", "aaa111"), stages)
        for e in events:
            if e["event"] == "stage" and e.get("id"):
                self.assertEqual(e["n"], 6)
                self.assertEqual(e["i"], [j["id"] for j in jobs].index(e["id"]) + 1)

        done = {e["id"]: e for e in events if e["event"] == "done"}
        self.assertEqual(set(done), {"aaa111", "bbb222"})
        self.assertEqual(done["aaa111"]["timing"], "words")
        self.assertGreater(done["aaa111"]["lines"], 5)
        self.assertIsInstance(done["aaa111"]["ms"], int)

        # records
        rec = self.read(jobs[0]["out"])
        self.assertEqual(rec["textSource"], "lrclib")
        self.assertEqual(rec["trackId"], "aaa111")
        self.assertEqual(rec["engine"]["separator"], "fake-separator")
        self.assertEqual(rec["engine"]["whisper"], "fake-whisper")
        self.assertEqual(len(rec["lines"]), done["aaa111"]["lines"])
        self.assertTrue(all(ln["words"] for ln in rec["lines"]))
        self.assertEqual(rec["lines"][0]["text"], "Uh, yeah (yeah)")
        self.assertTrue(rec["lines"][1]["stanza"])
        quoted = next(ln for ln in rec["lines"] if ln["text"].startswith("Mama"))
        self.assertIn('"rest', quoted["text"])
        rec2 = self.read(jobs[1]["out"])
        self.assertEqual(rec2["textSource"], "transcribed")
        self.assertIn("Folded", rec2["lines"][0]["text"])
        for jid in ("ccc333", "ddd444", "eee555", "fff666"):
            self.assertFalse(os.path.exists(os.path.join(self.outdir, jid + ".json")))
        self.assertEqual(sorted(os.listdir(self.outdir)), ["aaa111.json", "bbb222.json"])

        # nothing left in the work folder; stems existed while they were read
        self.assertEqual([n for n in os.listdir(self.work) if n.startswith("run-")], [])
        calls = self.calls()
        self.assertTrue(all(c["exists"] for c in calls if c["call"] == "load_audio"))
        order = [c["call"] for c in calls]
        self.assertLess(order.index("close_separator"), order.index("load_aligner"))
        self.assertFalse(next(c for c in calls if c["call"] == "load_aligner")["separator_loaded"])
        self.assertEqual(order.count("load_separator"), 1)
        self.assertEqual(order.count("load_aligner"), 1)
        self.assertEqual(order[-1], "close_aligner")

        # environment and laziness
        created = calls[0]
        self.assertEqual(created["heavy"], [], "the worker imported heavy modules before the backend")
        self.assertTrue(created["env"]["HF_HOME"].startswith(self.models))
        self.assertTrue(created["env"]["TORCH_HOME"].startswith(self.models))
        self.assertIsNone(created["env"]["AUDIO_SEPARATOR_MODEL_DIR"])
        self.assertEqual(created["env"]["OMP_NUM_THREADS"], str(max(1, min(4, os.cpu_count() or 4))))
        self.assertEqual(created["options"]["whisper"], "large-v3")
        # library noise went to stderr, not stdout
        self.assertIn("this print from a library must go to stderr", stderr)
        self.assertIn("so must this raw write to fd 1", stderr)

    def read(self, path):
        with open(path, encoding="utf-8") as f:
            rec = json.load(f)
        self.assertEqual(rec["version"], 1)
        self.assertEqual(rec["timing"], "words")
        self.assertEqual(rec["offsetMs"], 0)
        self.assertIsInstance(rec["createdAt"], int)
        self.assertEqual(tp.check_record(rec), [])
        for ln in rec["lines"]:
            self.assertEqual(set(ln), {"t", "e", "text", "words", "conf", "stanza"})
            if ln["words"]:
                self.assertEqual(" ".join(w["w"] for w in ln["words"]), ln["text"])
                for w in ln["words"]:
                    self.assertEqual(set(w), {"t", "e", "w"})
        return rec

    def test_wrong_lyrics_are_replaced_by_a_transcription(self):
        audio = self.audio("wrong.json", duration=60, start=4, sung=PAPER_PLANES)
        jobs = [self.job("w1", audio, UNRELATED, None, "genius")]
        code, events, stderr = self.run_worker(jobs)
        self.assertEqual(code, 0, stderr)
        done = next(e for e in events if e["event"] == "done")
        self.assertEqual(done["textSource"], "transcribed")
        self.assertIn("doesn't match", done["note"])
        rec = self.read(jobs[0]["out"])
        self.assertEqual(rec["textSource"], "transcribed")
        self.assertIn("paper plane", " ".join(ln["text"] for ln in rec["lines"]).lower())
        names = [e["stage"] for e in events if e["event"] == "stage"]
        self.assertLess(names.index("align"), names.index("transcribe"))

    def test_manual_lyrics_are_never_replaced(self):
        audio = self.audio("mine.json", duration=60, start=4, sung=PAPER_PLANES)
        jobs = [self.job("m1", audio, UNRELATED, None, "manual")]
        code, events, stderr = self.run_worker(jobs)
        self.assertEqual(code, 0, stderr)
        rec = self.read(jobs[0]["out"])
        self.assertEqual(rec["textSource"], "manual")
        self.assertTrue(rec["lines"][0]["text"].startswith("Sunlight"))
        self.assertNotIn("transcribe", [e.get("stage") for e in events])

    def test_language_is_detected_when_not_given(self):
        audio = self.audio("es.json", duration=60, start=4, sung=PAPER_PLANES, language="es")
        code, events, stderr = self.run_worker([self.job("l1", audio, PAPER_PLANES, None, "genius", language=None)])
        self.assertEqual(code, 0, stderr)
        aligns = [c for c in self.calls() if c["call"] == "align"]
        self.assertTrue(aligns and all(c["language"] == "es" for c in aligns))
        self.assertEqual(self.read(os.path.join(self.outdir, "l1.json"))["engine"]["language"], "es")

    def test_lrclib_anchors_reach_the_aligner_windows(self):
        # LRCLIB places one line elsewhere than the fake aligner: the worker
        # re-aligns a window or falls back, and the record stays valid.
        audio = self.audio("anchors.json", duration=80, start=5, sung=NIGHT_SHIFT)
        synced = synced_for(NIGHT_SHIFT)
        synced[3]["t"] += 9.0
        code, events, stderr = self.run_worker([self.job("an1", audio, NIGHT_SHIFT, synced, "lrclib")])
        self.assertEqual(code, 0, stderr)
        rec = self.read(os.path.join(self.outdir, "an1.json"))
        # the aligner was right and LRCLIB wrong for that one line: its words stay
        line = next(ln for ln in rec["lines"] if ln["text"].startswith("I been on the night shift"))
        self.assertIsNotNone(line["words"])
        self.assertAlmostEqual(line["t"], synced[3]["t"] - 9.0, delta=0.05)
        after = next(ln for ln in rec["lines"] if ln["text"].startswith("Mama"))
        self.assertAlmostEqual(after["t"], synced[4]["t"], delta=0.05)

    def test_only_missing_audio_never_loads_models(self):
        jobs = [self.job("x1", os.path.join(self.root, "gone.flac"), NIGHT_SHIFT, source="genius"),
                self.job("x2", os.path.join(self.root, "gone too.mp3"), None)]
        code, events, stderr = self.run_worker(jobs)
        self.assertEqual(code, 0, stderr)
        self.assertEqual([e["event"] for e in events], ["start", "error", "error", "end"])
        self.assertEqual(events[-1], {"event": "end", "ok": 0, "failed": 2})
        self.assertEqual(self.calls(), [])

    def test_empty_batch(self):
        code, events, stderr = self.run_worker([])
        self.assertEqual(code, 0, stderr)
        self.assertEqual(events, [{"event": "start", "n": 0}, {"event": "end", "ok": 0, "failed": 0}])

    def test_separator_that_cannot_load_is_fatal(self):
        audio = self.audio("a.json", duration=40, sung=PAPER_PLANES)
        code, events, stderr = self.run_worker([self.job("f1", audio, PAPER_PLANES, None, "genius")],
                                               extra_env={"FAKE_FAIL": "load-separator"})
        self.assertEqual(code, 2)
        self.assertEqual([e["event"] for e in events], ["start", "stage"])
        self.assertEqual(self.last_error_line(stderr),
                         "EngineError: Could not load a vocal separation model: no network")
        self.assertEqual([n for n in os.listdir(self.work) if n.startswith("run-")], [])

    def test_whisper_that_cannot_load_is_fatal(self):
        a = self.audio("a.json", duration=40, sung=PAPER_PLANES)
        b = self.audio("b.json", duration=40, sung=PAPER_PLANES)
        code, events, stderr = self.run_worker([self.job("g1", a, PAPER_PLANES, None, "genius"),
                                                self.job("g2", b, PAPER_PLANES, None, "genius")],
                                               extra_env={"FAKE_FAIL": "load-aligner"})
        self.assertEqual(code, 2)
        self.assertNotIn("done", [e["event"] for e in events])
        self.assertNotIn("end", [e["event"] for e in events])
        self.assertEqual(events[-1], {"event": "stage", "stage": "load-whisper"})
        self.assertTrue(self.last_error_line(stderr).startswith("EngineError: Could not load the Whisper"))
        # the stems of both songs were cleaned up with the run folder
        self.assertEqual([n for n in os.listdir(self.work) if n.startswith("run-")], [])

    def test_engine_failure_mid_batch_stops_the_batch(self):
        a = self.audio("a.json", duration=40, sung=PAPER_PLANES)
        b = self.audio("b.json", duration=40, sung=PAPER_PLANES, fail="engine-in-separate")
        code, events, stderr = self.run_worker([self.job("h1", a, PAPER_PLANES, None, "genius"),
                                                self.job("h2", b, PAPER_PLANES, None, "genius")])
        self.assertEqual(code, 2)
        self.assertEqual(self.last_error_line(stderr), "EngineError: the GPU fell off the bus")

    def test_warnings_are_events(self):
        a = self.audio("a.json", duration=40, sung=PAPER_PLANES)
        code, events, stderr = self.run_worker([self.job("k1", a, PAPER_PLANES, None, "genius")],
                                               extra_env={"FAKE_WARN": "separating on the CPU"})
        self.assertEqual(code, 0, stderr)
        self.assertIn({"event": "warning", "message": "separating on the CPU"}, events)

    def test_existing_record_is_replaced(self):
        a = self.audio("a.json", duration=40, sung=PAPER_PLANES)
        job = self.job("r1", a, PAPER_PLANES, None, "genius")
        os.makedirs(self.outdir, exist_ok=True)
        with open(job["out"], "w") as f:
            f.write('{"old": true}')
        code, events, stderr = self.run_worker([job])
        self.assertEqual(code, 0, stderr)
        self.assertNotIn("old", self.read(job["out"]))
        self.assertEqual(os.listdir(self.outdir), ["r1.json"])

    def test_bad_jobs_file(self):
        bad = os.path.join(self.tmp, "jobs.json")
        with open(bad, "w") as f:
            f.write("{nope")
        code, events, stderr = self.run_worker(None, args=["run", "--jobs", bad, "--models", self.models,
                                                           "--work", self.work])
        self.assertEqual(code, 2)
        self.assertEqual(events, [])
        self.assertTrue(self.last_error_line(stderr).startswith("EngineError: Could not read the jobs file"))

    def test_usage_errors(self):
        code, events, stderr = self.run_worker(None, args=["run"])
        self.assertEqual(code, 3)
        self.assertEqual(events, [])
        code, events, stderr = self.run_worker(None, args=[])
        self.assertEqual(code, 3)
        code, events, stderr = self.run_worker(None, args=["--help"])
        self.assertEqual(code, 0)
        self.assertEqual(events, [])
        self.assertIn("selftest", stderr)

    def test_stale_run_folders_are_cleaned(self):
        stale = os.path.join(self.work, "run-1-1")
        fresh = os.path.join(self.work, "run-2-2")
        os.makedirs(stale)
        os.makedirs(fresh)
        old = time.time() - 7 * 3600
        os.utime(stale, (old, old))
        code, events, stderr = self.run_worker([])
        self.assertEqual(code, 0, stderr)
        self.assertFalse(os.path.exists(stale))
        self.assertTrue(os.path.exists(fresh))


class CheckAndSelftestTests(WorkerCase):
    def test_check_prints_one_object(self):
        env = dict(os.environ, PYTHONIOENCODING="utf-8", JUSIC_LYRICS_HOME=os.path.join(self.tmp, "home"))
        started = time.time()
        proc = subprocess.run([sys.executable, WORKER, "check"], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              env=env, timeout=120)
        lines = proc.stdout.decode().splitlines()
        self.assertEqual(len(lines), 1, proc.stderr)
        result = json.loads(lines[0])
        for key in ("ok", "python", "torch", "cuda", "gpu", "vramGb", "versions", "models"):
            self.assertIn(key, result)
        self.assertEqual(set(result["models"]), {"separator", "whisper"})
        self.assertEqual(result["python"], "%d.%d.%d" % sys.version_info[:3])
        try:
            import torch  # noqa: F401
            has_torch = True
        except ImportError:
            has_torch = False
        if not has_torch:
            self.assertFalse(result["ok"])
            self.assertIn("torch", result["error"])
            self.assertEqual(proc.returncode, 1)
        # check creates nothing and downloads nothing
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "home")))
        self.assertLess(time.time() - started, 60)

    def test_check_sees_downloaded_models(self):
        models = os.path.join(self.tmp, "models")
        os.makedirs(os.path.join(models, "separator"))
        os.makedirs(os.path.join(models, "whisper"))
        open(os.path.join(models, "separator", "model_bs_roformer_ep_317_sdr_12.9755.ckpt"), "w").close()
        open(os.path.join(models, "whisper", "large-v3.pt"), "w").close()
        proc = subprocess.run([sys.executable, WORKER, "check", "--models", models], stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=120)
        result = json.loads(proc.stdout.decode().splitlines()[-1])
        self.assertEqual(result["models"], {"separator": True, "whisper": True})

    def test_selftest_with_the_fake(self):
        code, events, stderr = self.run_worker(None, args=["selftest", "--models", self.models, "--work", self.work])
        self.assertEqual(code, 0, stderr)
        result = events[-1]
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["lines"], 4)
        self.assertEqual(result["linesWithWords"], 4)
        self.assertEqual(result["problems"], [])
        self.assertIn("separate", [e.get("stage") for e in events])
        self.assertEqual([n for n in os.listdir(self.work) if n.startswith("selftest-")], [])


class UnitTests(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, ENGINE_DIR)
        import worker

        self.worker = worker
        self.tmp = tempfile.mkdtemp(prefix="jusic ünit ")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_atomic_write(self):
        path = os.path.join(self.tmp, "sub dir", "rëcord.json")
        self.worker.write_json_atomic(path, {"text": "naïve “quotes” 🎤", "n": 1})
        self.worker.write_json_atomic(path, {"text": "second", "n": 2})
        with open(path, encoding="utf-8") as f:
            self.assertEqual(json.load(f), {"text": "second", "n": 2})
        self.assertEqual(os.listdir(os.path.dirname(path)), ["rëcord.json"])

    def test_old_partial_downloads_are_removed(self):
        sub = os.path.join(self.tmp, "separator")
        os.makedirs(sub)
        stale = os.path.join(sub, "model.ckpt.123.partial")
        fresh = os.path.join(sub, "model.ckpt.456.partial")
        done = os.path.join(sub, "model.ckpt")
        for path in (stale, fresh, done):
            with open(path, "wb") as f:
                f.write(b"x")
        old = time.time() - 4 * 3600
        os.utime(stale, (old, old))
        os.utime(done, (old, old))
        self.worker.clean_partial_downloads(self.tmp)
        self.assertEqual(sorted(os.listdir(sub)), ["model.ckpt", "model.ckpt.456.partial"])

    def test_atomic_write_never_leaves_half_a_file(self):
        path = os.path.join(self.tmp, "r.json")
        self.worker.write_json_atomic(path, {"ok": 1})
        with self.assertRaises(ValueError):
            self.worker.write_json_atomic(path, {"bad": float("nan")})
        with open(path) as f:
            self.assertEqual(json.load(f), {"ok": 1})
        self.assertEqual(os.listdir(self.tmp), ["r.json"])

    def test_atomic_write_retries_a_busy_target(self):
        path = os.path.join(self.tmp, "busy.json")
        real = os.replace
        calls = []

        def flaky(src, dst):
            calls.append(1)
            if len(calls) < 3:
                raise PermissionError("file in use")
            return real(src, dst)

        self.worker.os.replace = flaky
        try:
            self.worker.write_json_atomic(path, {"ok": True})
        finally:
            self.worker.os.replace = real
        self.assertEqual(len(calls), 3)
        with open(path) as f:
            self.assertEqual(json.load(f), {"ok": True})

    def test_events_are_ascii_json_lines(self):
        stream = io.StringIO()
        ev = self.worker.Events(stream)
        ev.emit("error", id="x", message="Mötley “crüe” — 🎤", skip=None)
        line = stream.getvalue()
        self.assertTrue(line.endswith("\n"))
        self.assertEqual(line.count("\n"), 1)
        self.assertTrue(all(ord(c) < 128 for c in line))
        self.assertEqual(json.loads(line), {"event": "error", "id": "x", "message": "Mötley “crüe” — 🎤"})

    def test_heartbeat_reports_downloads_and_busy_work(self):
        stream = io.StringIO()
        ev = self.worker.Events(stream)
        models = os.path.join(self.tmp, "models")
        os.makedirs(models)
        hb = self.worker.Heartbeat(ev, models, every=0.3)
        hb.stop_flag.wait = lambda timeout: hb.stop_flag.is_set() or time.sleep(0.05)
        with hb:
            time.sleep(0.2)
            with open(os.path.join(models, "part.bin"), "wb") as f:
                f.write(b"\0" * (3 * 1024 * 1024))
            time.sleep(0.6)
        kinds = [json.loads(line)["event"] for line in stream.getvalue().splitlines()]
        self.assertIn("download", kinds)
        # a stuck worker (no CPU, no download) stays silent
        stream2 = io.StringIO()
        ev2 = self.worker.Events(stream2)
        hb2 = self.worker.Heartbeat(ev2, models, every=0.3)
        hb2.stop_flag.wait = lambda timeout: hb2.stop_flag.is_set() or time.sleep(0.05)
        with hb2:
            time.sleep(0.8)
        self.assertEqual(stream2.getvalue(), "")
        # busy work is reported
        stream3 = io.StringIO()
        ev3 = self.worker.Events(stream3)
        hb3 = self.worker.Heartbeat(ev3, models, every=0.3)
        hb3.stop_flag.wait = lambda timeout: hb3.stop_flag.is_set() or time.sleep(0.05)
        with hb3:
            end = time.time() + 1.6
            x = 0
            while time.time() < end:
                x += 1
        kinds = [json.loads(line)["event"] for line in stream3.getvalue().splitlines()]
        self.assertIn("busy", kinds)

    def test_language_and_song_timing_without_text(self):
        sys.path.insert(0, HERE)
        import fake_backend

        backend = fake_backend.FakeBackend(self.tmp, self.tmp, "cpu", {}, print, print)
        audio = {"duration": 20, "sung": "", "start": 2}
        stages = []
        lines, source, info = self.worker.time_song(backend, {"id": "z", "text": None, "language": None}, audio,
                                                    stages.append)
        self.assertEqual((lines, source), ([], "transcribed"))
        self.assertEqual(info["note"], "No singing was found")
        self.assertEqual(stages, ["transcribe"])

    def test_headers_only_text_is_transcribed(self):
        sys.path.insert(0, HERE)
        import fake_backend

        backend = fake_backend.FakeBackend(self.tmp, self.tmp, "cpu", {}, print, print)
        audio = {"duration": 40, "sung": PAPER_PLANES, "start": 2}
        lines, source, info = self.worker.time_song(
            backend, {"id": "z", "text": "[Instrumental]\n", "textSource": "genius", "language": "en"}, audio,
            lambda s: None)
        self.assertEqual(source, "transcribed")
        self.assertTrue(lines)


class MediaTests(unittest.TestCase):
    """Real ffmpeg decoding, when this machine has ffmpeg and numpy."""

    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, ENGINE_DIR)
        import media

        cls.media = media
        try:
            import numpy  # noqa: F401
        except ImportError:
            raise unittest.SkipTest("numpy is not installed here")
        cls.ffmpeg = shutil.which("ffmpeg")
        if not cls.ffmpeg:
            raise unittest.SkipTest("ffmpeg is not installed here")

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="jusic mëdia ")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def make(self, name, seconds=2.0, rate=44100, channels=2):
        path = os.path.join(self.tmp, name)
        subprocess.run([self.ffmpeg, "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                        "sine=frequency=440:sample_rate=%d:duration=%s" % (rate, seconds), "-ac", str(channels),
                        path], check=True)
        return path

    def test_decode_and_resample(self):
        path = self.make("Tëst sóng (Remix) – 01.flac")
        stereo = self.media.decode(path, 44100, 2, ffmpeg=self.ffmpeg)
        self.assertEqual(stereo.shape[1], 2)
        self.assertAlmostEqual(len(stereo) / 44100, 2.0, places=2)
        self.assertEqual(str(stereo.dtype), "float32")
        mono = self.media.to_mono_16k(stereo, 44100)
        self.assertEqual(mono.ndim, 1)
        self.assertAlmostEqual(len(mono) / 16000, 2.0, places=2)
        self.assertGreater(float(abs(mono).max()), 0.05)  # lavfi's sine peaks at 1/8
        direct = self.media.decode(path, 16000, 1, ffmpeg=self.ffmpeg)
        self.assertEqual(direct.ndim, 1)

    def test_decode_errors(self):
        with self.assertRaises(self.media.MediaError) as ctx:
            self.media.decode(os.path.join(self.tmp, "nope.mp3"), 16000, 1, ffmpeg=self.ffmpeg)
        self.assertIn("missing", str(ctx.exception))
        junk = os.path.join(self.tmp, "junk.mp3")
        with open(junk, "wb") as f:
            f.write(b"this is not audio" * 100)
        with self.assertRaises(self.media.MediaError) as ctx:
            self.media.decode(junk, 16000, 1, ffmpeg=self.ffmpeg)
        self.assertIn("Could not decode", str(ctx.exception))

    def test_ffmpeg_is_put_on_path_under_its_own_name(self):
        odd = os.path.join(self.tmp, "bin", "ffmpeg-linux64-v4.2.2")
        os.makedirs(os.path.dirname(odd))
        shutil.copy(self.ffmpeg, odd)
        old_path, old_env = os.environ.get("PATH", ""), os.environ.get("JUSIC_FFMPEG")
        os.environ["JUSIC_FFMPEG"] = odd
        try:
            found = self.media.ensure_ffmpeg_on_path(os.path.join(self.tmp, "work"))
            self.assertEqual(os.path.basename(found), self.media.EXE)
            # Windows may answer with the extension in another case (ffmpeg.EXE).
            self.assertEqual(os.path.normcase(shutil.which("ffmpeg")), os.path.normcase(found))
            self.assertTrue(self.media.ffmpeg_version(found))
        finally:
            os.environ["PATH"] = old_path
            if old_env is None:
                os.environ.pop("JUSIC_FFMPEG", None)
            else:
                os.environ["JUSIC_FFMPEG"] = old_env


if __name__ == "__main__":
    unittest.main()
