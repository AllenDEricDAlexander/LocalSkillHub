"""Build a self-contained garment review document from local assets."""

import array
import base64
import html
import json
import math
import pathlib
import re
import struct
import sys

_TEMPLATE = pathlib.Path(__file__).resolve().parent.parent / "assets" / "review.html"
_COLOR = re.compile(r"#[0-9a-fA-F]{6}\Z")
_SLOT = re.compile(r"\{\{([A-Z_]+)\}\}")
_VIEWS = (
    ("front", "正面", "front.png", "image/png"),
    ("back", "背面", "back.png", "image/png"),
    ("side", "侧面", "side.png", "image/png"),
    ("three-quarter", "四分之三视角", "three-quarter.png", "image/png"),
)


def _escape(value):
    return html.escape(str(value or ""), quote=True)


def _data_url(path, mime):
    return _bytes_url(path.read_bytes(), mime)


def _bytes_url(data, mime):
    encoded = base64.b64encode(data).decode("ascii")
    return f"data:{mime};base64,{encoded}"


def _png_bytes(value):
    if not isinstance(value, (bytes, bytearray, memoryview)):
        raise TypeError("Review textures must contain local PNG bytes")
    data = bytes(value)
    if len(data) < 24 or data[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR":
        raise ValueError("Review texture must be a PNG image")
    width, height = struct.unpack(">II", data[16:24])
    if not width or not height:
        raise ValueError("Review texture has invalid dimensions")
    return data


def _pack(values, typecode):
    packed = array.array(typecode, values)
    if packed.itemsize != 4:
        raise RuntimeError("Review geometry requires 32-bit float and integer arrays")
    if sys.byteorder != "little":
        packed.byteswap()
    return base64.b64encode(packed.tobytes()).decode("ascii")


def _json_script(data):
    return (
        json.dumps(data, ensure_ascii=True, separators=(",", ":"))
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
    )


def _mesh_json(geometry):
    meshes = []
    textures = []
    texture_indices = {}
    for mesh in geometry:
        positions = mesh["positions"]
        normals = mesh["normals"]
        indices = mesh["indices"]
        if len(positions) == 0 or len(indices) == 0:
            continue
        if len(positions) % 3 or len(normals) != len(positions) or len(indices) % 3:
            raise ValueError(
                "Review geometry must have matching XYZ positions and normals, and triangle indices"
            )
        if min(indices) < 0 or max(indices) >= len(positions) // 3:
            raise ValueError("Review geometry contains an out-of-range triangle index")
        color = str(mesh.get("color", ""))
        if not _COLOR.fullmatch(color):
            color = "#b4b1aa"
        metallic = float(mesh.get("metallic", 0))
        if not math.isfinite(metallic):
            metallic = 0.0
        packed = {
            "color": color,
            "metallic": max(0.0, min(1.0, metallic)),
            "positions": _pack(positions, "f"),
            "normals": _pack(normals, "f"),
            "indices": _pack(indices, "I"),
        }
        if mesh.get("texture") is not None:
            uv = mesh.get("uv")
            if uv is None or len(uv) != len(positions) // 3 * 2:
                raise ValueError("Textured review geometry requires one UV pair per vertex")
            if not all(math.isfinite(value) for value in uv):
                raise ValueError("Textured review geometry contains non-finite UV coordinates")
            data = _png_bytes(mesh["texture"])
            if data not in texture_indices:
                texture_indices[data] = len(textures)
                textures.append(_bytes_url(data, "image/png"))
            packed["texture"] = texture_indices[data]
            packed["uv"] = _pack(uv, "f")
        meshes.append(packed)
    # Prevent an accidental closing script tag, even if mesh fields evolve.
    return _json_script(meshes), _json_script(textures)


def _gallery(out):
    views = list(_VIEWS)
    if (out / "motion.webp").is_file():
        views.append(("motion", "动态展示", "motion.webp", "image/webp"))
    panels = []
    buttons = []
    for index, (key, label, filename, mime) in enumerate(views):
        initial = str(index == 0).lower()
        active = " is-current" if index == 0 else ""
        panels.append(
            f'<figure class="view-panel{active}" id="view-{key}" data-view="{key}">'
            f'<button type="button" class="image-trigger" data-image-title="{label}效果图" '
            f'aria-label="放大{label}服装效果图" disabled>'
            f'<img src="{_data_url(out / filename, mime)}" alt="{label}服装效果图">'
            '<span class="enlarge-label" aria-hidden="true">查看大图 <span>＋</span></span></button>'
            f"<figcaption>{label}</figcaption></figure>"
        )
        extra_class = " motion-thumbnail" if key == "motion" else ""
        buttons.append(
            f'<button type="button" class="view-option" data-view="{key}" '
            f'aria-pressed="{initial}" aria-controls="view-{key}">'
            f'<span class="thumbnail{extra_class}" aria-hidden="true"></span><span>{label}</span></button>'
        )
    return "\n".join(panels), "\n".join(buttons)


def _items(meta, key, heading, section_class=""):
    values = meta.get(key) or []
    if not values:
        return ""
    items = "".join(f"<li>{_escape(value)}</li>" for value in values)
    return f'<section class="{section_class}"><h3>{heading}</h3><ul>{items}</ul></section>'


def _swatches(meta):
    values = meta.get("swatches") or []
    if not values:
        return ""
    swatches = []
    for value in values:
        color = str(value.get("color", ""))
        if not _COLOR.fullmatch(color):
            continue
        swatches.append(
            f'<li class="swatch"><span class="swatch-color" style="background-color:{color}" aria-hidden="true"></span>'
            f"<span>{_escape(value.get('name'))}<small>{color.upper()}</small></span></li>"
        )
    if not swatches:
        return ""
    return (
        '<section class="summary-section"><h3>设计配色</h3><ul class="swatches">'
        + "".join(swatches)
        + "</ul></section>"
    )


def _textiles(meta):
    cards = []
    for value in meta.get("textiles") or []:
        if value.get("texture") is None:
            continue
        name = _escape(value.get("name") or "织物纹样")
        texture = _bytes_url(_png_bytes(value["texture"]), "image/png")
        repeat = value.get("repeat_cm")
        size = ""
        if isinstance(repeat, (float, int)) and math.isfinite(repeat) and repeat > 0:
            size = f"<small>循环尺寸 {repeat:g} cm</small>"
        cards.append(
            f'<li class="textile"><button type="button" class="image-trigger textile-tile" '
            f'data-image-title="{name} · 织物纹样" aria-label="放大{name}纹样" disabled>'
            f'<img src="{texture}" alt="{name}纹样"></button>'
            f'<span class="textile-info">{name}{size}</span></li>'
        )
    if not cards:
        return ""
    return (
        '<section class="summary-section"><h3>织物纹样</h3><ul class="textiles">'
        + "".join(cards)
        + "</ul></section>"
    )


def _metadata(meta):
    fields = (("code", "设计编号"), ("revision", "版本"), ("mode", "设计模式"))
    rows = []
    for key, label in fields:
        if meta.get(key):
            rows.append(f"<div><dt>{label}</dt><dd>{_escape(meta[key])}</dd></div>")
    return '<dl class="metadata">' + "".join(rows) + "</dl>" if rows else ""


def write_review(out: pathlib.Path, meta: dict, geometry: list[dict]):
    """Write ``out / 'review.html'`` with all review assets embedded."""
    out = pathlib.Path(out)
    panels, buttons = _gallery(out)
    mesh_data, texture_data = _mesh_json(geometry)
    notes = "".join(
        _items(meta, key, label, "note-group")
        for key, label in (
            ("checks", "设计核对项"),
            ("assumptions", "设计假设"),
            ("limits", "使用限制"),
            ("changes", "版本变更"),
        )
    )
    title = _escape(meta.get("title") or "服装设计")
    slots = {
        "TITLE": title,
        "BRIEF": f'<p class="brief">{_escape(meta["brief"])}</p>' if meta.get("brief") else "",
        "METADATA": _metadata(meta),
        "FEATURES": _items(meta, "features", "设计要点", "summary-section features"),
        "SWATCHES": _swatches(meta),
        "TEXTILES": _textiles(meta),
        "PANELS": panels,
        "BUTTONS": buttons,
        "PATTERN_IMAGE": _data_url(out / "pattern.svg", "image/svg+xml"),
        "NOTES": '<section class="notes-section" aria-labelledby="notes-title"><h2 id="notes-title">设计说明</h2>'
        '<div class="notes-grid">' + notes + "</div></section>"
        if notes
        else "",
        "MESH": mesh_data,
        "TEXTURES": texture_data,
    }
    document = _SLOT.sub(lambda match: slots[match.group(1)], _TEMPLATE.read_text(encoding="utf-8"))
    target = out / "review.html"
    target.write_text(document, encoding="utf-8")
    return target
