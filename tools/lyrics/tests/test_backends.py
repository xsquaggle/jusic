"""separate.py and align.py control flow, with stand-ins for torch and the libraries.

These don't test the models, only our code around them: the out-of-memory
ladder, forcing the CPU, healing a broken model file, precision handling,
windowed alignment and the shape of what goes back to textproc. Standard
library only: fake ``torch``, ``audio_separator``, ``whisper`` and
``stable_whisper`` modules are put in ``sys.modules`` for each test.
"""

import contextlib
import os
import shutil
import sys
import tempfile
import types
import unittest

from helpers import ENGINE_DIR  # noqa: F401  (puts the engine on sys.path)

import align
import media
import separate

FAKE_NAMES = ("torch", "torch.nn", "torch.cuda", "audio_separator", "audio_separator.separator",
              "whisper", "whisper.tokenizer", "whisper.decoding", "stable_whisper")


class OutOfMemoryError(RuntimeError):
    pass


class Device:
    def __init__(self, kind):
        self.type = kind

    def __eq__(self, other):
        return isinstance(other, Device) and other.type == self.type

    def __repr__(self):
        return "device(%s)" % self.type


def make_torch(cuda=True):
    torch = types.ModuleType("torch")
    torch.cuda = types.ModuleType("torch.cuda")
    torch.cuda.OutOfMemoryError = OutOfMemoryError
    torch.cuda.is_available = lambda: cuda
    torch.cuda.empty_cache = lambda: None
    torch.cuda.synchronize = lambda: None
    torch.cuda.ipc_collect = lambda: None
    torch.device = Device
    torch.float16, torch.float32 = "float16", "float32"
    torch.nn = types.ModuleType("torch.nn")

    class LayerNorm:
        dtype = "float32"

        def float(self):
            self.dtype = "float32"
            return self

    torch.nn.LayerNorm = LayerNorm
    torch.autocast_calls = []

    @contextlib.contextmanager
    def autocast(device_type, dtype):
        torch.autocast_calls.append((device_type, dtype))
        torch.in_autocast = True
        try:
            yield
        finally:
            torch.in_autocast = False

    torch.in_autocast = False
    torch.autocast = autocast
    torch.no_grad = contextlib.nullcontext
    return torch


class FakeSeparator:
    """Mimics audio_separator.separator.Separator closely enough for separate.py."""

    instances = []
    # (model, device) -> what load_model / separate_numpy do: "ok", "oom", "exit", "error"
    load_plan = {}
    run_plan = {}

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.torch_device_cpu = Device("cpu")
        self.torch_device = Device("cuda") if sys.modules["torch"].cuda.is_available() else self.torch_device_cpu
        self.onnx_execution_provider = ["CUDAExecutionProvider"]
        self.loaded = None
        FakeSeparator.instances.append(self)

    def load_model(self, model_filename):
        what = self.load_plan.get((model_filename, self.torch_device.type), "ok")
        if what == "oom":
            raise OutOfMemoryError("CUDA out of memory. Tried to allocate 2.00 GiB")
        if what == "exit":
            sys.exit(1)
        if what == "error":
            raise RuntimeError("Error(s) in loading state_dict")
        if what == "network":
            raise ConnectionError("Failed to resolve huggingface.co")
        self.loaded = model_filename

    def separate_numpy(self, audio, sample_rate):
        assert self.loaded
        plan = self.run_plan.get((self.loaded, self.torch_device.type, self.kwargs.get("mdxc_params", {}).get(
            "override_model_segment_size")), "ok")
        if plan == "oom":
            raise RuntimeError("CUDA error: out of memory")
        if plan == "error":
            raise ValueError("Audio data has invalid shape")
        return {"Vocals": ("vocals of", audio, sample_rate), "Instrumental": "not this one"}


