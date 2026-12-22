"""Fixed entry point for blender -b or an isolated Python with the official bpy wheel."""

import json
import os
import sys
import time

# Import just the Blender adapter, not the SDK (PIL and gateway are not needed here).
import types
from pathlib import Path

import bpy

pkg = types.ModuleType("_cinema_worker")
pkg.__path__ = [str(Path(__file__).resolve().parent)]
sys.modules[pkg.__name__] = pkg
from _cinema_worker import device, stage


def main():
    root = Path.cwd()
    if not (5, 2) <= bpy.app.version[:2] < (6, 0):
        raise RuntimeError("Use Blender 5.2 LTS or later 5.x")
    if "--probe" in sys.argv:
        (root / "ready").write_text(bpy.app.version_string)
        return
    config = json.loads((root / "request.json").read_bytes())
    bpy.ops.wm.read_factory_settings(use_empty=True)
    s = bpy.context.scene
    r = s.render
    r.resolution_x, r.resolution_y = config["size"]
    r.resolution_percentage, r.fps, r.fps_base = 100, 24, 1.0
    r.image_settings.file_format = "PNG"
    r.image_settings.color_mode = "RGB"
    r.image_settings.color_depth = "8"
    r.image_settings.compression = 12
    r.filepath = "//frames/"
    n = s.frame_end = config["count"]
    backend = device.setup(bpy, s, config["samples"], config["cpu"])
    models = stage.stage(s, config["scene"], n)
    stats = {
        "backend": backend,
        "version": bpy.app.version_string,
        "samples": s.cycles.samples,
        "objects": len(s.objects),
        "parented": sum(obj.parent is not None for obj in s.objects),
        "meshes": models,
        "denoiser": s.cycles.denoiser,
        "gpuDenoise": s.cycles.denoising_use_gpu,
        "tile": s.cycles.tile_size,
        "view": s.view_settings.view_transform,
    }
    print(f"Cinema | Cycles {backend}, {len(s.objects)} objects", flush=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(root / "scene.blend"), compress=True)
    start = time.monotonic()
    parent = os.getppid()
    for i in config["frames"]:
        if (
            os.getppid() != parent
            or not (root / "request.json").exists()
            or (root / "cancel").exists()
        ):
            raise RuntimeError("Cancelled")
        s.frame_set(i + 1)
        r.filepath = str(root / f"frame-{i:04d}.png")
        if "FINISHED" not in bpy.ops.render.render(write_still=True):
            raise RuntimeError("Render cancelled")
        if i % 12 == 0:
            print(f"Cinema | rendered frame {i + 1}/{n}", flush=True)
    stats["seconds"] = round(time.monotonic() - start, 2)
    (root / "result.json").write_text(json.dumps(stats), encoding="utf8")


if __name__ == "__main__":
    main()
