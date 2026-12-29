"""Write a local, progressively loaded garment motion review (no web server)."""

import base64
import gzip
import io
import json
import math
import pathlib
import re

import numpy as np

_TEMPLATE = pathlib.Path(__file__).resolve().parents[1] / "assets" / "motion.html"
_COLOR = re.compile(r"#[0-9a-fA-F]{6}\Z")
_CHUNK_FRAMES = 8


def _json(value):
    return json.dumps(value, ensure_ascii=True, separators=(",", ":"))


def _encoded(data):
    return base64.b64encode(data).decode("ascii")


def _compressed(data):
    return _encoded(gzip.compress(data, compresslevel=4, mtime=0))


def _number(value, default):
    number = float(value if value is not None else default)
    if not math.isfinite(number):
        raise ValueError("Material values must be finite")
    return min(1.0, max(0.0, number))


def _materials(textures):
    result = []
    images = []
    image_indices = {}
    for key, value in textures.items():
        color = str(value.get("color", "#ffffff"))
        if not _COLOR.fullmatch(color):
            raise ValueError(f"Invalid material color: {key}")
        material = {
            "key": str(key),
            "color": color,
            "alpha": _number(value.get("alpha"), 1.0),
            "shine": _number(value.get("shine"), 0.15),
        }
        if value.get("image"):
            data = pathlib.Path(value["image"]).read_bytes()
            if not data.startswith(b"\x89PNG\r\n\x1a\n"):
                raise ValueError(f"Material image must be a local PNG: {key}")
            if data not in image_indices:
                image_indices[data] = len(images)
                images.append("data:image/png;base64," + _encoded(data))
            material["image"] = image_indices[data]
        result.append(material)
    return result, images


def _prepare_actor(actor, material_keys):
    meshes = []
    for original in actor["meshes"]:
        if not original.get("visible", True):
            continue
        xyz = np.asarray(original["xyz"])
        faces = np.asarray(original["faces"])
        name = str(original["name"])
        material = str(original["material"])
        if xyz.ndim != 3 or xyz.shape[2] != 3 or xyz.shape[0] < 1:
            raise ValueError(f"{name}: xyz must have shape (frames, vertices, 3)")
        if faces.ndim != 2 or faces.shape[1] != 3 or faces.dtype.kind not in "iu":
            raise ValueError(f"{name}: faces must be integer triangles")
        if xyz.shape[1] == 0 or faces.shape[0] == 0:
            continue
        if faces.min() < 0 or faces.max() >= xyz.shape[1]:
            raise ValueError(f"{name}: triangle index outside vertex buffer")
        if material not in material_keys:
            raise ValueError(f"{name}: unknown material {material}")
        uv = original.get("uv")
        if uv is not None:
            uv = np.asarray(uv)
            if uv.shape != (xyz.shape[1], 2) or not np.isfinite(uv).all():
                raise ValueError(f"{name}: uv must contain two finite values per vertex")
        if material_keys[material]["image"] and uv is None:
            raise ValueError(f"{name}: textured mesh requires per-vertex UV coordinates")
        meshes.append(
            {
                "name": name,
                "material": material,
                "xyz": xyz,
                "faces": faces,
                "uv": uv,
                "decorative": bool(original.get("decorative", False)),
                "layer": str(original.get("layer", "dress")),
            }
        )
    if not meshes:
        raise ValueError(f"Actor has no meshes: {actor['label']}")
    frame_count = max(mesh["xyz"].shape[0] for mesh in meshes)
    minimum = np.full(3, np.inf)
    maximum = np.full(3, -np.inf)
    for mesh in meshes:
        xyz = mesh["xyz"]
        if xyz.shape[0] not in (1, frame_count):
            raise ValueError(f"{mesh['name']}: animated meshes must share the actor frame count")
        minimum = np.minimum(minimum, xyz.min(axis=(0, 1)))
        maximum = np.maximum(maximum, xyz.max(axis=(0, 1)))
    if not (np.isfinite(minimum).all() and np.isfinite(maximum).all()):
        raise ValueError(f"Actor contains non-finite geometry: {actor['label']}")
    step = (maximum - minimum) / 65535
    # Quantization error is bounded by half a step per axis. Typical bodies have
    # sub-0.02 mm spatial error; reject unreasonable units or world translations.
    if np.linalg.norm(step / 2) > 0.00015:
        raise ValueError(f"Actor bounds exceed the 0.15 mm quantization tolerance: {actor['label']}")
    return meshes, frame_count, minimum, maximum, step


def _quantized(xyz, minimum, step):
    divisor = np.where(step > 0, step, 1.0)
    return np.rint((xyz - minimum) / divisor).clip(0, 65535).astype("<u2").reshape(-1)


