"""Astra-authored code animation for installed desktop jobs. Not a footage API."""
from __future__ import annotations

from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import tempfile

import papr_llm
from . import drawing, encoder
from .encoder import FPS, SIZES

MODEL = 'gpt-6.3-astra'
PROTOCOL = 1


def quote(count=1):
    """No generation, account access, or file writes. Illustrative value, NOT a bill/cap."""
    if type(count) is not int or not 0 <= count <= 32:
        raise ValueError('Expected 0..32 programs')
    return dict(model=MODEL, route='sign-in', programs=count, input_per_shot=1500,
                output_per_shot=3500, estimated_api_equivalent_usd=round(count*.152, 3))


def check():
    """Check dependencies plus the gateway/auth path. No inference and no entitlement guarantee."""
    encoder.tools()
    return papr_llm.astra_program(probe=True)


def _validate(ratio, count):
    if ratio not in SIZES or type(count) is not int or not 12 <= count <= 288:
        raise ValueError('Use 16:9, 9:16 or 1:1 and 12..288 frames (24 fps)')


def author(direction: str, *, count: int, ratio='16:9'):
    """One explicitly requested, sign-in-only model call. No files sent, no free-form code run."""
    _validate(ratio, count)
    if not isinstance(direction, str) or not 0 < len(direction.strip()) <= 2400:
        raise ValueError('Provide a direction of 1..2400 characters')
    check()
    prompt = f'{ratio}, {count} frames at {FPS} fps, {count/FPS:.4f} seconds. Director: {direction.strip()}'
    reply = papr_llm.astra_program(prompt, system=drawing.SYSTEM)
    program = drawing.parse(reply['text'])
    return dict(program=program, source=dict(model=reply['model'], provider=reply['provider'],
                route=reply['route'], usage=reply['usage'], direction_sha256=sha256(prompt.encode()).hexdigest()))


def render(root, program, *, count: int, ratio='16:9', source=None, background=None):
    """Render validated Motion/1, Solid/2 or replay a saved program offline into a new private directory.

    root is trusted job configuration, not a model parameter. Caller supplies provenance only for
    a verified author() result. Read receipt.json as the commit marker, never a partial video.
    """
    _validate(ratio, count)
    engine = drawing
    if isinstance(program,dict) and program.get('v') == 2:
        from . import solid as engine
    if background is not None and engine is drawing:
        raise ValueError('Local backgrounds require Solid/2')
    program = engine.parse(json.dumps(program, allow_nan=False))
    encoder.tools()
    root = Path(root).expanduser().resolve()
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix='motion-', dir=root))
    try:
        code = json.dumps(program, sort_keys=True, separators=(',', ':')).encode()
        (folder/'program.json').write_bytes(code)
        partial = folder/'partial.mp4'
        size = SIZES[ratio]
        from contextlib import closing
        options = {} if background is None else {'background': background}
        with closing(engine.frames(program, size, count, **options)) as frames:
            encoder.encode(partial, frames, size, count)
        metrics = encoder.review(partial, size, count)
        receipt = dict(protocol=program['v'], source=source or {'model': None, 'route': 'local'},
                       program_sha256=sha256(code).hexdigest(), fps=FPS, frames=count, size=size,
                       review=metrics, video_sha256=file_digest(partial))
        if background is not None:
            receipt['background_sha256'] = sha256(background).hexdigest()
        partial.rename(folder/'animation.mp4')
        marker = folder/'receipt.tmp'
        marker.write_text(json.dumps(receipt, sort_keys=True), encoding='utf8')
        marker.rename(folder/'receipt.json')
        return folder
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise


def file_digest(path):
    h = sha256()
    with Path(path).open('rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def generate(root, direction: str, *, count: int, ratio='16:9'):
    """Use only after showing the directions, quote and receiving confirmation."""
    if os.environ.get('PAPR_LLM_PROXY_URL') or os.environ.get('PAPR_FILES_PROXY_URL'):
        raise RuntimeError('Desktop animation only')
    result = author(direction, count=count, ratio=ratio)
    return render(root, count=count, ratio=ratio, **result)
