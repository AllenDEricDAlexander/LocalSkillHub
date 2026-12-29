"""Headless studio, static GLB and contact sheet. No GUI or extension registration."""

import json
import math
import struct
from pathlib import Path

import bpy
import numpy as np
from design import FABRICS
from mathutils import Vector
from PIL import Image, ImageDraw, ImageFont

VIEWS = {"front": (0, 3), "back": (180, 3), "side": (90, 3), "three-quarter": (36, 7)}


def linear(color):
    rgb = [int(color[i : i + 2], 16) / 255 for i in (1, 3, 5)]
    return tuple(v / 12.92 if v < 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in rgb)


def textiles(spec, tiles):
    result = {}
    rough, sheen, bump, _, _ = FABRICS[spec["fabric"]]
    for role, hex_value in {**spec["palette"], "form": "#AF9E8B"}.items():
        material = bpy.data.materials.new(role)
        material.diffuse_color = (*linear(hex_value), 1.0)
        if not material.node_tree:
            material.use_nodes = True
        nodes = material.node_tree.nodes
        connect = material.node_tree.links.new
        shader = nodes.get("Principled BSDF")
        shader.inputs["Base Color"].default_value = material.diffuse_color
        shader.inputs["Roughness"].default_value = 0.27 if role == "metal" else rough
        if role == "metal":
            shader.inputs["Metallic"].default_value = 0.92
        else:
            shader.inputs["Sheen Weight"].default_value = sheen
            shader.inputs["Specular IOR Level"].default_value = 0.32
            uv = nodes.new("ShaderNodeTexCoord")
            noise = nodes.new("ShaderNodeTexNoise")
            noise.inputs["Scale"].default_value = 680 if spec["fabric"] in ("knit", "wool") else 1050
            noise.inputs["Detail"].default_value = 2.0
            relief = nodes.new("ShaderNodeBump")
            relief.inputs["Strength"].default_value = 0.26
            relief.inputs["Distance"].default_value = bump
            connect(uv.outputs["Object"], noise.inputs["Vector"])
            connect(noise.outputs["Fac"], relief.inputs["Height"])
            connect(relief.outputs["Normal"], shader.inputs["Normal"])
            if role in tiles:
                info = tiles[role]
                tex = nodes.new("ShaderNodeTexImage")
                tex.image = bpy.data.images.load(str(info["path"]))
                tex.image.colorspace_settings.name = "sRGB"
                tex.image.pack()
                tex.image.filepath = "//" + info["path"].name
                tex.extension = "REPEAT"
                tex.location = (-820, -330)
                connect(uv.outputs["UV"], tex.inputs["Vector"])
                connect(tex.outputs["Color"], shader.inputs["Base Color"])
                if info["relief_mm"] > 0:
                    stitch = nodes.new("ShaderNodeBump")
                    stitch.inputs["Strength"].default_value = 0.43
                    stitch.inputs["Distance"].default_value = info["relief_mm"] / 1000
                    stitch.location = (-410, -300)
                    connect(tex.outputs["Color"], stitch.inputs["Height"])
                    connect(relief.outputs["Normal"], stitch.inputs["Normal"])
                    connect(stitch.outputs["Normal"], shader.inputs["Normal"])
            uv.location = (-880, 80)
            noise.location = (-690, 80)
            relief.location = (-435, 60)
        result[role] = material
    return result


def buffer(geometries):
    return np.concatenate([np.asarray(g["positions"]).reshape(-1, 3) for g in geometries])


