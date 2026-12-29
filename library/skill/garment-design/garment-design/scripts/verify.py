# /// script
# requires-python = ">=3.13,<3.14"
# dependencies = ["bpy==5.2.3", "numpy>=2,<3", "pillow>=11,<14"]
# ///
"""Reopen a generated delivery in a fresh process and cross-check the artifacts."""

import argparse
import base64
import json
import struct
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

# Set before importing sibling modules so a shared skill directory stays read-only.
# ruff: noqa: E402
sys.dont_write_bytecode = True

from design import read


def expect(test, what):
    if not test:
        raise ValueError(what)


def inspect_glb(path, textures):
    data = path.read_bytes()
    magic, version, length, n, kind = struct.unpack_from("<4sIII4s", data)
    expect((magic, version, length, kind) == (b"glTF", 2, len(data), b"JSON"), f"{path.name} 头部无效")
    doc = json.loads(data[20 : 20 + n])
    size, kind = struct.unpack_from("<I4s", data, 20 + n)
    binary = data[28 + n :]
    expect(
        kind == b"BIN\0" and size == len(binary) == doc["buffers"][0]["byteLength"], "二进制长度不匹配"
    )
    for view in doc["bufferViews"]:
        expect(
            view["byteOffset"] % 4 == 0 and view["byteOffset"] + view["byteLength"] <= size,
            "无效缓冲区",
        )
    used = set()
    for p in doc["meshes"][0]["primitives"]:
        indices = doc["accessors"][p["indices"]]
        expect(indices["type"] == "SCALAR" and indices["count"] % 3 == 0, "GLB 三角形索引格式错误")
        pos = doc["accessors"][p["attributes"]["POSITION"]]
        expect(pos["type"] == "VEC3" and indices["max"][0] < pos["count"], "GLB 顶点索引越界")
        for key, kind in (("NORMAL", "VEC3"), ("TEXCOORD_0", "VEC2")):
            entry = doc["accessors"][p["attributes"][key]]
            expect(entry["type"] == kind and entry["count"] == pos["count"], "GLB 顶点属性长度不匹配")
        mat = doc["materials"][p["material"]]
        role = mat["name"]
        ref = mat["pbrMetallicRoughness"].get("baseColorTexture")
        if ref:
            img = doc["images"][doc["textures"][ref["index"]]["source"]]
            view = doc["bufferViews"][img["bufferView"]]
            off = view["byteOffset"]
            expect(
                role in textures and binary[off : off + view["byteLength"]] == textures[role],
                f"GLB 嵌入图片与纹样不符 {role}",
            )
            expect("TEXCOORD_0" in p["attributes"], "印花缺少 UV")
            used.add(role)
    expect(used == set(textures), "印花未用于模型")


