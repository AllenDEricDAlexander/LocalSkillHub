# /// script
# requires-python = ">=3.13,<3.14"
# dependencies = ["bpy==5.2.3", "numpy>=2,<3"]
# ///
"""Load evaluated model surfaces into an isolated Blender scene. Static fitting only."""

import argparse
import json
import math
from pathlib import Path

import bpy  # Registers bmesh and mathutils for standalone Python.

# isort: split
import bmesh
import numpy as np
from mathutils import Euler, Vector
from mathutils.bvhtree import BVHTree


def pmx_surface(path, selection, metres):
    """Extract a collision copy from original material slots, without posing."""
    from pmx_reader import load_pmx

    if metres is None:
        raise ValueError("读取 PMX 前根据来源确定米制换算，用 fit.pmx_unit_m 或 --pmx-unit-m 指定")
    model = load_pmx(path, unit_scale=metres)
    stats, groups = [], []
    for k, material in enumerate(model["materials"]):
        key = f"pmx:{k}"
        if (selection and key not in selection) or not material["face_count"]:
            continue
        start = material["face_start"]
        faces = model["faces"][start:start+material["face_count"]]
        points = model["positions"][np.unique(faces)]
        groups.append(faces)
        stats.append(dict(name=key, material=material["name"], english=material["name_en"],
                          triangles=len(faces), min_m=points.min(0).tolist(),
                          max_m=points.max(0).tolist(), source_sha256=model["sha256"]))
    if not groups or set(selection) - {row["name"] for row in stats}:
        raise ValueError("找不到指定 PMX 材质，先检查材质编号 " + str(selection))
    ids, remap = np.unique(np.concatenate(groups),return_inverse=True)
    return model["positions"][ids], remap.reshape(-1,3).tolist(), stats


def source(path, selection=(), *, pmx_unit_m=None):
    if not bpy.app.background:
        raise ValueError("模型读取仅限后台进程")
    file = Path(path).resolve(strict=True)
    suffix = file.suffix.lower()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if suffix == ".pmx":
        return pmx_surface(file, selection, pmx_unit_m)
    if pmx_unit_m is not None:
        raise ValueError("pmx_unit_m 只适用于 PMX 文件")
    if suffix in (".glb", ".gltf", ".vrm"):
        bpy.ops.import_scene.gltf(
            filepath=str(file), import_select_created_objects=False, disable_bone_shape=True
        )
    elif suffix == ".obj":
        bpy.ops.wm.obj_import(filepath=str(file))
    elif suffix == ".fbx":
        bpy.ops.import_scene.fbx(filepath=str(file), use_anim=False, use_image_search=False)
    elif suffix == ".blend":
        bpy.ops.wm.open_mainfile(filepath=str(file), use_scripts=False, load_ui=False)
    else:
        raise ValueError("人台支持 PMX、VRM、GLB、glTF、OBJ、FBX 或静态 .blend 网格")
    scene = bpy.context.scene
    graph = bpy.context.evaluated_depsgraph_get()
    # Blender may generate viewport controls as mesh objects. Explicit
    # geometric selections still win for files with dual-use objects.
    controls = {
        bone.custom_shape for arm in scene.objects if arm.type == "ARMATURE"
        for bone in arm.pose.bones if bone.custom_shape is not None
    }
    verts, faces, stats = [], [], []
    for ob in scene.objects:
        if (
            ob.type != "MESH"
            or (selection and ob.name not in selection)
            or (not selection and (ob.hide_render or ob in controls))
        ):
            continue
        ev = ob.evaluated_get(graph)
        mesh = ev.to_mesh()
        try:
            if not mesh.polygons:
                continue
            mesh.calc_loop_triangles()
            v = np.empty((len(mesh.vertices), 3), np.float32)
            t = np.empty((len(mesh.loop_triangles), 3), np.int32)
            mesh.vertices.foreach_get("co", v.ravel())
            mesh.loop_triangles.foreach_get("vertices", t.ravel())
            m = np.array(ev.matrix_world)
            v = v @ m[:3, :3].T + m[:3, 3]
            faces.extend((t + len(verts)).tolist())
            verts.extend(v.tolist())
            stats.append(
                {
                    "name": ob.name,
                    "triangles": len(t),
                    "min_m": v.min(0).tolist(),
                    "max_m": v.max(0).tolist(),
                }
            )
        finally:
            ev.to_mesh_clear()
    if not verts or set(selection) - {s["name"] for s in stats}:
        raise ValueError(f"找不到指定的人台表面。检查名称或可见性 {selection}")
    bpy.ops.wm.read_factory_settings(use_empty=True)
    return np.asarray(verts), faces, stats


