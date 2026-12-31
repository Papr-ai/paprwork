"""Validate every expanded instruction before opening Blender. No bpy dependency."""

import itertools
import math
import re

from .language import Parser, label, number, require


def vec(x, low=-500, high=500):
    require(isinstance(x, (tuple, list)) and len(x) == 3)
    return [number(v, low, high) for v in x]


def rgb(x):
    require(isinstance(x, str) and re.fullmatch("#[0-9A-Fa-f]{6}", x))
    return x


def validate_keys(rows, fn):
    require(isinstance(rows, list) and 2 <= len(rows) <= 32)
    last = -1
    out = []
    for time, value in rows:
        require(number(time, 0, 1) - last >= 0.0001)
        out.append([time, fn(value)])
        last = time
    return out


def energy(value, high):
    if isinstance(value, list):
        return validate_keys(value, lambda v: number(v, 0, high))
    return number(value, 0, high)


def parse(text):
    materials, objects, tracks, depth = {}, {}, [], {"": 0}
    result = {"materials": materials, "objects": objects, "tracks": tracks}
    channels = set()
    lights = geometry = cost = 0

    def world(color, strength):
        require("world" not in result)
        result["world"] = [rgb(color), number(strength, 0, 5)]

    def camera(mm, fstop, keys):
        require("camera" not in result and 1 <= len(keys) <= 32)
        number(fstop, 0, 32)
        require(fstop == 0 or fstop >= 0.7)
        last = -1
        for t, eye, target in keys:
            require(number(t, 0, 1) - last >= 0.0001 and math.dist(vec(eye), vec(target)) > 0.01)
            last = t
        result["camera"] = [number(mm, 18, 135), fstop, keys]

    def mat(name, color, rough, metal=0, coat=0, glass=0, grain=0, glow=0):
        require(label(name) not in materials and len(materials) < 96)
        materials[name] = [
            rgb(color),
            *[number(x, 0, 1) for x in (rough, metal, coat, glass, grain)],
            energy(glow, 80),
        ]

    def add(name, op, at, rot, parent, params, material=None, weight=0):
        nonlocal cost, geometry
        require(label(name) not in depth and depth[parent] < 12 and len(objects) < 2400)
        if op not in ("light", "joint"):
            require(material in materials)
            geometry += 1
        cost += weight
        require(cost <= 1500000)
        depth[name] = depth[parent] + 1
        objects[name] = [op, vec(at), vec(rot, -3600, 3600), parent, material, params]

    def joint(name, at, rot=(0, 0, 0), parent=""):
        add(name, "joint", at, rot, parent, [])

    def part(name, shape, material, at, size, rot=(0, 0, 0), parent="", bevel=0):
        weight = {"box": 8, "drum": 128, "ring": 1024, "orb": 1100}[shape]
        vec(size, 0.0001, 500)
        require(number(bevel, 0, 50) < min(size) / 2 and (not bevel or shape in ("box", "drum")))
        add(name, shape, at, rot, parent, [size, bevel], material, weight + (640 if bevel else 0))

    def lathe(name, material, at, profile, rot=(0, 0, 0), parent=""):
        require(2 <= len(profile) <= 48)
        for r, z in profile:
            number(r, 0.00001, 200)
            number(z, -200, 200)
        require(all(a != b for a, b in itertools.pairwise(profile)))
        add(name, "lathe", at, rot, parent, profile, material, 64 * len(profile))

    def tube(name, material, at, points, radius, parent=""):
        require(2 <= len(points) <= 48)
        add(
            name,
            "tube",
            at,
            (0, 0, 0),
            parent,
            [[vec(p) for p in points], number(radius, 0.00001, 10)],
            material,
            144 * len(points),
        )

    def mesh(name, material, at, vertices, faces, parent=""):
        require(3 <= len(vertices) <= 128 and 1 <= len(faces) <= 192)
        for p in vertices:
            vec(p)
        for f in faces:
            require(len(f) in (3, 4) and len(set(f)) == len(f))
            require(all(type(i) is int and 0 <= i < len(vertices) for i in f))
        add(name, "mesh", at, (0, 0, 0), parent, [vertices, faces], material, len(vertices))

    def light(name, kind, at, aim, color, power, width, parent=""):
        nonlocal lights
        lights += 1
        require(lights <= 32 and kind in ("point", "area"))
        require(kind == "point" or math.dist(vec(at), vec(aim)) > 0.0001)
        add(
            name,
            "light",
            at,
            (0, 0, 0),
            parent,
            [kind, vec(aim), rgb(color), energy(power, 50000), number(width, 0.0001, 200)],
        )

    def reserve(name, channel):
        require(name in objects and (name, channel) not in channels and len(channels) < 256)
        require(objects[name][0] != "light")
        channels.add((name, channel))

    def animate(name, channel, keys):
        reserve(name, channel)
        lo, hi = {"rotation": (-3600, 3600), "location": (-500, 500), "scale": (0.001, 10)}[channel]
        if channel == "scale" and objects[name][0] == "joint":
            hi = 1.5  # allow grouped blinks without exponential scale growth
        tracks.append([name, channel, validate_keys(keys, lambda v: vec(v, lo, hi))])

    def throw(name, start, end, t0, t1):
        reserve(name, "location")
        require(number(t1, 0, 1) - number(t0, 0, 1) >= 0.001)
        tracks.append([name, "throw", [vec(start), vec(end), t0, t1]])

    Parser(
        {
            fn.__name__: fn
            for fn in (world, camera, mat, joint, part, lathe, tube, mesh, light, animate, throw)
        }
    ).read(text)
    require("world" in result and "camera" in result and lights and geometry)
    return result
