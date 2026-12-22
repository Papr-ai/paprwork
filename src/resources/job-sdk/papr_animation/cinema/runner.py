"""Local worker boundary. Runtime is selected on the desktop, never in a scene or order."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image

from .. import encoder

WORKER = Path(__file__).resolve().with_name("worker.py")
MISSING = "Cinema needs Blender 5.2 LTS or later 5.x on this computer, plus FFmpeg."


def candidates(platform):
    if platform == "darwin":
        for root in (Path("/Applications"), Path.home() / "Applications"):
            yield root / "Blender.app/Contents/MacOS/Blender"
            yield from sorted(root.glob("Blender 5*.app/Contents/MacOS/Blender"), reverse=True)
    elif platform == "win32":
        root = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Blender Foundation"
        yield from sorted(root.glob("Blender 5.*/blender.exe"), reverse=True)


def runtime():
    if (
        sys.platform not in ("darwin", "win32")
        or any(os.environ.get(k) for k in ("PAPR_LLM_PROXY_URL", "PAPR_FILES_PROXY_URL"))
        or os.getenv("GATEWAY_MODE") == "cloud_agent"
    ):
        raise RuntimeError("Cinema requires a local Mac or Windows desktop job")
    exe = next((p for p in candidates(sys.platform) if p.is_absolute() and p.is_file()), None)
    if exe:
        return [
            str(exe),
            "--background",
            "--factory-startup",
            "--disable-autoexec",
            "--offline-mode",
            "--python-exit-code",
            "1",
            "--python",
            str(WORKER),
            "--",
        ]
    # Optional developer install: only the current interpreter's isolated wheel.
    return [sys.executable, "-IBu", str(WORKER)]


def isolated(folder):
    env = {
        k: os.environ[k]
        for k in (
            "SystemRoot",
            "WINDIR",
            "TEMP",
            "TMP",
            "TMPDIR",
            "HOME",
            "USERPROFILE",
            "LOCALAPPDATA",
            "APPDATA",
            "LANG",
            "PROGRAMDATA",
            "PROGRAMFILES",
            "USER",
            "USERNAME",
        )
        if k in os.environ
    }
    env["PATH"] = (
        os.defpath
        if sys.platform != "win32"
        else str(Path(env.get("SystemRoot", r"C:\Windows")) / "System32")
    )
    env.update(BLENDER_USER_RESOURCES=str(folder / "prefs"), PYTHONNOUSERSITE="1")
    return env


def launch(cmd, folder, timeout):
    with subprocess.Popen(
        cmd,
        cwd=folder,
        env=isolated(folder),
        shell=False,
        stdin=subprocess.DEVNULL,
        stderr=subprocess.STDOUT,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as child:
        try:
            if child.wait(timeout=timeout):
                raise RuntimeError("Cinema worker failed; no model retry or renderer substitution")
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()


def check(root, count, size):
    cmd = runtime()
    encoder.tools()
    root = Path(root).expanduser().resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if shutil.disk_usage(root).free < size[0] * size[1] * count * 4 + 1024**3:
        raise RuntimeError("Free more disk space before rendering this shot")
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        try:
            launch([*cmd, "--probe"], Path(tmp), 45)
            if not (Path(tmp) / "ready").is_file():
                raise RuntimeError(MISSING)
        except (RuntimeError, OSError, subprocess.TimeoutExpired):
            raise RuntimeError(MISSING) from None
    return cmd


def images(folder, count):
    for i in range(count):
        path = folder / f"frame-{i:04d}.png"
        with Image.open(path) as im:
            yield im.convert("RGB")
        path.unlink()


def draw(cmd, folder, scene, size, count, samples, cpu):
    # Render first. The legacy encoder's seven-minute watchdog is for encoding only.
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        work = Path(tmp)
        config = {
            "scene": scene,
            "size": size,
            "count": count,
            "samples": samples,
            "cpu": cpu,
            "frames": list(range(count)),
        }
        (work / "request.json").write_text(json.dumps(config, allow_nan=False), encoding="utf8")
        launch(cmd, work, min(21600, 300 + count * 150))
        stats = json.loads((work / "result.json").read_bytes())
        (work / "scene.blend").rename(folder / "scene.blend")
        encoder.encode(folder / "partial.mp4", images(work, count), size, count)
        return stats
