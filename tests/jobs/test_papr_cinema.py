"""No sign-in, downloads or GPU needed. Set CINEMA_SMOKE=1 for native Blender."""

import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src/resources/job-sdk"))
from papr_animation import MODEL, cinema, file_digest, studio
from papr_animation.cinema import device, runner

SHOT = Path(__file__).with_name("fixtures").joinpath("light.cinema").read_text()


class Cinema(unittest.TestCase):
    def test_scene(self):
        doc = cinema.parse(SHOT)
        self.assertEqual(len(doc["objects"]), 26)
        self.assertEqual(doc["objects"]["handle"][3], "lantern")
        self.assertEqual(doc["camera"][0], 48)
        self.assertLess(len(cinema.SYSTEM), 6000)
        self.assertEqual(doc, json.loads(json.dumps(doc, allow_nan=False)))

    def test_timing_and_contact(self):
        self.assertEqual(device.arc([0, 0, 0], [2, 0, 0], 1, 0.5), [1, 0, 1.22625])
        self.assertEqual(device.arc([0, 0, 0], [2, 0, 1], 0.6, 1), [2, 0, 1])
        spec = cinema.parse(
            SHOT + "joint('eyes',o)\nanimate('eyes','scale',[(0,(1,1,.1)),(1,(1,1,1))])"
        )
        self.assertEqual(spec["tracks"][-1][2][-1][1][2], 1)

    def test_reject(self):
        for bad in [
            "import os",
            'open("a")',
            "a=bpy.ops",
            'exec("pass")',
            "x=(0,0,0)[1]",
            'x="a"*900000',
            "x=10**10000",
            "x=True",
            "x=1e9999",
            "x=5/0",
            "x=sin(1,2)",
            "for i in range(257): x=1",
            "while True: x=0",
            "x=lambda:1",
            "x=()",
            "a=__file__",
            "for j in range(128):\n for k in range(128):\n  for a in range(128): x=2",
            'joint("../../x",o)',
            'joint("orphan",o,parent="absent")',
            'joint("lantern",o)',
            "camera(45,0,[(0,o,o)])",
            'world("#000000",0)',
            'mat("bad","#ff0000",2)',
            'part("p","file","clay",o,(1,1,1))',
            'part("p","box","clay",o,(1,1,1),bevel=.7)',
            'mesh("m","clay",o,[o,o,o],[(0,1,6)])',
            'animate("body","path",[(0,o),(1,o)])',
            'animate("body","rotation",[(1,o),(0,o)])',
            'throw("body",o,o,.7,.4)',
            'light("lamp","area",o,o,"#FFFFFF",100,1)',
            'lathe("m","clay",o,[(0,0),(1,1)])',
            'mat("x","#FFFFFF",.6,metal=1,metal=0)',
            'joint("x",o,**x)',
            'for i in range(96): mat(tag("d",i),"#123456",.8)',
            'for i in range(32): light(tag("d",i),"point",o,o,"#FFFFFF",1,1)',
            'for i in range(12):\n for j in range(201): joint(tag("a",201*i+j),o)',
            "x=" + "-" * 5000 + "1",
            "#" * 64001,
        ]:
            with self.subTest(bad=bad[:38]), self.assertRaises(ValueError):
                cinema.parse(SHOT + "\n" + bad)

    def test_transport(self):
        raw = {
            "text": SHOT,
            "model": MODEL,
            "route": "sign-in",
            "provider": "openai",
            "level": "high",
            "usage": {},
            "costUsd": 0,
        }
        with patch.object(studio, "_send", return_value=raw) as send:
            doc = cinema.author("Direct this", count=12)
            self.assertEqual(
                doc["source"]["authored_sha256"], hashlib.sha256(SHOT.strip().encode()).hexdigest()
            )
            self.assertEqual(send.call_args.args[2:4], ("sign-in", "high"))
            self.assertEqual(set(send.call_args.kwargs), {"system"})
            send.reset_mock()
            for kwargs in [{"route": "api-key"}, {"footage": "guided"}, {"level": "persistent"}]:
                with self.assertRaises(ValueError):
                    studio.generate(".", "abc", count=12, renderer="cinema", **kwargs)
            with (
                patch.object(runner, "check", side_effect=RuntimeError),
                self.assertRaises(RuntimeError),
            ):
                studio.generate(".", "abc", count=12, renderer="cinema")
            with self.assertRaises(ValueError):
                cinema.render(".", SHOT + "\n", count=12, source=doc["source"])
            send.assert_not_called()

    def test_device(self):
        for platform, available, expect in [
            ("darwin", ["METAL"], "METAL"),
            ("win32", ["CUDA", "OPTIX"], "OPTIX"),
            ("win32", ["CUDA"], "CUDA"),
            ("win32", ["HIP"], "HIP"),
            ("win32", ["ONEAPI"], "ONEAPI"),
            ("darwin", ["CUDA"], "CPU"),
            ("win32", [], "CPU"),
        ]:
            prefs = SimpleNamespace(
                devices=[SimpleNamespace(type=t, use=False) for t in available],
                refresh_devices=lambda: None,
            )
            self.assertEqual(device.select(prefs, platform), expect)
            self.assertEqual(device.select(prefs, platform, True), "CPU")

    def test_desktop_only(self):
        for env in (
            {"PAPR_LLM_PROXY_URL": "x"},
            {"PAPR_FILES_PROXY_URL": "x"},
            {"GATEWAY_MODE": "cloud_agent"},
        ):
            with patch.dict(os.environ, env), self.assertRaises(RuntimeError):
                runner.runtime()
        with patch.dict(os.environ, {"FAKE_KEY": "secret", "PYTHONPATH": "/foo"}):
            child = runner.isolated(Path.cwd())
            self.assertNotIn("FAKE_KEY", child)
            self.assertNotIn("PYTHONPATH", child)
        with tempfile.TemporaryDirectory() as folder, patch.object(runner.sys, "platform", "win32"):
            exe = Path(folder) / "Blender Foundation/Blender 5.2/blender.exe"
            exe.parent.mkdir(parents=True)
            exe.touch()
            with patch.dict(os.environ, {"ProgramFiles": folder}):
                cmd = runner.runtime()
                self.assertEqual(cmd[0], str(exe))
                self.assertIn("--disable-autoexec", cmd)
                self.assertIn("--offline-mode", cmd)

    def test_failed_take_cleanup(self):
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(runner, "check", return_value=[]),
            patch.object(runner, "draw", side_effect=RuntimeError),
        ):
            with self.assertRaises(RuntimeError):
                cinema.render(tmp, SHOT, count=12)
            self.assertEqual(list(Path(tmp).iterdir()), [])

    @unittest.skipUnless(os.getenv("CINEMA_SMOKE") == "1", "opt-in local Blender test")
    def test_native(self):
        with tempfile.TemporaryDirectory(prefix="Cinema proof ") as tmp:
            # Replaying a sorted JSON scene used to detach children listed before their parent.
            reordered = json.loads(json.dumps(cinema.parse(SHOT), sort_keys=True))
            names = list(reordered["objects"])
            self.assertLess(names.index("handle"), names.index("lantern"))
            with patch.object(cinema, "parse", return_value=reordered):
                take = cinema.render(
                    tmp, SHOT, count=12, samples=4, cpu=os.getenv("CINEMA_CPU") == "1"
                )
            info = json.loads((take / "receipt.json").read_text())
            expected = sum(bool(obj[3]) for obj in reordered["objects"].values())
            self.assertEqual(info["cinema"]["parented"], expected)
            self.assertEqual(info["frames"], 12)
            self.assertEqual(info["video_sha256"], file_digest(take / "animation.mp4"))
            self.assertEqual(info["blend_sha256"], file_digest(take / "scene.blend"))
            self.assertEqual(info["review"]["sample_frames"], [0, 3, 6, 8, 11])
            self.assertEqual(info["size"], [1920, 1080])


if __name__ == "__main__":
    unittest.main()
