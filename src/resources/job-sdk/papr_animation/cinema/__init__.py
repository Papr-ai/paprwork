"""Desktop Blender Cinema, explicit sign-in only. No provider fallback."""

import hashlib
import json
import shutil
import tempfile
from pathlib import Path

from .. import _validate, encoder, file_digest
from .language import SYSTEM, require
from .scene import parse


def author(direction, *, count, ratio="16:9", level="high"):
    """One confirmed text-only direction. Does not run the returned source."""
    from ..studio import _send

    _validate(ratio, count)
    require(type(direction) is str and 0 < len(direction.strip()) <= 2400)
    require(level in ("medium", "high", "max"))
    prompt = f"{ratio}, {count} frames at 24 fps, {count / 24:.4f} seconds. Director: {direction.strip()}"
    reply = _send("scene", prompt, "sign-in", level, system=SYSTEM)
    text = reply["text"].strip()
    if text.startswith(("```python\n", "```\n")) and text.endswith("\n```"):
        text = text.split("\n", 1)[1][:-4].strip()
    parse(text)
    source = {k: reply[k] for k in ("model", "provider", "route", "level", "usage", "costUsd")}
    source.update(
        renderer="cinema",
        strict=False,
        direction_sha256=hashlib.sha256(prompt.encode()).hexdigest(),
        authored_sha256=hashlib.sha256(text.encode()).hexdigest(),
    )
    return {"text": text, "source": source}


def generate(root, direction, *, count, ratio="16:9", level="high"):
    from .runner import check

    _validate(ratio, count)
    check(root, count, encoder.SIZES[ratio])
    return render(
        root, count=count, ratio=ratio, **author(direction, count=count, ratio=ratio, level=level)
    )


def render(root, text, *, count, ratio="16:9", source=None, samples=32, cpu=False):
    """Replay offline. Retain a native .blend and exact source, publish a receipt last."""
    from .runner import check, draw

    _validate(ratio, count)
    size = encoder.SIZES[ratio]
    scene = parse(text)
    require(type(samples) is int and 4 <= samples <= 256 and type(cpu) is bool)
    digest = hashlib.sha256(text.encode()).hexdigest()
    if source is not None:
        require(source.get("authored_sha256") == digest)
    root = Path(root).expanduser().resolve()
    command = check(root, count, size)
    folder = Path(tempfile.mkdtemp(prefix="cinema-", dir=root))
    try:
        (folder / "scene.cinema").write_bytes(text.encode())
        stats = draw(command, folder, scene, size, count, samples, cpu)
        partial = folder / "partial.mp4"
        metrics = encoder.review(partial, size, count)
        receipt = {
            "protocol": 3,
            "source": source or {"model": None, "route": "local"},
            "program_sha256": digest,
            "fps": 24,
            "frames": count,
            "size": size,
            "review": metrics,
            "video_sha256": file_digest(partial),
            "blend_sha256": file_digest(folder / "scene.blend"),
            "cinema": stats,
        }
        partial.rename(folder / "animation.mp4")
        marker = folder / "receipt.tmp"
        marker.write_text(json.dumps(receipt, sort_keys=True), encoding="utf8")
        marker.rename(folder / "receipt.json")
        return folder
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
