"""Trusted Blender worker: metric object-space geometry. Reuse identical mesh data."""

from math import cos, sin, tau

import bmesh
import bpy


def lathe(profile, segments=64):
    points = [
        (r * cos(tau * i / segments), r * sin(tau * i / segments), z)
        for r, z in profile
        for i in range(segments)
    ]
    faces = []
    for row in range(len(profile) - 1):
        for i in range(segments):
            a = row * segments + i
            b = row * segments + (i + 1) % segments
            faces.append((a, b, b + segments, a + segments))
    return points, faces


def cable(name, points, radius):
    curve = bpy.data.curves.new(name, "CURVE")
    curve.dimensions = "3D"
    curve.resolution_u = 10
    curve.bevel_depth = radius
    curve.bevel_resolution = 3
    curve.use_fill_caps = True
    spline = curve.splines.new("BEZIER")
    spline.bezier_points.add(len(points) - 1)
    for bp, point in zip(spline.bezier_points, points):
        bp.co = point
        bp.handle_left_type = bp.handle_right_type = "AUTO"
    return curve


def geometry(name, op, args):
    if op == "tube":
        return cable(name, *args)
    mesh = bpy.data.meshes.new(name)
    if op in ("lathe", "mesh"):
        points, faces = lathe(args) if op == "lathe" else args
        mesh.from_pydata(points, [], faces)
        if mesh.validate():
            raise ValueError("Invalid topology")
        for f in mesh.polygons:
            f.use_smooth = op == "lathe"
        return mesh
    size, bevel = args
    if op == "ring":
        profile = [(0.40 + 0.1 * cos(tau * i / 16), 0.5 * sin(tau * i / 16)) for i in range(17)]
        points, faces = lathe(profile)
        mesh.from_pydata([tuple(a * b for a, b in zip(v, size)) for v in points], [], faces)
        for f in mesh.polygons:
            f.use_smooth = True
        return mesh
    bm = bmesh.new()
    try:
        if op == "box":
            bmesh.ops.create_cube(bm, size=1)
        elif op == "orb":
            bmesh.ops.create_uvsphere(bm, u_segments=48, v_segments=22, radius=0.5)
        elif op == "drum":
            bmesh.ops.create_cone(bm, cap_ends=True, segments=64, radius1=0.5, radius2=0.5, depth=1)
        else:
            raise ValueError("Unknown geometry")
        bmesh.ops.scale(bm, vec=size, verts=list(bm.verts))
        bm.normal_update()
        if bevel:
            edges = [e for e in bm.edges if e.calc_face_angle() > 0.45]
            bmesh.ops.bevel(
                bm, geom=edges, offset=bevel, segments=4, affect="EDGES", clamp_overlap=True
            )
            bm.normal_update()
        for face in bm.faces:
            face.smooth = (
                op == "orb"
                or (op == "drum" and abs(face.normal.z) < 0.999)
                or (bevel > 0 and max(map(abs, face.normal)) < 0.999)
            )
        bm.to_mesh(mesh)
    finally:
        bm.free()
    return mesh