def load(path, fit):
    from construction import objmesh

    if "pmx_unit_m" in fit and "height_cm" in fit:
        raise ValueError("PMX 已指定米制单位，不能再按身高重缩放")
    vertices, faces, names = source(path, fit.get("objects", []), pmx_unit_m=fit.get("pmx_unit_m"))
    rot = Euler(tuple(math.radians(n) for n in fit.get("rotate_deg", [0, 0, 0])), "XYZ")
    vertices = vertices @ np.array(rot.to_matrix()).T
    vmin, vmax = vertices.min(0), vertices.max(0)
    height = (vmax - vmin)[2]
    if height < 1e-7 or not np.isfinite(vertices).all():
        raise ValueError("人台尺寸无效")
    scale = fit.get("height_cm", height * 100) / height / 100
    vertices *= scale
    if "origin_cm" in fit:
        center = np.array(fit["origin_cm"]) / 100
    else:
        center = (vmin + vmax) * 0.5 * scale
        center[2] = (vmin[2] + height * fit.get("waist_fraction", 0.60)) * scale
    vertices -= center
    if not 0.1 < np.ptp(vertices, axis=0)[2] < 4:
        raise ValueError("请根据模型检查结果设置 fit.height_cm（整个输入网格的实际高度）")
    ob = objmesh("试衣人台", vertices.tolist(), faces)
    # Consolidate UV splits on the collision copy. Leave the original asset untouched.
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=0.000005)
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    borders = sum(not e.is_manifold for e in bm.edges)
    bm.to_mesh(ob.data)
    bm.free()
    ob.data.update()
    ob.data.polygons.foreach_set("use_smooth", np.ones(len(ob.data.polygons), dtype=bool))
    ob.modifiers.new("人台碰撞", "COLLISION")
    ob.collision.thickness_outer = 0.0025
    ob.collision.cloth_friction = 3.0
    info = {
        "source": Path(path).name,
        "objects": [a["name"] for a in names],
        "scale": scale,
        "origin_cm": (center * 100).tolist(),
        "height_cm": round(height * scale * 100, 4),
        "vertices": len(ob.data.vertices),
        "faces": len(ob.data.polygons),
        "open_or_nonmanifold_edges": borders,
    }
    if "pmx_unit_m" in fit:
        info["pmx_unit_m"] = fit["pmx_unit_m"]
        info["source_sha256"] = names[0]["source_sha256"]
    return Form(ob, info)


class Form:
    def __init__(self, obj, info):
        self.obj, self.info = obj, info
        self.tree = BVHTree.FromPolygons(
            [v.co for v in obj.data.vertices], [list(p.vertices) for p in obj.data.polygons]
        )

    def inspect(self, xyz, faces):
        """Surface intersection plus a vertex signed-distance estimate for oriented skins."""
        shell = BVHTree.FromPolygons(xyz.tolist(), faces)
        hits = self.tree.overlap(shell)
        signed = []
        for p in xyz:
            hit, n, _, _ = self.tree.find_nearest(p)
            signed.append((Vector(p) - hit).dot(n) * 1000)
        return {
            "crossings": len(hits),
            "min_clearance_mm": round(min(signed), 4),
            "within_8mm": int(np.count_nonzero(np.array(signed) < 8)),
            "inside_vertices": int(np.count_nonzero(np.array(signed) < -0.05)),
        }

    def clear(self, positions, margin=0.005, limit=0.045):
        # Project only points within the contact envelope, then let Cloth settle.
        out = positions.copy()
        for _ in range(4):
            moved = 0
            for i, v in enumerate(out):
                hit, n, _, _ = self.tree.find_nearest(v)
                gap = (Vector(v) - hit).dot(n)
                if gap < margin - 1.0e-6:
                    out[i] += np.array(n) * (margin - gap)
                    moved += 1
            if not moved:
                break
        shift = np.linalg.norm(out - positions, axis=1)
        if shift.max() > limit:
            raise ValueError(
                f"人台与摆片偏差 {shift.max() * 100:.1f} cm，先核对朝向、腰点和版型，再重新放样"
            )
        return out, {
            "corrected_points": int(np.count_nonzero(shift > 1e-6)),
            "maximum_mm": round(shift.max() * 1000, 4),
        }


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("path", type=Path)
    cli.add_argument("--objects", nargs="*")
    cli.add_argument("--pmx-unit-m", type=float, help="Metres per original PMX unit")
    args = cli.parse_args()
    v, t, stats = source(args.path, args.objects or [], pmx_unit_m=args.pmx_unit_m)
    print(
        json.dumps(
            {"bounds_m": [v.min(0).tolist(), v.max(0).tolist()], "objects": stats},
            ensure_ascii=False,
            indent=2,
        )
    )