def export_glb(objects, path, materials, tiles):
    # Freeze exactly the mesh used for the review, with loop UV seams preserved.
    # glTF coordinates are X right, Y up, Z towards the front camera.
    parts = {}
    graph = bpy.context.evaluated_depsgraph_get()
    for obj in objects:
        ev = obj.evaluated_get(graph)
        mesh = ev.to_mesh()
        try:
            mesh.calc_loop_triangles()
            if not mesh.loop_triangles:
                raise ValueError(f"空网格 {obj.name}")
            slots = [m.name for m in mesh.materials]
            uv = mesh.uv_layers.active
            normals = mesh.corner_normals
            verts, loops = mesh.vertices, mesh.loops
            indices = {}
            for tri in mesh.loop_triangles:
                role = slots[tri.material_index]
                p = parts.setdefault(
                    role,
                    {
                        "color": materials[role],
                        "metallic": 0.92 if role == "metal" else 0.0,
                        "positions": [],
                        "normals": [],
                        "indices": [],
                        "uv": [],
                    },
                )
                for index in tri.loops:
                    vertex = loops[index].vertex_index
                    n = tuple(normals[index].vector)
                    tex = tuple(uv.data[index].uv) if uv else (0.0, 0.0)
                    key = (role, vertex, n, tex)
                    if key not in indices:
                        v = verts[vertex].co
                        indices[key] = len(p["positions"]) // 3
                        p["positions"].extend(v)
                        p["normals"].extend(n)
                        p["uv"].extend(tex)
                    p["indices"].append(indices[key])
        finally:
            ev.to_mesh_clear()
    buf = bytearray()
    doc = {
        "asset": {"version": "2.0", "generator": "garment-design"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": "Garment"}],
        "meshes": [{"primitives": []}],
        "materials": [],
        "bufferViews": [],
        "accessors": [],
    }

    def accessor(items, kind):
        n = {"SCALAR": 1, "VEC2": 2, "VEC3": 3}[kind]
        ind = n == 1
        arr = np.asarray(items, dtype="<u4" if ind else "<f4").reshape(-1, n)
        if not np.isfinite(arr).all():
            raise ValueError("导出属性中有非有限值")
        if n == 3:
            arr = arr[:, [0, 2, 1]].copy()
            arr[:, 2] *= -1
        view = len(doc["bufferViews"])
        doc["bufferViews"].append(
            {
                "buffer": 0,
                "byteOffset": len(buf),
                "byteLength": arr.nbytes,
                "target": 34963 if ind else 34962,
            }
        )
        doc["accessors"].append(
            {
                "bufferView": view,
                "componentType": 5125 if ind else 5126,
                "count": len(arr),
                "type": kind,
                "min": arr.min(0).tolist(),
                "max": arr.max(0).tolist(),
            }
        )
        buf.extend(arr.tobytes())
        # Embedded PNGs have a bufferView but no accessor. These indices diverge.
        return len(doc["accessors"]) - 1

    for i, (role, part) in enumerate(parts.items()):
        mat = bpy.data.materials[role]
        rough = mat.node_tree.nodes["Principled BSDF"].inputs["Roughness"].default_value
        pbr = {
            "baseColorFactor": [*linear(part["color"]), 1.0],
            "metallicFactor": part["metallic"],
            "roughnessFactor": rough,
        }
        if role in tiles:
            tex = tiles[role]["texture"]
            part["texture"] = tex
            view = len(doc["bufferViews"])
            doc["bufferViews"].append({"buffer": 0, "byteOffset": len(buf), "byteLength": len(tex)})
            buf.extend(tex)
            buf.extend(b"\0" * ((-len(buf)) % 4))
            doc["samplers"] = [{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}]
            image_index = len(doc.setdefault("images", []))
            doc["images"].append({"mimeType": "image/png", "bufferView": view, "name": role})
            doc.setdefault("textures", []).append({"sampler": 0, "source": image_index})
            pbr.update(baseColorFactor=[1.0, 1.0, 1.0, 1.0], baseColorTexture={"index": image_index})
        doc["materials"].append({"name": role, "doubleSided": True, "pbrMetallicRoughness": pbr})
        uv = np.array(part["uv"]).reshape(-1, 2)
        uv[:, 1] = 1 - uv[:, 1]
        attrs = {
            "POSITION": accessor(part["positions"], "VEC3"),
            "NORMAL": accessor(part["normals"], "VEC3"),
            "TEXCOORD_0": accessor(uv, "VEC2"),
        }
        prim = {"attributes": attrs, "indices": accessor(part["indices"], "SCALAR"), "material": i}
        doc["meshes"][0]["primitives"].append(prim)
    doc["buffers"] = [{"byteLength": len(buf)}]
    metadata = json.dumps(doc, separators=(",", ":"), allow_nan=False).encode()
    metadata += b" " * ((-len(metadata)) % 4)
    with path.open("wb") as stream:
        stream.write(
            struct.pack("<4sIII4s", b"glTF", 2, 28 + len(metadata) + len(buf), len(metadata), b"JSON")
        )
        stream.write(metadata)
        stream.write(struct.pack("<I4s", len(buf), b"BIN\0"))
        stream.write(buf)
    return list(parts.values()), list(parts)


def setup(geometry, size, samples):
    scene = bpy.context.scene
    scene.unit_settings.system = "METRIC"
    scene.render.engine = "CYCLES"
    scene.cycles.samples = samples
    scene.cycles.use_denoising = True
    scene.cycles.max_bounces = 5
    scene.cycles.seed = 17
    scene.render.resolution_x = scene.render.resolution_y = size
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.use_persistent_data = True
    scene.render.use_file_extension = True
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Medium High Contrast"
    scene.world = bpy.data.worlds.new("柔光棚")
    scene.world.color = (0.39, 0.42, 0.46)
    points = buffer(geometry)
    lo, hi = points.min(0), points.max(0)
    center = Vector((lo + hi) / 2)
    span = max(max(hi - lo), 0.01)
    for name, xyz, brightness, temp, width in [
        ("主光", (-1.05, -1.35, 1.45), 81, (1.0, 0.94, 0.86), 1.25),
        ("补光", (1.15, -1.4, 0.16), 43, (0.84, 0.92, 1.0), 1.0),
        ("轮廓光", (0.68, 0.93, 1.0), 76, (0.92, 0.95, 1.0), 0.65),
        ("背光", (-1.1, 1.15, 0.16), 43, (1.0, 0.88, 0.79), 1.2),
    ]:
        data = bpy.data.lights.new(name, "AREA")
        data.energy = brightness * span**2
        data.size = width * span
        data.color = temp
        lamp = bpy.data.objects.new(name, data)
        scene.collection.objects.link(lamp)
        lamp.location = center + Vector(xyz) * span
        lamp.rotation_euler = (center - lamp.location).to_track_quat("-Z", "Y").to_euler()
    camera = bpy.data.cameras.new("正交相机")
    camera.type = "ORTHO"
    cam = bpy.data.objects.new("多视图", camera)
    scene.collection.objects.link(cam)
    scene.camera = cam

    def pose(azimuth, elevation, extra=0.0):
        a, e = map(math.radians, (azimuth, elevation))
        axis = Vector((math.sin(a) * math.cos(e), -math.cos(a) * math.cos(e), math.sin(e)))
        rotation = (-axis).to_track_quat("-Z", "Y")
        cam.rotation_euler = rotation.to_euler()
        frame = (points - np.array(center)) @ np.array(rotation.to_matrix())[:, :2]
        focus = (frame.max(0) + frame.min(0)) * 0.5
        cam.location = center + axis * (span * 3 + 1) + rotation @ Vector((focus[0], focus[1], 0))
        camera.ortho_scale = max(np.ptp(frame, axis=0).max(), extra, span * 0.76) * 1.13

    return (
        pose,
        span,
        {
            "width_cm": round(100 * (hi[0] - lo[0]), 2),
            "depth_cm": round(100 * (hi[1] - lo[1]), 2),
            "height_cm": round(100 * (hi[2] - lo[2]), 2),
        },
    )


def render(path, pose, view):
    pose(*VIEWS[view])
    scene = bpy.context.scene
    scene.render.filepath = str(path)
    bpy.ops.render.render(write_still=True)
    with Image.open(path) as im:
        alpha = im.getchannel("A")
        bounds = alpha.getbbox()
        if (
            not bounds
            or min(bounds[:2]) <= 1
            or bounds[2] >= im.width - 1
            or bounds[3] >= im.height - 1
        ):
            raise ValueError(f"{view} 裁切异常或图像为空")
        coverage = sum(alpha.histogram()[128:]) / (im.width * im.height)
        if coverage < 0.001:
            raise ValueError(f"{view} 视图主体面积过小")
        return {"size": list(im.size), "bounds": list(bounds), "coverage": round(coverage, 4)}


def orbit(out, pose, span, frames):
    sc = bpy.context.scene
    sc.render.resolution_x = sc.render.resolution_y = min(sc.render.resolution_x, 576)
    sc.cycles.samples = min(5, sc.cycles.samples)
    photos = []
    path = out / ".frame.png"
    for i in range(frames):
        pose(360 * i / frames, 5, span)
        sc.render.filepath = str(path)
        bpy.ops.render.render(write_still=True)
        with Image.open(path) as image:
            photos.append(image.convert("RGBA"))
    photos[0].save(
        out / "motion.webp", save_all=True, append_images=photos[1:], duration=92, loop=0, quality=88
    )
    path.unlink()


def contact(out, meta):
    """Product proof sheet from the four exported renders, no reference imagery."""
    from PIL import ImageOps

    pale = "#F4F2EC"
    ink = "#252721"
    mute = "#655E53"
    canvas = Image.new("RGB", (2000, 1080), pale)
    draw = ImageDraw.Draw(canvas)

    def font(size, bold=False):
        for path, index in [
            ("/System/Library/Fonts/STHeiti " + ("Medium" if bold else "Light") + ".ttc", 1),
            ("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", 2),
            ("C:/Windows/Fonts/msyh.ttc", 0),
        ]:
            if Path(path).is_file():
                return ImageFont.truetype(path, size, index=index)
        return None

    cn = font(42, True)

    def face(size, bold=False):
        if cn:
            return font(size, bold)
        return ImageFont.load_default(size=size)

    def label(x, y, title, size, color=ink, bold=False, anchor="lm", max_width=1300):
        f = face(size, bold)
        while len(title) > 1 and draw.textlength(title, font=f) > max_width:
            title = title[:-2] + "…"
        draw.text((x, y), title, font=f, fill=color, anchor=anchor)

    label(62, 75, meta["title"] if cn else "DESIGN STUDY", 48, bold=True)
    info = meta["code"] + "    /    " + meta["revision"]
    label(
        1935,
        75,
        info if cn else info.encode("ascii", "ignore").decode(),
        28,
        mute,
        anchor="rm",
        max_width=500,
    )
    draw.line((62, 141, 1938, 141), fill="#B9B6AA", width=2)
    positions = [(44, 726), (797, 380), (1197, 380), (1590, 370)]
    captions = ["斜前方", "正面", "侧面", "背面"] if cn else ["Three-quarter", "Front", "Side", "Back"]
    for (x, w), view, caption in zip(positions, ("three-quarter", "front", "side", "back"), captions):
        with Image.open(out / (view + ".png")) as source:
            content = source.crop(source.getchannel("A").getbbox())
            content = ImageOps.contain(
                content, (w - 18, 700 if w > 400 else 535), method=Image.Resampling.LANCZOS
            )
            canvas.paste(content, (x + (w - content.width) // 2, 540 - content.height // 2), content)
        label(x + w / 2, 940, caption, 24, mute, anchor="mm")
    draw.line((62, 984, 1938, 984), fill="#B9B6AA", width=1)
    for i, v in enumerate(meta["swatches"][:9]):
        x = 62 + i * 200
        draw.rounded_rectangle([x, 1020, x + 34, 1054], radius=17, fill=v["color"], outline="#ABA79B")
        label(x + 46, 1036, v["color"].upper(), 21, mute)
    canvas.save(out / "preview.png")