class Fakes(unittest.TestCase):
    cuda = True

    def setUp(self):
        self.saved = {name: sys.modules.get(name) for name in FAKE_NAMES}
        self.torch = make_torch(self.cuda)
        sys.modules["torch"] = self.torch
        sys.modules["torch.nn"] = self.torch.nn
        sys.modules["torch.cuda"] = self.torch.cuda
        pkg = types.ModuleType("audio_separator")
        sub = types.ModuleType("audio_separator.separator")
        sub.Separator = FakeSeparator
        pkg.separator = sub
        sys.modules["audio_separator"] = pkg
        sys.modules["audio_separator.separator"] = sub
        FakeSeparator.instances = []
        FakeSeparator.load_plan = {}
        FakeSeparator.run_plan = {}
        self.tmp = tempfile.mkdtemp(prefix="jusic backends ")
        self.warnings = []
        self.logs = []
        self.saved_decode, self.saved_mono = media.decode, media.to_mono_16k
        media.decode = lambda path, rate, channels, ffmpeg=None: ("mix", path, rate, channels)
        media.to_mono_16k = lambda audio, rate: ("mono16k", audio, rate)

    def tearDown(self):
        media.decode, media.to_mono_16k = self.saved_decode, self.saved_mono
        for name, mod in self.saved.items():
            if mod is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = mod
        shutil.rmtree(self.tmp, ignore_errors=True)


class SeparatorTests(Fakes):
    def make(self, device="auto", prefer="bs_roformer"):
        return separate.VocalSeparator(os.path.join(self.tmp, "models"), os.path.join(self.tmp, "work"), device,
                                       prefer, log=self.logs.append, warn=self.warnings.append)

    def test_best_settings_first(self):
        sep = self.make()
        sep.load()
        inst = FakeSeparator.instances[-1]
        self.assertEqual(inst.loaded, separate.ROFORMER)
        self.assertTrue(inst.kwargs["use_native_fp16"])
        self.assertEqual(inst.kwargs["output_single_stem"], "Vocals")
        self.assertEqual(inst.kwargs["model_file_dir"], os.path.join(self.tmp, "models", "separator"))
        self.assertEqual(inst.kwargs["sample_rate"], 44100)
        self.assertEqual(sep.name, "bs_roformer")
        out = sep.separate("C:/Mús ic/song.mp3")
        self.assertEqual(out, ("mono16k", ("vocals of", ("mix", "C:/Mús ic/song.mp3", 44100, 2), 44100), 44100))
        self.assertEqual(self.warnings, [])

    def test_oom_while_separating_steps_down_and_retries_the_same_song(self):
        FakeSeparator.run_plan[(separate.ROFORMER, "cuda", False)] = "oom"
        sep = self.make()
        sep.load()
        out = sep.separate("song.flac")
        self.assertEqual(out[0], "mono16k")
        inst = FakeSeparator.instances[-1]
        self.assertTrue(inst.kwargs["mdxc_params"]["override_model_segment_size"])
        self.assertEqual(inst.kwargs["mdxc_params"]["segment_size"], 256)
        self.assertIn("smaller chunks", self.warnings[0])
        # the step down holds for the next songs
        sep.separate("next.flac")
        self.assertEqual(len(FakeSeparator.instances), 2)

    def test_all_the_way_down_to_the_cpu(self):
        FakeSeparator.run_plan[(separate.ROFORMER, "cuda", False)] = "oom"
        FakeSeparator.run_plan[(separate.ROFORMER, "cuda", True)] = "oom"
        FakeSeparator.run_plan[(separate.DEMUCS_FT, "cuda", None)] = "oom"
        sep = self.make()
        sep.load()
        sep.separate("song.flac")
        inst = FakeSeparator.instances[-1]
        self.assertEqual(inst.loaded, separate.DEMUCS)
        self.assertEqual(inst.torch_device.type, "cpu")
        self.assertEqual(inst.onnx_execution_provider, ["CPUExecutionProvider"])
        self.assertFalse(inst.kwargs["use_native_fp16"])
        self.assertEqual(sep.device, "cpu")
        self.assertTrue(any("CPU" in w for w in self.warnings))

    def test_oom_on_the_last_step_fails_only_the_song(self):
        sep = self.make(device="cpu")
        FakeSeparator.run_plan[(separate.DEMUCS, "cpu", None)] = "oom"
        sep.load()
        with self.assertRaises(separate.JobError):
            sep.separate("huge.wav")

    def test_other_errors_fail_only_the_song(self):
        FakeSeparator.run_plan[(separate.ROFORMER, "cuda", False)] = "error"
        sep = self.make()
        sep.load()
        with self.assertRaises(ValueError):
            sep.separate("odd.wav")
        self.assertEqual(len(FakeSeparator.instances), 1)

    def test_a_broken_model_file_is_downloaded_again_once(self):
        folder = os.path.join(self.tmp, "models", "separator")
        os.makedirs(folder)
        for name in (separate.ROFORMER, "model_bs_roformer_ep_317_sdr_12.9755.yaml", "htdemucs_ft.yaml"):
            open(os.path.join(folder, name), "w").close()
        FakeSeparator.load_plan[(separate.ROFORMER, "cuda")] = "exit"  # audio-separator calls sys.exit(1)
        sep = self.make()

        removed = []
        real_remove = os.remove
        os.remove = lambda p: (removed.append(os.path.basename(p)), real_remove(p))
        try:
            sep.load()
        finally:
            os.remove = real_remove
        self.assertEqual(sorted(removed), [separate.ROFORMER, "model_bs_roformer_ep_317_sdr_12.9755.yaml"])
        self.assertIn("downloading it again", self.warnings[0])
        # still broken after the new download: skip both RoFormer steps
        self.assertEqual(FakeSeparator.instances[-1].loaded, separate.DEMUCS_FT)
        self.assertEqual(sep.name, "htdemucs_ft")
        self.assertTrue(os.path.exists(os.path.join(folder, "htdemucs_ft.yaml")))

    def test_nothing_loads_is_an_engine_error(self):
        for key in [(separate.ROFORMER, "cuda"), (separate.DEMUCS_FT, "cuda"), (separate.DEMUCS, "cpu")]:
            FakeSeparator.load_plan[key] = "network"
        sep = self.make()
        with self.assertRaises(separate.EngineError) as ctx:
            sep.load()
        self.assertIn("ConnectionError", str(ctx.exception))

    def test_demucs_preference_skips_roformer(self):
        sep = self.make(prefer="htdemucs_ft")
        sep.load()
        self.assertEqual(FakeSeparator.instances[-1].loaded, separate.DEMUCS_FT)

    def test_is_oom(self):
        self.assertTrue(separate.is_oom(OutOfMemoryError("whatever")))
        self.assertTrue(separate.is_oom(RuntimeError("CUDA out of memory. Tried to allocate 20.00 MiB")))
        self.assertTrue(separate.is_oom(RuntimeError("CUDA error: out of memory")))
        self.assertTrue(separate.is_oom(RuntimeError("CUBLAS_STATUS_ALLOC_FAILED when calling cublasCreate")))
        self.assertFalse(separate.is_oom(RuntimeError("[enforce fail at alloc_cpu.cpp] DefaultCPUAllocator: "
                                                      "can't allocate memory")))
        self.assertFalse(separate.is_oom(ValueError("bad shape")))

    def test_pick_vocals(self):
        self.assertEqual(separate._pick_vocals({"vocals": 1, "other": 2}), 1)
        self.assertEqual(separate._pick_vocals({"Vocals": 3}), 3)
        self.assertEqual(separate._pick_vocals({"only": 4}), 4)
        with self.assertRaises(separate.JobError):
            separate._pick_vocals({"Drums": 1, "Bass": 2})


