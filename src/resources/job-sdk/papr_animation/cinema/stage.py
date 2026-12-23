"""Build a self-contained, editable shot, with no external paths, scripts or drivers."""

from math import radians

import bpy
from mathutils import Vector

from .device import arc
from .geometry import geometry


def linear(rgb):
    def decode(n):
        return n / 12.92 if n <= 0.04045 else ((n + 0.055) / 1.055) ** 2.4

    return tuple(decode(c / 255) for c in bytes.fromhex(rgb[1:]))


def keyed(owner, path, values, count, convert=lambda x: x):
    if not isinstance(values, list):
        setattr(owner, path, convert(values))
        return
    for t, v in values:
        setattr(owner, path, convert(v))
        owner.keyframe_insert(data_path=path, frame=1 + t * (count - 1))


def material(name, spec, count):
    color, rough, metal, coat, glass, grain, glow = spec
    m = bpy.data.materials.new(name)
    if not m.node_tree:
        m.use_nodes = True
    nodes, links = m.node_tree.nodes, m.node_tree.links
    shader = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")
    p = shader.inputs
    p["Base Color"].default_value = (*linear(color), 1)
    m.diffuse_color = (*linear(color), 1)
    p["Roughness"].default_value = rough
    p["Metallic"].default_value = metal
    p["Coat Weight"].default_value = coat
    p["Transmission Weight"].default_value = glass
    p["Emission Color"].default_value = (*linear(color), 1)
    keyed(p["Emission Strength"], "default_value", glow, count)
    if grain:
        tex, bump = nodes.new("ShaderNodeTexNoise"), nodes.new("ShaderNodeBump")
        tex.location = (-600, -130)
        bump.location = (-330, -120)
        tex.inputs["Scale"].default_value = 90
        bump.inputs["Distance"].default_value = 0.0004
        bump.inputs["Strength"].default_value = grain
        links.new(tex.outputs["Fac"], bump.inputs["Height"])
        links.new(bump.outputs["Normal"], p["Normal"])
    return m


def make_light(name, args, count):
    kind, _, tint, energy, width = args
    light = bpy.data.lights.new(name, kind.upper())
    light.color = linear(tint)
    if kind == "area":
        light.shape = "DISK"
        light.size = width
    else:
        light.shadow_soft_size = width / 2
    keyed(light, "energy", energy, count)
    return light


def radians3(rot):
    return tuple(map(radians, rot))


def attach(scene, data, name, at):
    obj = bpy.data.objects.new(name, data)
    obj.location = at
    scene.collection.objects.link(obj)
    return obj


def stage(scene, spec, count):
    scene.world = bpy.data.worlds.new("Environment")
    if not scene.world.node_tree:
        scene.world.use_nodes = True
    bg = next(n for n in scene.world.node_tree.nodes if n.type == "BACKGROUND")
    bg.inputs["Color"].default_value = (*linear(spec["world"][0]), 1)
    bg.inputs["Strength"].default_value = spec["world"][1]
    materials = {name: material(name, params, count) for name, params in spec["materials"].items()}
    actors, instances = {}, {}
    for name, (op, at, rot, parent, mat, args) in spec["objects"].items():
        if op == "light":
            data = make_light(name, args, count)
        elif op == "joint":
            data = None
        else:
            signature = (op, mat, repr(args))
            if signature not in instances:
                data = geometry(name, op, args)
                data.materials.append(materials[mat])
                instances[signature] = data
            data = instances[signature]
        obj = actors[name] = attach(scene, data, name, at)
        obj.rotation_euler = radians3(rot)
        if op == "light" and args[0] == "area":
            obj.rotation_euler = (Vector(args[1]) - Vector(at)).to_track_quat("-Z", "Y").to_euler()
    # A JSON round trip can reorder objects. Bind only after every actor exists.
    for name, (_, _, _, parent, _, _) in spec["objects"].items():
        if parent:
            actors[name].parent = actors[parent]
    for name, channel, keys in spec["tracks"]:
        actor = actors[name]
        if channel == "throw":
            start, end, a, b = keys
            duration = (count - 1) * (b - a) / 24
            keys = [(a + (b - a) * i / 64, arc(start, end, duration, i / 64)) for i in range(65)]
            channel = "location"
        if channel == "rotation":
            keyed(actor, "rotation_euler", keys, count, radians3)
        else:
            keyed(actor, channel, keys, count)
    mm, stop, keys = spec["camera"]
    lens = bpy.data.cameras.new("Lens")
    lens.lens, lens.sensor_fit, lens.clip_start, lens.clip_end = mm, "HORIZONTAL", 0.003, 2500
    focus = attach(scene, None, "Focus point", keys[0][2])
    camera = scene.camera = attach(scene, lens, "Camera", keys[0][1])
    track = camera.constraints.new("TRACK_TO")
    track.target, track.track_axis, track.up_axis = focus, "TRACK_NEGATIVE_Z", "UP_Y"
    if stop:
        lens.dof.use_dof, lens.dof.focus_object, lens.dof.aperture_fstop = True, focus, stop
    keyed(camera, "location", [(t, p) for t, p, _ in keys], count)
    keyed(focus, "location", [(t, p) for t, _, p in keys], count)
    scene.frame_set(1)
    return len(instances)
