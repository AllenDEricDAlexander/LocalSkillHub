"""Compile a Draft into sewable, UV-preserving surfaces, with or without Cloth."""

import math
from dataclasses import dataclass

import bpy  # Registers bmesh and mathutils for standalone Python.

# isort: split
import bmesh
import numpy as np
from design import FABRICS
from mathutils import Vector
from mathutils.bvhtree import BVHTree


def quads(rows, cols, base=0):
    return [
        (i, i + cols, i + cols + 1, i + 1)
        for r in range(rows - 1)
        for i in range(base + r * cols, base + r * cols + cols - 1)
    ]


def dataset(draft, prints=None):
    starts, xyz, uv, pins, faces, mat, group, loop_uv = [], [], [], [], [], [], [], []
    span = math.ceil(math.sqrt(len(draft.panels)))
    for n, p in enumerate(draft.panels):
        offset = len(xyz)
        rows, cols = len(p.xyz), len(p.xyz[0])
        starts.append((offset, cols))
        xyz.extend(v for row in p.xyz for v in row)
        quad = quads(rows, cols, offset)
        faces.extend(quad)
        roles = np.full((rows - 1, cols - 1), p.material, dtype=object)
        for zone in draft.zones:
            if zone["panel"] != n:
                continue
            r0, r1 = zone["rows"]
            c0, c1 = zone["cols"]
            r = (np.arange(rows - 1) + 0.5) / (rows - 1)
            c = (np.arange(cols - 1) + 0.5) / (cols - 1)
            indices = np.ix_((r >= r0) & (r < r1), (c >= c0) & (c < c1))
            if roles[indices].size == 0:
                raise ValueError(f"{p.name} 配色区域小于当前网格，请加密采样或调整边界")
            roles[indices] = zone["material"]
        mat.extend(roles.ravel().tolist())
        group.extend([n] * len(quad))
        pins.extend(offset + j * cols + i for j, i in p.pins)
        xy = np.array(p.xy).reshape(-1, 2)
        if np.mean(xy[:cols, 1]) < np.mean(xy[-cols:, 1]):
            xy[:, 1] *= -1
        base = (
            (xy - xy.min(0)) / max(0.001, np.ptp(xy, axis=0).max()) * 0.94
            + 0.03
            + [n % span, n // span]
        ) / span
        from prints import coordinates

        def mapping(key, xy=xy, base=base):
            return coordinates(xy, prints[key]) if prints and key in prints else base

        uv.append(mapping(p.material))
        q = np.asarray(quad) - offset
        assigned = uv[-1][q]
        for role in set(roles.ravel()) - {p.material}:
            mask = roles.ravel() == role
            assigned[mask] = mapping(role)[q[mask]]
        loop_uv.append(assigned)

    def vid(no, v):
        return starts[no][0] + v[0] * starts[no][1] + v[1]

    pairs = sorted(
        {
            tuple(sorted((vid(s.a, x), vid(s.b, y))))
            for s in draft.seams
            for x, y in zip(s.edge_a, s.edge_b, strict=True)
        }
    )
    return Cut(
        np.array(xyz, dtype=float) / 100,
        faces,
        mat,
        np.array(group),
        pins,
        np.concatenate(uv),
        np.concatenate(loop_uv),
        pairs,
        np.concatenate([np.array(p.xy).reshape(-1, 2) for p in draft.panels]) / 100,
    )


@dataclass
class Cut:
    pts: np.ndarray
    faces: list
    mat: list
    group: np.ndarray
    pins: list
    uv: np.ndarray
    loop_uv: np.ndarray
    pairs: list
    flat: np.ndarray

    def gaps(self, xyz):
        if not self.pairs:
            return np.array([0.0])
        a, b = np.asarray(self.pairs).T
        return np.linalg.norm(xyz[a] - xyz[b], axis=1) * 1000

    def weld_map(self):
        """Merge only specified boundary pairs. Never fuse close, unrelated layers."""
        rep = list(range(len(self.pts)))

        def root(a):
            while a != rep[a]:
                rep[a] = rep[rep[a]]
                a = rep[a]
            return a

        for a, b in self.pairs:
            rep[root(a)] = root(b)
        _, idx = np.unique([root(i) for i in range(len(rep))], return_inverse=True)
        return idx

    def stitch(self, xyz, index):
        pts = np.column_stack(
            [np.bincount(index, weights=coords) / np.bincount(index) for coords in xyz.T]
        )
        faces = index[np.asarray(self.faces)]
        if not np.isfinite(pts).all() or any(len(set(q)) != 4 for q in faces.tolist()):
            raise ValueError("缝合造成退化面或非有限坐标")
        return pts, faces.tolist()


def surface_test(pts, faces, groups):
    """BVH intersections other than adjacent faces, on the pre-thickness shell only."""
    if not np.isfinite(pts).all():
        raise ValueError("网格含无效坐标")
    bvh = BVHTree.FromPolygons(pts.tolist(), faces)
    clashes = []
    for a, b in bvh.overlap(bvh):
        if a < b and set(faces[a]).isdisjoint(faces[b]):
            clashes.append((int(groups[a]), int(groups[b])))
    return clashes


def objmesh(name, xyz, faces, edges=()):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(xyz, edges, faces)
    mesh.update()
    ob = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(ob)
    return ob


def coherent(mesh):
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    bm.to_mesh(mesh)
    bm.free()
    mesh.update()


def sheet(name, xyz, faces, materials, ids, uv=None, thickness=0.00082, smooth=1):
    ob = objmesh(name, xyz, faces)
    mesh = ob.data
    keys = list(dict.fromkeys(ids))
    for role in keys:
        mesh.materials.append(materials[role])
    mesh.polygons.foreach_set(
        "material_index", np.asarray([keys.index(role) for role in ids], np.int32)
    )
    mesh.polygons.foreach_set("use_smooth", np.ones(len(faces), dtype=bool))
    if uv is not None:
        mesh.uv_layers.new(name="Panel UV").data.foreach_set(
            "uv", np.array(uv, dtype=np.float32).ravel()
        )
    coherent(mesh)
    if smooth:
        sub = ob.modifiers.new("成型平滑", "SUBSURF")
        sub.levels = sub.render_levels = smooth
    if thickness:
        thick = ob.modifiers.new("面料厚度", "SOLIDIFY")
        thick.thickness = thickness
        thick.offset = 0
    return ob


def settle(draft, cut, spec, avatar=None):
    """Solve a short, pinned drape. Return all raw positions before seam welding."""
    sim = spec["simulation"]
    if not cut.pins:
        raise ValueError("此入口仅做固定点试缝。自由穿着请用 shell_job.py，并由真实结构和人体接触承重")
    scene = bpy.context.scene
    scene.frame_end = sim["frames"]
    scene.render.fps = 30
    objects = []
    for name, table in [] if avatar else draft.supports:
        h, w = len(table), len(table[0])
        faces = []
        for j in range(h - 1):
            for i in range(w):
                a, b = j * w + i, j * w + (i + 1) % w
                faces.append((a, a + w, b + w, b))
        proxy = objmesh(name, (np.array(table).reshape(-1, 3) / 100).tolist(), faces)
        proxy.modifiers.new("支撑碰撞", "COLLISION")
        proxy.collision.thickness_outer = 0.0025
        proxy.collision.cloth_friction = 2
        objects.append(proxy)
    sewing = sim["method"] == "sew"
    if sewing:
        points, faces, edges, pins = cut.pts.copy(), cut.faces, cut.pairs, cut.pins
    else:
        if cut.gaps(cut.pts).max() > 0.05:
            raise ValueError("预缝合模式要求边界已对齐。请匹配边界或改用 sew 试缝")
        index = cut.weld_map()
        points, faces = cut.stitch(cut.pts, index)
        edges, pins = [], np.unique(index[cut.pins]).tolist()
    original = points
    if avatar:
        points, avatar.info["preplacement"] = avatar.clear(points)
    shell = objmesh("试缝网格", points.tolist(), faces, edges)
    coherent(shell.data)
    shell.select_set(True)
    bpy.context.view_layer.objects.active = shell
    pin = shell.vertex_groups.new(name="Pins")
    pin.add(pins, 1.0, "REPLACE")
    if sewing or avatar:
        shell.shape_key_add(name="Basis")
        rest = shell.shape_key_add(name="裁片静止形态", from_mix=False)
        rest_xyz = np.column_stack((cut.flat, np.zeros(len(cut.pts)))) if sewing else original
        rest.data.foreach_set("co", rest_xyz.astype(np.float32).ravel())
        rest.value = 0
    cloth = shell.modifiers.new("Cloth", "CLOTH")
    cloth.point_cache.frame_start = 1
    cloth.point_cache.frame_end = sim["frames"]
    cs = cloth.settings
    if sewing or avatar:
        cs.rest_shape_key = rest
    cs.quality = sim["quality"]
    cs.vertex_group_mass = pin.name
    cs.use_sewing_springs = bool(edges)
    cs.sewing_force_max = sim["force"]
    cs.mass, cs.bending_stiffness = FABRICS[spec["fabric"]][3:]
    cs.tension_stiffness = 35.0
    cs.compression_stiffness = 32.0
    cs.shear_stiffness = 12.0
    cs.air_damping = 3.0
    cc = cloth.collision_settings
    cc.use_collision = bool(objects) or avatar is not None
    cc.use_self_collision = True
    cc.distance_min = 0.0025
    cc.self_distance_min = sim["gap"] / 100
    cc.collision_quality = 4
    cc.self_friction = 3.0
    frames = []
    for f in range(1, scene.frame_end + 1):
        scene.frame_set(f)
        m = shell.evaluated_get(bpy.context.evaluated_depsgraph_get()).data
        pos = np.empty_like(points, dtype=np.float32)
        m.vertices.foreach_get("co", pos.ravel())
        if not sewing:
            pos = pos[index]
        frames.append(pos.astype(float))
        if not np.isfinite(pos).all() or np.linalg.norm(pos - cut.pts, axis=1).max() > 2.5:
            raise ValueError(f"布料试缝在第 {f} 帧失稳，请检查摆片、比例和缝合力")
    placed = points if sewing else points[index]
    if np.max(np.abs(frames[0] - placed)) > 1e-5:
        raise RuntimeError("Cloth 未从指定摆片状态开始")
    for ob in objects + [shell]:
        bpy.data.objects.remove(ob, do_unlink=True)
    scene.frame_set(1)
    return frames


class Bind:
    """Transfer surface trim with its triangle and preserve offset along its normal."""

    def __init__(self, cut, target, anchors=None):
        tris = np.array(cut.faces)[:, [[0, 1, 2], [0, 2, 3]]].reshape(-1, 3)
        self.tris = tris
        self.start = cut.pts
        self.end = target
        self.uv = cut.uv
        self.anchors = anchors or {}
        self.tree = BVHTree.FromPolygons(cut.pts.tolist(), tris.tolist(), all_triangles=True)

    def texcoord(self, p):
        """Continue a printed fabric across a patch pocket on the same panel."""
        from mathutils.geometry import barycentric_transform

        hit, _, idx, _ = self.tree.find_nearest(Vector(p) * 0.01)
        ids = self.tris[idx]
        tri = [Vector((*self.uv[i], 0)) for i in ids]
        return tuple(barycentric_transform(hit, *map(Vector, self.start[ids]), *tri))[:2]

    def __call__(self, p):
        base = self.anchors.get(tuple(p))
        source = Vector(base if base is not None else p) * 0.01
        hit, normal, idx, _ = self.tree.find_nearest(source)
        a, b, c = self.tris[idx]
        before = self.start[[a, b, c]]
        after = self.end[[a, b, c]]
        from mathutils.geometry import barycentric_transform

        loc = barycentric_transform(hit, *map(Vector, before), *map(Vector, after))
        if base is not None:
            return tuple(Vector(p) * 0.01 + loc - hit)
        norm = (
            (Vector(after[1]) - Vector(after[0]))
            .cross(Vector(after[2]) - Vector(after[0]))
            .normalized()
        )
        # Preserve tangential overhangs such as a standing collar above a cut edge.
        return tuple(loc + normal.rotation_difference(norm) @ (source - hit))


def decorations(draft, materials, map_point, prints=None):
    objects = []
    for tag, name, src, key, args in draft.details:
        if tag == "curve":
            radius, closed = args
            curve = bpy.data.curves.new(name, "CURVE")
            curve.dimensions = "3D"
            rounded = (closed and len(src) >= 12) or len(src) >= 33
            curve.resolution_u = (3 if closed else 5) if rounded else 1
            curve.bevel_depth = radius * 0.01
            curve.bevel_resolution = 2 if radius > 0.15 else 1
            curve.use_fill_caps = True
            line = curve.splines.new("NURBS" if rounded else "POLY")
            line.points.add(len(src) - 1)
            if rounded:
                line.order_u = 3 if closed else 4
                line.use_endpoint_u = not closed
            for v, co in zip(line.points, src):
                v.co = (*map_point(co), 1.0)
            line.use_cyclic_u = closed
            ob = bpy.data.objects.new(name, curve)
            bpy.context.scene.collection.objects.link(ob)
            curve.materials.append(materials[key])
        elif tag == "patch":
            h, w = len(src), len(src[0])
            faces = quads(h, w)
            if prints and key in prints:
                from prints import coordinates

                # Use physical lengths, not a UV square stretched over a narrow cuff.
                ref = np.asarray(src)
                dx = np.linalg.norm(np.diff(ref, axis=1), axis=-1).mean(axis=0)
                dy = np.linalg.norm(np.diff(ref, axis=0), axis=-1).mean(axis=1)
                xy = coordinates(
                    [(u, -v) for v in np.r_[0, dy.cumsum()] for u in np.r_[0, dx.cumsum()]], prints[key]
                )
                if key == "main" and isinstance(map_point, Bind) and ("贴袋" in name or "门襟" in name):
                    xy = np.array([map_point.texcoord(p) for row in src for p in row])
            else:
                xy = np.array([(c / (w - 1), r / (h - 1)) for r in range(h) for c in range(w)])
            ob = sheet(
                name,
                [map_point(pt) for row in src for pt in row],
                faces,
                materials,
                [key] * len(faces),
                xy[np.array(faces)],
                0.00072,
                smooth=0,
            )
        elif tag == "button":
            normal, r, t = args
            center = Vector(map_point(src[0]))
            z = Vector(normal).normalized()
            if isinstance(map_point, Bind):
                delta = Vector(map_point(Vector(src[0]) + z * 0.04)) - center
                if delta.length > 0.00008:
                    z = delta.normalized()
            quat = z.to_track_quat("Z", "Y")
            # Revolved, chamfered edge and shallow inset give the cap a readable highlight.
            profile = [
                (0.76, -0.5),
                (0.96, -0.41),
                (1, 0.05),
                (0.97, 0.39),
                (0.85, 0.5),
                (0.72, 0.5),
                (0.62, 0.24),
                (0.32, 0.24),
            ]
            steps = 24
            coords = []
            for scale, height in profile:
                for j in range(steps):
                    a = math.tau * j / steps
                    point = (
                        Vector((r * scale * math.cos(a), r * scale * math.sin(a), t * height)) * 0.01
                    )
                    coords.append(tuple(center + quat @ point))
            faces = []
            for i in range(len(profile) - 1):
                for j in range(steps):
                    a, b = i * steps + j, i * steps + (j + 1) % steps
                    faces.append((a, b, b + steps, a + steps))
            faces += [tuple(reversed(range(steps))), tuple(range(len(coords) - steps, len(coords)))]
            ob = objmesh(name, coords, faces)
            ob.data.materials.append(materials[key])
            for poly in ob.data.polygons:
                poly.use_smooth = len(poly.vertices) == 4
        objects.append(ob)
    return objects
