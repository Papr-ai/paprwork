# Cinema/3 · one editable shot at a time

**Purpose:** let a local Electron Python job use Blender Cycles without letting a prompt choose a script or binary to execute. Not a native footage model, an unrestricted Blender agent, or an unattended feature-film generator. Solid/2 and Motion/1 are unchanged. The app selects Cinema explicitly, never by guessing from a prompt.

## Run it

Install Blender 5.2 LTS or a later 5.x in Applications on macOS or the Blender Foundation directory under Program Files on Windows. Install FFmpeg including ffprobe and libx264. Desktop jobs already receive the unpacked Python SDK. Use a local-only job with Pillow and NumPy. No Blender application, model weights, brand art, personal projects or secrets are shipped with the SDK. For testing without the GUI application use a separate CPython 3.13 environment with the [official bpy 5.2.6 wheel](https://pypi.org/project/bpy/5.2.6/). A standalone install is preferred over a wheel. Studio doesn't install or download anything.

```python
from pathlib import Path
from papr_animation import studio, cinema
# Only after showing the text, usage and obtaining approval for this test.
folder = studio.generate(Path.home()/'Studies',
    'A hand-thrown porcelain teapot hesitates, then bows to fill a chipped cup. '
    'Keep both bases on the counter. Cool morning edge, one warm practical. '
    'The cup catches the window in reflection. Hold for the last 12 frames.',
    renderer='cinema', route='sign-in', level='high', ratio='16:9', count=72)
# Optional offline replay after editing a local copy, with a new output directory.
text = (folder/'scene.cinema').read_text(encoding='utf8')
# cinema.render(folder.parent, text, count=72, samples=64, cpu=True)
```

The job calls the existing loopback Studio endpoint once, pinned to GPT-6.3 Astra and the approved sign-in route and fixed effort. Only text leaves the desktop. This path does not accept paid routes, footage, persistent reasoning, computer use or automatic review. Do not claim model review from the strip. Stop on invalid output or unavailable hardware/software; no silent fallback to another model or media type. `author` returns a validated program without rendering. Local edits are local replays, not the exact provider output. Keep the original and revised source hashes separately.

Inspect `scene.blend` (geometry, cameras, material nodes, F-curves), `scene.cinema`, `animation.mp4`, `review.jpg`, `poster.jpg` and the final `receipt.json`. The native 24 fps master is 1920×1080, 1080×1920 or 1080 square. A shot spans 12–288 frames. The preview is not the master. Review the motion in context before authorizing more shots; separate shots do not share a rig automatically. Use ordinary film editing for mix, captions and brand lockup, never model-drawn logos. Match the original cue sheet independently.

## Why these choices

- **Act before polishing.** OpenAI’s [Two Taps](https://developers.openai.com/showcase/two-taps) blocks gestures and camera work in Blender; [The Little Door](https://developers.openai.com/showcase/the-little-door) times eye motion, pauses and camera weight in a different, custom Metal renderer. [Vesper House](https://developers.openai.com/showcase/vesper-house) uses Cycles, lighting studies and refinement. Adopt their process, not their shots or characters. The [architectural workflow](https://developers.openai.com/blog/architectural-visualization-with-astra) also distinguishes inspecting editable geometry from looking at rendered light.
- **Physical continuity.** December 2026 preprints [4DCodeArena](https://arxiv.org/abs/2612.22564) and [BlenderArena](https://arxiv.org/abs/2612.19785) motivate testing contact over time and inspecting production artifacts in addition to a hero still. They are not evidence of this implementation’s score. Use a common metric stage, parented local pivots and the same scene across every frame. `throw` interpolates endpoints with local 9.81 m/s² gravity sampled at 65 keys, not collision, fluid, cloth or skeletal dynamics. Validate contact and occlusion with shot-specific geometry checks, not just pixel differences. Watch the cut at normal speed, then step frames over the contact.
- **Allocate samples instead of enlarging a small render.** [Bálint et al., ACM TOG / SIGGRAPH 2026](https://balint.io/fssa/) address sparse real-time sampling. We take the design cue, **not** their learned sampler. Use [Cycles adaptive sampling](https://docs.blender.org/manual/en/5.3/render/cycles/render_settings/sampling.html), a 32-sample ceiling by default, fixed seed, half-frame shutter, AgX and Open Image Denoise with [normal/albedo guides](https://docs.blender.org/manual/en/5.3/render/cycles/render_settings/sampling.html). These settings do not guarantee temporal stability; check glossy edges and bokeh for shimmer.
- **Use the renderer’s own [compute devices](https://docs.blender.org/manual/en/5.1/render/cycles/gpu_rendering.html).** Metal on Apple Silicon; probe OptiX, CUDA, HIP and oneAPI in that order on Windows. If none is enumerated, use CPU and record it. Hardware/driver support varies. No Neural Engine path or automatic retry of an already failed GPU render. Small tiles and shared meshes limit memory use. Respect the desktop scheduler. Keep additional disk headroom; the preflight is a minimum, not a quota.
- **Keep UI off the image.** [Apple HIG: Materials](https://developer.apple.com/design/human-interface-guidelines/materials) informs the companion control sheet. Keep the frame unobscured, use one action and allow reduced transparency. The SDK is intentionally UI-free.

## Execution boundary and tests

Cinema syntax resembles Python, but an allowlist interpreter walks only bounded expressions, literal values, loops, assignments and fixed commands. It never evaluates model code. See `cinema/language.py` for the exact grammar and `scene.py` for dimensions, topology and budgets (64 KB source, 2,400 objects, 96 materials, 32 lights, 256 animation tracks, bounded expansion). Every parameter crossing into Blender is validated data, not a path, driver, operator or expression. Worker scripts are bundled with the desktop app. No shell, user-supplied blend file, network fetch or external model assets. Sanitize worker environment and start the CLI with factory settings, offline mode and auto-exec disabled. This is **not an OS sandbox**; [Blender scripts have full process authority](https://docs.blender.org/manual/en/latest/advanced/scripting/security.html). Trust only the installed runtime and the shipped worker. Never execute `.cinema` as Python. Account for GPU driver failures, interrupted jobs and temporary disk use; only a completed receipt is a take.

`python -B tests/jobs/test_papr_cinema.py -v` runs offline. Set `CINEMA_SMOKE=1` on a configured Mac or Windows host for the native fixture; `CINEMA_CPU=1` forces a CPU test. CI exercises software rendering, not physical GPU drivers. Before release test packaged Electron on both platforms, including cancelling a long shot, a missing Blender install, a real authorized sign-in, and private take playback. Keep unreviewed material local.
