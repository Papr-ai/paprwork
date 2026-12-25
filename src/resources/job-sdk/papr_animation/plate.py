"""Read only the short, silent MP4 returned by the desktop's native picker.

No user or model paths; no attachment API. One RGB frame in flight at a time.
"""
import base64
from contextlib import contextmanager
from pathlib import Path
import subprocess
import tempfile
import threading
from PIL import Image

LIMIT = 3 * 1024 * 1024


def unpack(value):
    if type(value) is not str or not 32 <= len(value) <= 4 * LIMIT // 3:
        raise ValueError('Missing or oversized local background')
    raw = base64.b64decode(value, validate=True)
    if raw[4:8] != b'ftyp':
        raise ValueError('Invalid local background')
    return raw


@contextmanager
def frames(data, size, count):
    if type(data) is not bytes or not 24 <= len(data) <= LIMIT or data[4:8] != b'ftyp':
        raise ValueError('Expected a bounded local plate')
    w, h = size
    with tempfile.TemporaryDirectory(prefix='papr-plate-') as tmp:
        with (Path(tmp)/'plate.mp4').open('xb') as source:
            source.write(data)
        args = ['ffmpeg', '-nostdin', '-v', 'error', '-xerror', '-threads', '2', '-protocol_whitelist', 'file',
                '-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0', '-i', 'plate.mp4', '-an',
                '-map', '0:v:0', '-vf', f'scale={w}:{h}', '-fps_mode', 'passthrough', '-frames:v', str(count+1),
                '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']
        with subprocess.Popen(args, cwd=tmp, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
            timeout = threading.Timer(420, proc.kill)
            timeout.start()
            def read():
                chunk = proc.stdout.read(w*h*3)
                if len(chunk) != w*h*3:
                    raise ValueError('Incomplete background')
                return Image.frombytes('RGB', size, chunk)
            try:
                yield read
                if proc.stdout.read(1) or proc.wait(timeout=15):
                    raise ValueError('Background timing mismatch')
            finally:
                timeout.cancel()
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