class NoCudaSeparatorTests(Fakes):
    cuda = False

    def test_cpu_machine(self):
        sep = separate.VocalSeparator(self.tmp, self.tmp, "auto", log=self.logs.append, warn=self.warnings.append)
        sep.load()
        inst = FakeSeparator.instances[-1]
        self.assertEqual(inst.loaded, separate.DEMUCS)
        self.assertEqual(inst.torch_device.type, "cpu")

    def test_cuda_asked_but_missing(self):
        separate.VocalSeparator(self.tmp, self.tmp, "cuda", log=self.logs.append, warn=self.warnings.append)
        self.assertIn("isn't available", self.warnings[0])


# --- Whisper -------------------------------------------------------------------------------


class Word:
    def __init__(self, word, start, end, probability):
        self.word, self.start, self.end, self.probability = word, start, end, probability


class Segment:
    def __init__(self, words, text=""):
        self.words = words
        self.text = text


class Result:
    def __init__(self, segments):
        self.segments = segments


class Module:
    def __init__(self, name):
        self.name = name
        self.dtype = "float32"

    def half(self):
        self.dtype = "float16"

    def float(self):
        self.dtype = "float32"


class FakeModel:
    def __init__(self, torch):
        self.torch = torch
        self.norm = torch.nn.LayerNorm()
        self.norm.dtype = "float32"
        self.linear = Module("linear")
        self.device = "cpu"
        self.grad = True
        self.calls = []
        self.fail = []  # exceptions raised by the next align() calls

    # torch.nn.Module bits
    def requires_grad_(self, flag):
        self.grad = flag
        return self

    def eval(self):
        return self

    def half(self):
        self.linear.half()
        self.norm.dtype = "float16"
        return self

    def float(self):
        self.linear.float()
        self.norm.dtype = "float32"
        return self

    def modules(self):
        return [self, self.norm, self.linear]

    def to(self, device):
        if device == "cuda" and getattr(self, "cuda_oom", False):
            raise OutOfMemoryError("CUDA out of memory")
        self.device = device
        return self

    # stable-ts bits
    def align(self, audio, text, language=None, **options):
        self.calls.append(("align", len(audio), text, language, options, self.torch.in_autocast, self.device))
        if self.fail:
            raise self.fail.pop(0)
        words = [Word(" " + w, 0.5 + i * 0.4, 0.8 + i * 0.4, 0.9) for i, w in enumerate(text.split())]
        return Result([Segment(words)])

    def refine(self, audio, result, **options):
        self.calls.append(("refine", options))
        return result

    def transcribe(self, audio, language=None, fp16=True, **options):
        self.calls.append(("transcribe", language, fp16, options, self.device))
        return Result([Segment([Word(" hey", 1.0, 1.3, 0.8), Word(" now", 1.4, 1.7, 0.7)], " hey now"),
                       Segment([])])