def _chunk(meshes, start, count, stride, minimum, step):
    # Encode eight frames independently. The first frame is absolute; subsequent
    # frames are uint16 modular differences. Predict the next vertex from its
    # predecessor along each coordinate, then zigzag and split the byte planes.
    # This compresses smooth mesh motion without additional quantization loss.
    output = io.BytesIO()
    with gzip.GzipFile(fileobj=output, mode="wb", compresslevel=4, mtime=0) as compressed:
        previous = None
        for frame in range(start, start + count):
            current = np.empty(stride, dtype="<u2")
            for mesh in meshes:
                offset = mesh.get("offset")
                if offset is not None:
                    values = _quantized(mesh["xyz"][frame], minimum, step)
                    current[offset : offset + len(values)] = values
            differences = current if previous is None else current - previous
            spatial = differences.copy()
            spatial[3:] = differences[3:] - differences[:-3]
            signed = spatial.view("<i2").astype(np.int32)
            zigzag = ((signed << 1) ^ (signed >> 15)).astype("<u2")
            planes = zigzag.view(np.uint8).reshape(-1, 2)
            compressed.write(planes[:, 0].tobytes())
            compressed.write(planes[:, 1].tobytes())
            previous = current
    return _encoded(output.getvalue())


def _write_actor(path, index, meshes, frame_count, minimum, maximum, step):
    stride = 0
    chunk_count = 0
    with path.open("w", encoding="utf-8") as stream:
        header = {
            "min": minimum.tolist(),
            "max": maximum.tolist(),
            "step": step.tolist(),
            "frameCount": frame_count,
            "chunkFrames": _CHUNK_FRAMES,
            "codec": "spatial-zigzag",
        }
        stream.write(f'window.registerGarmentActor({index},{_json(header)[:-1]},"meshes":[')
        for mesh_index, mesh in enumerate(meshes):
            xyz = mesh["xyz"]
            faces = mesh["faces"]
            index_type = 16 if xyz.shape[1] <= 65536 else 32
            payload = {
                "name": mesh["name"],
                "material": mesh["material"],
                "layer": mesh["layer"],
                "decorative": mesh["decorative"],
                "vertexCount": xyz.shape[1],
                "indices": _compressed(
                    np.asarray(faces, dtype="<u2" if index_type == 16 else "<u4").tobytes()
                ),
                "indexType": index_type,
                "indexCount": int(faces.size),
            }
            if mesh["uv"] is not None:
                payload["uv"] = _compressed(np.asarray(mesh["uv"], dtype="<f4").tobytes())
            if xyz.shape[0] == 1:
                payload["static"] = _compressed(_quantized(xyz[0], minimum, step).tobytes())
            else:
                mesh["offset"] = stride
                payload["offset"] = stride
                stride += xyz.shape[1] * 3
            if mesh_index:
                stream.write(",")
            stream.write(_json(payload))
        stream.write(f'],"stride":{stride},"chunks":[')
        if stride:
            for start in range(0, frame_count, _CHUNK_FRAMES):
                count = min(_CHUNK_FRAMES, frame_count - start)
                if chunk_count:
                    stream.write(",")
                stream.write(_json(_chunk(meshes, start, count, stride, minimum, step)))
                chunk_count += 1
        stream.write("]});\n")
    return chunk_count


def write_viewer(out, actors, textures, fps, sections):
    """Publish index.html, viewer_config.js and one lazy-loaded JS per actor.

    Positions are quantized independently for each actor, with a shared spatial
    scale during comparison. Only eight-frame chunks are inflated at runtime.
    All material PNGs are embedded in the shared config, with Blender-style UVs.
    """
    out = pathlib.Path(out)
    actors = list(actors)
    fps = float(fps)
    if not actors or not math.isfinite(fps) or fps <= 0:
        raise ValueError("Viewer requires one or more actors and a positive FPS")
    materials, images = _materials(textures)
    material_keys = {material["key"]: {"image": "image" in material} for material in materials}
    out.mkdir(parents=True, exist_ok=True)
    descriptors = []
    global_min = np.full(3, np.inf)
    global_max = np.full(3, -np.inf)
    for index, actor in enumerate(actors):
        meshes, count, minimum, maximum, step = _prepare_actor(actor, material_keys)
        filename = f"actor_{index + 1:02d}.js"
        _write_actor(out / filename, index, meshes, count, minimum, maximum, step)
        descriptors.append(
            {
                "label": str(actor["label"]),
                "name": str(actor.get("name") or actor["label"]),
                "measurements": str(actor.get("measurements") or ""),
                "file": filename,
                "frameCount": count,
                "decorative": any(mesh["decorative"] for mesh in meshes),
            }
        )
        global_min = np.minimum(global_min, minimum)
        global_max = np.maximum(global_max, maximum)
        del meshes
    frame_count = max(actor["frameCount"] for actor in descriptors)
    chapter_list = []
    for chapter in sections or []:
        frame = int(chapter["frame"])
        if not 0 <= frame < frame_count:
            raise ValueError(f"Chapter frame outside timeline: {frame}")
        chapter_list.append({"frame": frame, "label": str(chapter["label"])})
    chapter_list.sort(key=lambda chapter: chapter["frame"])
    config = {
        "fps": fps,
        "frameCount": frame_count,
        "actors": descriptors,
        "materials": materials,
        "images": images,
        "min": global_min.tolist(),
        "max": global_max.tolist(),
        "sections": chapter_list,
    }
    (out / "viewer_config.js").write_text(
        "window.GARMENT_CONFIG=" + _json(config) + ";\n", encoding="utf-8"
    )
    (out / "index.html").write_text(_TEMPLATE.read_text(encoding="utf-8"), encoding="utf-8")
    return out / "index.html"
