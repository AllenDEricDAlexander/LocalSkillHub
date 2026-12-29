"""Assign repeatable print artwork in centimetres on the original pattern surface."""

import math
import re
from pathlib import Path

from design import ROLES, check_keys, control

LABELS = {
    "floral": "野花枝蔓",
    "jacquard": "卷草提花",
    "plaid": "色织格纹",
    "nautical": "罗盘船锚",
    "waves": "叠扇海浪",
    "celestial": "月相星图",
    "local": "自定纹样",
}


def configure(spec):
    entries = spec.setdefault("prints", {})
    check_keys(entries, spec["palette"], "prints")
    for role, o in entries.items():
        if role == "metal":
            raise ValueError("金属辅料不使用织物印花")
        check_keys(
            o,
            {"kind", "name", "repeat_cm", "seed", "colors", "angle", "offset_cm", "relief_mm"},
            "prints." + role,
        )
        kind = control(o.get("kind"), list(LABELS), "印花类型")
        if not isinstance(o.setdefault("name", ROLES.get(role, role) + " · " + LABELS[kind]), str):
            raise TypeError("图案名称应为字符串")
        control(o.setdefault("repeat_cm", 24), (1, 300), "循环宽度")
        control(o.setdefault("angle", 0), (-360, 360), "图案转角")
        control(o.setdefault("seed", 7), (0, 2**32 - 1, "int"), "图案种子")
        control(o.setdefault("relief_mm", 0.24 if kind == "jacquard" else 0.05), (0, 1.2), "纹理高度")
        off = o.setdefault("offset_cm", [0, 0])
        if not isinstance(off, list) or len(off) != 2:
            raise ValueError("图案位移须为两个数值")
        for n in off:
            control(n, (-300, 300), "图案位移")
        colors = o.setdefault("colors", [])
        if (
            not isinstance(colors, list)
            or len(colors) > 4
            or not all(isinstance(v, str) and re.fullmatch("#[0-9A-Fa-f]{6}", v) for v in colors)
        ):
            raise ValueError("colors 最多指定四个 #RRGGBB 辅色，底色取 palette 中的同名颜色")
        if kind == "local" and colors:
            raise ValueError("本地纹样保持原色，请移除 colors")


def produce_tiles(spec, out, sources):
    from PIL import Image
    from textile import tile

    expected = {k for k, v in spec["prints"].items() if v["kind"] == "local"}
    if set(sources) != expected:
        raise ValueError(f"本地纹样须显式指定 --tile 材料=图片路径，当前需要 {sorted(expected)}")
    tiles = {}
    for role, o in spec["prints"].items():
        kind = o["kind"]
        if kind == "local":
            with Image.open(Path(sources[role])) as im:
                if im.width != im.height or im.width > 4096 or im.width < 32:
                    raise ValueError("请准备 32 到 4096 像素方形循环单元，保留原始参考图")
                artwork = Image.new("RGB", im.size, spec["palette"][role])
                rgba = im.convert("RGBA")
                artwork.paste(rgba, mask=rgba.getchannel("A"))
        else:
            artwork = tile(kind, [spec["palette"][role], *o["colors"]], seed=o["seed"])
        path = out / f"fabric-{role}.png"
        artwork.save(path)
        tiles[role] = {**o, "path": path, "texture": path.read_bytes()}
    return tiles


def coordinates(xy, settings):
    """Keep print scale/phase independent of avatar, simulation and mesh resolution."""
    import numpy as np

    c, s = math.cos(math.radians(settings["angle"])), math.sin(math.radians(settings["angle"]))
    return (np.asarray(xy) - settings["offset_cm"]) @ np.array([[c, -s], [s, c]]) / settings[
        "repeat_cm"
    ] + [0.5, 0.5]
