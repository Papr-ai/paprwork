"""Stream trusted local RGB pixels to FFmpeg. Validate the actual delivery file, not the in-memory inputs."""
from __future__ import annotations

import json
import shutil
import subprocess
import threading
from pathlib import Path

from PIL import Image, ImageChops

FPS = 24
SIZES = {'16:9': (1920, 1080), '9:16': (1080, 1920), '1:1': (1080, 1080)}


def tools():
    if not all(shutil.which(p) for p in ('ffmpeg', 'ffprobe')):
        raise RuntimeError('Install FFmpeg with ffprobe and libx264')
    r = subprocess.run(['ffmpeg', '-hide_banner', '-encoders'], capture_output=True, timeout=10, check=True)
    if b' libx264 ' not in r.stdout:
        raise RuntimeError('FFmpeg needs the libx264 encoder')


def encode(path: Path, images, size, count):
    w, h = size
    command = ['ffmpeg', '-nostdin', '-v', 'error', '-n', '-f', 'rawvideo', '-pix_fmt', 'rgb24',
               '-s', f'{w}x{h}', '-r', str(FPS), '-i', 'pipe:0', '-an', '-c:v', 'libx264', '-threads', '4',
               '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', str(path)]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL) as p:
        timer = threading.Timer(420, p.kill)
        timer.start()
        try:
            sent = 0
            for frame in images:
                if frame.size != size or frame.mode != 'RGB' or sent >= count:
                    raise ValueError('Unexpected animation frame')
                p.stdin.write(frame.tobytes())
                sent += 1
            p.stdin.close()
            if p.wait(timeout=45) or sent != count:
                raise RuntimeError('Incomplete MP4')
        finally:
            timer.cancel()
            if p.poll() is None:
                p.kill()
                p.wait()


def review(path: Path, size, count, *, require_motion=True):
    probe = subprocess.check_output(['ffprobe', '-v', 'error', '-show_entries',
        'stream=codec_name,width,height,nb_frames,avg_frame_rate,duration,pix_fmt', '-of', 'json', str(path)], timeout=25)
    streams = json.loads(probe)['streams']
    video, = streams
    if (video['codec_name'] != 'h264' or video['pix_fmt'] != 'yuv420p' or
            (video['width'], video['height']) != size or int(video['nb_frames']) != count or
            video['avg_frame_rate'] != '24/1' or abs(float(video['duration'])-count/FPS) > .002):
        raise ValueError('Wrong video format, frame count or timing')
    # Decode every frame but pipe only five small samples across the process boundary.
    indices = [round((count-1)*i/4) for i in range(5)]
    tw = 320 if size[0] >= size[1] else 180
    th = round(tw*size[1]/size[0])
    pick = '+'.join(f'eq(n\\,{i})' for i in indices)
    rgb = subprocess.check_output(['ffmpeg', '-nostdin', '-xerror', '-v', 'error', '-i', str(path),
        '-vf', f'select={pick},scale={tw}:{th}:flags=area', '-fps_mode', 'passthrough',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], timeout=90)
    n = tw*th*3
    if len(rgb) != 5*n:
        raise ValueError('Frame sampling failed')
    samples = [Image.frombytes('RGB', (tw, th), rgb[i:i+n]) for i in range(0, len(rgb), n)]
    strip = Image.new('RGB', (tw*5, th))
    changes, contrasts = [], []
    for i, image in enumerate(samples):
        strip.paste(image, (i*tw, 0))
        contrasts.append(max(hi-lo for lo, hi in image.getextrema()))
        if i:
            diff = ImageChops.difference(samples[i-1], image).convert('L')
            changes.append(sum(diff.histogram()[7:]))
    if max(contrasts) < 10 or (require_motion and max(changes) < 10):
        raise ValueError('Blank or static animation; revise the direction before trying again')
    strip.save(path.with_name('review.jpg'), quality=92)
    samples[2].save(path.with_name('poster.jpg'), quality=94)
    return {'sample_frames': indices, 'changed_pixels': changes, 'contrast': contrasts}