class AlignerTests(Fakes):
    def setUp(self):
        super().setUp()
        sw = types.ModuleType("stable_whisper")
        self.loads = []

        def load_model(name, device=None, download_root=None, **kw):
            self.loads.append((name, device, download_root))
            if name == "broken":
                raise RuntimeError("SHA256 checksum does not match")
            self.model = FakeModel(self.torch)
            self.model.cuda_oom = getattr(self, "cuda_oom", False)
            return self.model

        sw.load_model = load_model
        sys.modules["stable_whisper"] = sw
        wt = types.ModuleType("whisper.tokenizer")
        wt.LANGUAGES = {"en": "english", "es": "spanish", "pt": "portuguese"}
        wt.TO_LANGUAGE_CODE = {"english": "en", "spanish": "es", "castilian": "es"}
        w = types.ModuleType("whisper")
        w.tokenizer = wt
        sys.modules["whisper"] = w
        sys.modules["whisper.tokenizer"] = wt

    def make(self, device="auto", refine=False, name="large-v3"):
        al = align.WhisperAligner(os.path.join(self.tmp, "models"), name, device, refine=refine,
                                  log=self.logs.append, warn=self.warnings.append)
        al.load()
        return al

    def test_loads_on_the_cpu_then_moves_halved_with_fp32_layernorms(self):
        al = self.make()
        self.assertEqual(self.loads, [("large-v3", "cpu", os.path.join(self.tmp, "models", "whisper"))])
        self.assertEqual(al.device, "cuda")
        self.assertEqual(self.model.device, "cuda")
        self.assertEqual(self.model.linear.dtype, "float16")
        self.assertEqual(self.model.norm.dtype, "float32")
        self.assertFalse(self.model.grad)

    def test_align_uses_autocast_and_the_rap_settings(self):
        al = self.make()
        audio = [0.0] * (16000 * 60)
        words = al.align(audio, ["we ride tonight", "", "lights on"], "en")
        call = self.model.calls[-1]
        self.assertEqual(call[2], "we ride tonight\nlights on")
        self.assertEqual(call[3], "en")
        self.assertTrue(call[5], "align ran outside autocast")
        self.assertEqual(self.torch.autocast_calls[-1], ("cuda", "float16"))
        opts = call[4]
        self.assertTrue(opts["original_split"])
        self.assertEqual(opts["token_step"], 250)
        self.assertEqual(opts["max_word_dur"], 4.0)
        self.assertIsNone(opts["verbose"])
        self.assertFalse(opts["vad"])
        self.assertFalse(opts["remove_instant_words"])
        self.assertEqual([w["word"] for w in words], [" we", " ride", " tonight", " lights", " on"])
        self.assertEqual(set(words[0]), {"word", "start", "end", "probability"})

    def test_windowed_alignment_returns_song_time(self):
        al = self.make()
        audio = [0.0] * (16000 * 60)
        words = al.align(audio, ["hook line"], "en", start=20.0, end=30.0)
        self.assertEqual(self.model.calls[-1][1], 16000 * 10)
        self.assertAlmostEqual(words[0]["start"], 20.5)
        self.assertEqual(al.align(audio, ["x"], "en", start=59.9, end=60.2), [])
        self.assertEqual(al.align(audio, ["", "  "], "en"), [])

    def test_autocast_trouble_retries_without_it(self):
        al = self.make()
        self.model.fail = [RuntimeError("expected scalar type Half but found Float")]
        words = al.align([0.0] * 16000 * 5, ["one two"], "en")
        self.assertEqual(len(words), 2)
        self.assertFalse(self.model.calls[-1][5])
        self.assertEqual(al.device, "cuda")

    def test_oom_moves_whisper_to_the_cpu_for_good(self):
        al = self.make()
        self.model.fail = [OutOfMemoryError("CUDA out of memory")]
        words = al.align([0.0] * 16000 * 5, ["one two"], "en")
        self.assertEqual(len(words), 2)
        self.assertEqual(al.device, "cpu")
        self.assertEqual(self.model.device, "cpu")
        self.assertEqual(self.model.linear.dtype, "float32")
        self.assertIn("CPU", self.warnings[-1])
        al.transcribe([0.0] * 16000, "en")
        self.assertFalse(self.model.calls[-1][2], "fp16 must be off on the CPU")

    def test_no_room_on_the_gpu_at_load(self):
        self.cuda_oom = True
        al = self.make()
        self.assertEqual(al.device, "cpu")
        self.assertEqual(self.model.linear.dtype, "float32")

    def test_cpu_requested(self):
        al = self.make(device="cpu")
        self.assertEqual(al.device, "cpu")
        al.align([0.0] * 16000 * 5, ["a b"], "en")
        self.assertFalse(self.model.calls[-1][5])

    def test_transcribe_shape(self):
        al = self.make()
        segs = al.transcribe([0.0] * 16000 * 5, "es")
        call = self.model.calls[-1]
        self.assertEqual(call[1], "es")
        self.assertTrue(call[2])
        self.assertFalse(call[3]["condition_on_previous_text"])
        self.assertEqual(len(segs), 1)
        self.assertEqual([w["word"] for w in segs[0]["words"]], [" hey", " now"])

    def test_refine_is_off_by_default(self):
        al = self.make()
        al.align([0.0] * 16000 * 5, ["a b"], "en")
        self.assertNotIn("refine", [c[0] for c in self.model.calls])
        al = self.make(refine=True)
        al.align([0.0] * 16000 * 5, ["a b"], "en")
        self.assertIn("refine", [c[0] for c in self.model.calls])

    def test_a_model_that_wont_load_is_an_engine_error(self):
        with self.assertRaises(separate.EngineError) as ctx:
            self.make(name="broken")
        self.assertIn("checksum", str(ctx.exception))

    def test_language_names(self):
        self.assertEqual(align.normalize_language("EN"), "en")
        self.assertEqual(align.normalize_language("en-US"), "en")
        self.assertEqual(align.normalize_language("Spanish"), "es")
        self.assertEqual(align.normalize_language("pt_BR"), "pt")
        self.assertIsNone(align.normalize_language("klingon"))
        self.assertIsNone(align.normalize_language(None))

    def test_model_files(self):
        self.assertEqual(align.model_file("large-v3"), "large-v3.pt")
        self.assertEqual(align.model_file("large"), "large-v3.pt")
        self.assertEqual(align.model_file("turbo"), "large-v3-turbo.pt")


if __name__ == "__main__":
    unittest.main()