def verify(out):
    import bpy
    import numpy as np
    from PIL import Image

    spec = read(out / "design.json")
    plan = read(out / "construction.json")
    report = read(out / "qa.json")
    page = (out / "review.html").read_text("utf-8")
    expect(plan["revision"] == report["revision"] == spec["revision"], "版次不一致")
    expect(
        len(plan["panels"]) == report["panels"] and len(plan["seams"]) == report["seams"],
        "裁片或缝合数不一致",
    )
    expect(not plan["seam_allowance_included"], "纸样声明不一致")
    if any(p["type"] == "custom" for p in spec["pieces"]):
        expect((out / "recipe.py").is_file(), "缺少定制配方")
    expect(ET.parse(out / "pattern.svg").getroot().tag.endswith("svg"), "无效纸样图")
    expect(not report["geometry_checks"][-1]["crossings"], "末帧布面自交")
    if report.get("avatar"):
        av = report["avatar"]
        details = report["geometry_checks"]
        if any("body" in record for record in details):
            expect(all("body" in record for record in details), "人台检查帧不完整")
            final = details[-1]["body"]
            expect(
                all(av["final"][k] == final[k] for k in ("crossings", "inside_vertices"))
                and abs(av["final"]["min_clearance_mm"] - final["min_clearance_mm"]) < 0.001,
                "人台终帧与逐帧检查不一致",
            )
        expect(
            not av["final"]["crossings"]
            and not av["final"]["inside_vertices"]
            and not av["render_surface_crossings"],
            "存在人台穿模",
        )
    if report["simulation"]:
        with np.load(out / "drape.npz", allow_pickle=False) as cache:
            vertices = cache["positions_m"]
            expect(np.isfinite(vertices).all(), "仿真包含非有限值")
            expect(
                len(vertices) == len(report["geometry_checks"]) == spec["simulation"]["frames"],
                "帧数不符",
            )
            expect(len(cache["quads"]) == report["shell_quads"], "缓存拓扑不符")
            if len(cache["sewing_pairs"]):
                a, b = cache["sewing_pairs"].T
                gaps = np.linalg.norm(vertices[-1, a] - vertices[-1, b], axis=1) * 1000
                expect(
                    abs(gaps.max() - report["geometry_checks"][-1]["max_gap_mm"]) < 0.005,
                    "缓存与缝隙报告不符",
                )
    for key in ("front", "side", "back", "three-quarter"):
        file = out / (key + ".png")
        with Image.open(file) as im:
            im.load()
            expect(
                list(im.size) == report["views"][key]["size"] and im.mode == "RGBA",
                "图片尺寸或通道异常",
            )
            expect(
                list(im.getchannel("A").getbbox()) == report["views"][key]["bounds"], "图片主体边界异常"
            )
    with Image.open(out / "preview.png") as im:
        im.verify()
    textures = {
        role: (out / ("fabric-" + role + ".png")).read_bytes() for role in spec.get("prints", {})
    }
    samples = [
        (out / file).read_bytes()
        for file in ("front.png", "back.png", "side.png", "three-quarter.png", "pattern.svg")
    ]
    if report["orbit_frames"]:
        with Image.open(out / "motion.webp") as im:
            expect(im.n_frames == report["orbit_frames"], "环绕帧数不符")
        samples.append((out / "motion.webp").read_bytes())
    for data in [*samples, *textures.values()]:
        expect(base64.b64encode(data).decode("ascii") in page, "验收页缺少对应内嵌资源")
    expect('id="model-canvas"' in page and 'id="mesh-data"' in page, "缺少可旋转模型")
    for file in (
        ["garment.glb", "fitted.glb"]
        if report.get("avatar") and spec.get("fit", {}).get("show", True)
        else ["garment.glb"]
    ):
        inspect_glb(out / file, textures)
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=str(out / file))
        meshes = [o.data for o in bpy.context.scene.objects if o.type == "MESH"]
        tris = sum(len(m.polygons) for m in meshes)
        expected = report["glb_triangles"] + (report["avatar"]["faces"] if file == "fitted.glb" else 0)
        expect(tris == expected and all(m.uv_layers.active for m in meshes), "GLB 回读三角面或 UV 不符")
    bpy.ops.wm.open_mainfile(filepath=str(out / "garment.blend"), use_scripts=False, load_ui=False)
    sc = bpy.context.scene
    expect(sc.camera and any(o.type == "MESH" for o in sc.objects), "工程缺少相机或网格")
    expect(not bpy.utils.blend_paths(absolute=True, packed=False), "工程引用外部文件")
    for role, tex in textures.items():
        images = [n.image for n in bpy.data.materials[role].node_tree.nodes if n.type == "TEX_IMAGE"]
        expect(
            any(im.packed_file and im.packed_file.data == tex for im in images), "工程纹样不是同一张图"
        )
    print(
        json.dumps(
            {
                "verified": str(out),
                "revision": spec["revision"],
                "frames": len(report["geometry_checks"]),
                "textures": list(textures),
                "triangles": report["glb_triangles"],
                "max_pattern_difference_cm": max(
                    [s["length_difference_cm"] for s in plan["seams"]] or [0]
                ),
            },
            ensure_ascii=False,
        ),
        flush=True,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("folders", nargs="+", type=Path)
    options = parser.parse_args()
    for folder in options.folders:
        verify(folder.resolve())
