"""No bpy import: test the exact routing logic with fake Cycles preferences in CI."""

import os
import sys


def select(prefs, platform, force_cpu=False):
    if force_cpu:
        return "CPU"
    candidates = ("METAL",) if platform == "darwin" else ("OPTIX", "CUDA", "HIP", "ONEAPI")
    for backend in candidates:
        try:
            prefs.compute_device_type = backend
            prefs.refresh_devices()
            if any(d.type == backend for d in prefs.devices):
                for d in prefs.devices:
                    d.use = d.type == backend
                return backend
        except (ValueError, TypeError, RuntimeError, AttributeError):
            continue
    return "CPU"


def setup(bpy, scene, samples, cpu):
    scene.render.engine = "CYCLES"
    prefs = bpy.context.preferences.addons["cycles"].preferences
    backend = select(prefs, sys.platform, cpu)
    c = scene.cycles
    c.device = "CPU" if backend == "CPU" else "GPU"
    c.seed = 41
    c.use_animated_seed = False
    c.samples = samples
    c.use_adaptive_sampling = True
    c.adaptive_threshold = 0.025
    c.adaptive_min_samples = min(8, samples)
    c.max_bounces = 6
    c.diffuse_bounces = 2
    c.glossy_bounces = 3
    c.transmission_bounces = 5
    c.sample_clamp_indirect = 5
    c.use_denoising = True
    c.denoiser = "OPENIMAGEDENOISE"
    c.denoising_input_passes = "RGB_ALBEDO_NORMAL"
    c.denoising_use_gpu = (
        backend != "CPU" and getattr(prefs, "has_oidn_gpu_devices", lambda: False)()
    )
    # Bound per-pass memory on shared GPU/display devices. No cross-frame render cache.
    c.use_auto_tile = True
    c.tile_size = 512
    scene.render.use_persistent_data = False
    scene.render.threads_mode = "FIXED"
    scene.render.threads = min(4, os.cpu_count() or 1)
    scene.render.use_motion_blur = True
    scene.render.motion_blur_shutter = 0.5
    scene.view_settings.view_transform = "AgX"
    return backend


def arc(start, end, duration, t):
    """Endpoint interpolation + constant local gravity; no collision solver."""
    p = [a + t * (b - a) for a, b in zip(start, end)]
    p[2] += 0.5 * 9.81 * duration**2 * t * (1 - t)
    return p
