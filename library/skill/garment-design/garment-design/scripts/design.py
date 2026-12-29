"""Style sheet and precise, non-destructive revision handling. Measurements in cm."""

import json
import math
import re
from copy import deepcopy
from pathlib import Path

BODY = {"chest": 88, "waist": 72, "hip": 96, "shoulder": 40, "torso": 42, "neck": 36}
COLORS = {
    "main": "#214160",
    "contrast": "#F6EDE0",
    "trim": "#B68644",
    "metal": "#C79653",
    "lining": "#DBE5ED",
    "thread": "#485E78",
}
ROLES = {
    "main": "主面料",
    "contrast": "拼接",
    "trim": "滚边",
    "metal": "五金",
    "lining": "里布",
    "thread": "明线",
}
FABRICS = {
    # roughness, sheen, bump amplitude (m), mass and bending heuristic for preview
    "cotton": (0.69, 0.14, 0.00022, 0.105, 0.33),
    "linen": (0.76, 0.15, 0.00042, 0.095, 0.44),
    "denim": (0.79, 0.17, 0.00038, 0.14, 0.68),
    "wool": (0.8, 0.36, 0.00045, 0.14, 0.70),
    "silk": (0.33, 0.28, 0.00008, 0.065, 0.11),
    "satin": (0.26, 0.23, 0.00009, 0.083, 0.18),
    "leather": (0.41, 0.07, 0.00028, 0.15, 1.1),
    "nylon": (0.48, 0.12, 0.00012, 0.08, 0.25),
    "knit": (0.75, 0.28, 0.0005, 0.1, 0.27),
}
KEYS = {
    "title",
    "code",
    "brief",
    "revision",
    "features",
    "assumptions",
    "changes",
    "limits",
    "pieces",
    "measurements",
    "palette",
    "fabric",
    "simulation",
    "fit",
    "prints",
    "zones",
}
TYPES = ("top", "jacket", "dress", "trousers", "skirt", "cape", "custom")


def read(path):
    def unique(entries):
        result = {}
        for k, v in entries:
            if k in result:
                raise ValueError(f"重复键 {k}")
            result[k] = v
        return result

    def reject(value):
        raise ValueError(f"无效数字 {value}")

    data = json.loads(Path(path).read_text("utf-8"), object_pairs_hook=unique, parse_constant=reject)
    if not isinstance(data, dict):
        raise TypeError("输入须为 JSON 对象")
    return data


def save(path, data):
    Path(path).write_text(
        json.dumps(data, ensure_ascii=False, allow_nan=False, indent=2) + "\n", "utf-8"
    )


def check_keys(data, keys, label):
    if not isinstance(data, dict):
        raise TypeError(f"{label} 须为对象")
    extra = set(data) - set(keys)
    if extra:
        raise ValueError(f"{label} 不识别字段 {sorted(extra)}，请改正或使用 custom 扩展")


def control(value, domain, label):
    if isinstance(domain, list):
        if value not in domain:
            raise ValueError(f"{label} 请选择 {domain}")
    elif isinstance(domain, tuple):
        low, high = domain[:2]
        if (
            type(value) not in (float, int)
            or not math.isfinite(value)
            or not low <= value <= high
            or len(domain) > 2
            and type(value) is not int
        ):
            raise ValueError(f"{label} 超出范围 {low}…{high} 或数值类型不符")
    return value


def revise(previous, patch):
    """The only values inherited from a revision are those in the saved design."""
    check_keys(patch, {"revision", "changes", "edits"}, "改款")
    if (
        not patch.get("revision")
        or not patch.get("changes")
        or not isinstance(patch.get("edits"), dict)
    ):
        raise ValueError("改款须包含新 revision、changes 和 edits")
    if patch["revision"] == previous["revision"]:
        raise ValueError("改款版本号须与原版不同")
    data = deepcopy(previous)
    delta = []
    for key, val in patch["edits"].items():
        parts = key.split(".")
        if parts[0] in ("code", "revision", "changes"):
            raise ValueError(f"不支持改动 {key}")
        target = data
        for name in parts[:-1]:
            if isinstance(target, list):
                if not name.isdecimal() or int(name) >= len(target):
                    raise ValueError(f"无效路径 {key}")
                target = target[int(name)]
            elif isinstance(target, dict) and name in target:
                target = target[name]
            else:
                raise ValueError(f"无效路径 {key}")
        end = parts[-1]
        if not isinstance(target, dict) or not end:
            raise ValueError(f"需指定对象字段 {key}")
        if end not in target or target[end] != val:
            delta.append({"field": key, "before": target.get(end), "after": val})
            target[end] = val
    if not delta:
        raise ValueError("改款没有实际变化")
    data.update(revision=patch["revision"], changes=patch["changes"])
    return data, delta


def normalize(raw):
    check_keys(raw, KEYS, "设计")
    spec = deepcopy(raw)
    for key, default in [("title", ""), ("code", "LOOK-01"), ("revision", "v01"), ("brief", "")]:
        spec.setdefault(key, default)
        if not isinstance(spec[key], str) or (key != "brief" and not spec[key].strip()):
            raise ValueError(f"{key} 须为非空文本")
    for k in ["features", "assumptions", "limits", "changes"]:
        spec.setdefault(k, [])
        if not isinstance(spec[k], list) or not all(isinstance(s, str) for s in spec[k]):
            raise ValueError(f"{k} 须为文本列表")
    body = spec.setdefault("measurements", {})
    check_keys(body, BODY, "measurements")
    defaults = set(BODY) - set(body)
    # Stock blocks have adult-human drafting ranges. A custom builder fits
    # stylized models from their actual sections, with its own shape checks.
    pieces_for_fit = spec.get("pieces")
    custom_fit = (
        isinstance(pieces_for_fit, list)
        and bool(pieces_for_fit)
        and all(isinstance(p, dict) and p.get("type") == "custom" for p in pieces_for_fit)
    )
    for key, limits in {
        "chest": (52, 185),
        "waist": (44, 165),
        "hip": (58, 180),
        "shoulder": (24, 72),
        "torso": (26, 66),
        "neck": (22, 65),
    }.items():
        control(body.setdefault(key, BODY[key]), (0.1, 1000) if custom_fit else limits, key)
    if defaults:
        spec["assumptions"].append("未提供的体型参数沿用数字样衣基准，尺寸单位为厘米。")
    palette = spec.setdefault("palette", {})
    check_keys(palette, set(palette) if isinstance(palette, dict) else (), "palette")
    for k, v in COLORS.items():
        palette.setdefault(k, v)
    for k, v in palette.items():
        if not re.fullmatch("[a-zA-Z][a-zA-Z0-9_-]{0,43}", k) or k == "form":
            raise ValueError(f"palette 材料标识无效 {k}")
        if not isinstance(v, str) or not re.fullmatch("#[0-9A-Fa-f]{6}", v):
            raise ValueError(f"配色须为 #RRGGBB，检查 {k}")
    from prints import configure

    configure(spec)
    if not isinstance(spec.setdefault("zones", []), list):
        raise TypeError("zones 为列表")
    for z in spec["zones"]:
        check_keys(z, ("panel", "material", "rows", "cols"), "zones")
        if not re.fullmatch("P[0-9]+", str(z.get("panel"))) or z.get("material") not in palette:
            raise ValueError("分区需要已有裁片编号 P01 等与 palette 中的材质名")
        for key in ("rows", "cols"):
            pair = z.setdefault(key, [0, 1])
            if not isinstance(pair, list) or len(pair) != 2:
                raise ValueError(f"{key} 需要两个比例")
            for value in pair:
                control(value, (0, 1), key)
    control(spec.setdefault("fabric", "cotton"), list(FABRICS), "fabric")
    pieces = spec.get("pieces")
    if not isinstance(pieces, list) or not pieces:
        raise ValueError("pieces 至少需要一件服装")
    for idx, item in enumerate(pieces):
        label = f"pieces[{idx}]"
        if not isinstance(item, dict) or item.get("type") not in TYPES:
            raise ValueError(f"{label}.type 请选择 {TYPES}")
        kind = item["type"]
        rules = {}
        if kind in ("top", "jacket", "dress"):
            coat = kind == "jacket"
            rules.update(
                ease=(16 if coat else 9, (1, 54)),
                sleeve=(57 if coat else 21, (0, 85)),
                neck_style=("stand" if coat else "crew", ["crew", "v", "stand", "shirt", "sailor"]),
                closure=("zip" if coat else "none", ["none", "buttons", "zip", "double"]),
                pocket=("patch" if coat else "none", ["none", "patch", "chest"]),
                shape=(0.4 if coat else 0.65, (0, 1)),
            )
            if kind != "dress":
                rules["length"] = (66 if coat else 58, (26, 150))
            if type(item.get("sleeve")) in (int, float) and 0 < item["sleeve"] < 9:
                raise ValueError("无袖用 0，有袖至少 9 cm。其他袖型使用自定义裁片")
        if kind in ("skirt", "dress", "cape"):
            cape = kind == "cape"
            rules.update(
                length=(70 if cape else (104 if kind == "dress" else 62), (12, 220)),
                hem=(320 if cape else 235, (70, 790)),
                pleats=(0, (0, 80, "int")),
                layers=(1, (1, 3, "int")),
                band=(2.0, (0, 12)),
                back_drop=(0, (0, 60)),
            )
            if kind in ("skirt", "cape"):
                rules["ease"] = (12 if cape else 3, (0, 65))
        if kind == "trousers":
            rules.update(
                length=(100, (20, 170)),
                rise=(28, (16, 48)),
                hem=(44, (22, 110)),
                pleats=(0, (0, 2, "int")),
                ease=(8, (0, 48)),
                pocket=("slant", ["none", "slant", "cargo"]),
            )
        if kind == "custom" and not isinstance(item.setdefault("params", {}), dict):
            raise ValueError("custom.params 须为对象")
        check_keys(
            item,
            set(rules) | {"type", "colors", "offset"} | ({"params"} if kind == "custom" else set()),
            label,
        )
        for k, (v, opts) in rules.items():
            control(item.setdefault(k, v), opts, f"{label}.{k}")
        if kind == "trousers" and item["length"] <= item["rise"] + 4:
            raise ValueError("裤长需大于裆深加 4 cm")
        if kind in ("top", "jacket") and item["length"] < 0.55 * body["torso"] + 3:
            raise ValueError("衣长未覆盖袖窿，短款请调整比例或使用 custom")
        if kind == "dress" and item["length"] <= body["torso"] + 10:
            raise ValueError("连衣裙总长需大于肩腰长加 10 cm")
        colors = item.setdefault("colors", {})
        check_keys(colors, COLORS, label + ".colors")
        if any(not isinstance(k, str) or k not in palette for k in colors.values()):
            raise ValueError(f"{label}.colors 值须指向 palette 的键")
        off = item.setdefault("offset", [0, 0, 0])
        if not isinstance(off, list) or len(off) != 3:
            raise ValueError("offset 为三个数值")
        for value in off:
            control(value, (-500, 500), "offset")
    if "fit" in spec:
        cfg = spec["fit"]
        check_keys(
            cfg, {"objects", "height_cm", "pmx_unit_m", "rotate_deg", "origin_cm", "waist_fraction", "show"}, "fit"
        )
        if not isinstance(cfg.get("objects", []), list) or not all(
            isinstance(n, str) for n in cfg.get("objects", [])
        ):
            raise ValueError("fit.objects 应为网格名称列表")
        for field in ("rotate_deg", "origin_cm"):
            if field in cfg:
                if not isinstance(cfg[field], list) or len(cfg[field]) != 3:
                    raise ValueError(f"fit.{field} 需要三个数")
                for n in cfg[field]:
                    control(n, (-1e5, 1e5), field)
        if "pmx_unit_m" in cfg:
            control(cfg["pmx_unit_m"], (1e-9, 1000), "pmx_unit_m")
            if "height_cm" in cfg:
                raise ValueError("PMX 已指定米制单位，不能重新缩放")
        if "height_cm" in cfg:
            control(cfg["height_cm"], (10, 399), "height_cm")
        if "origin_cm" in cfg and "waist_fraction" in cfg:
            raise ValueError("选择 origin_cm 或 waist_fraction 指定腰点")
        if "waist_fraction" in cfg:
            control(cfg["waist_fraction"], (0, 1), "waist_fraction")
        if not isinstance(cfg.get("show", True), bool):
            raise ValueError("fit.show 应为布尔值")
    spec.setdefault("simulation", {})
    if spec["simulation"] is not False:
        sim = spec["simulation"]
        method = (
            "sew" if all(item["type"] in ("skirt", "cape", "custom") for item in pieces) else "relax"
        )
        opts = {
            "frames": (18, (3, 240, "int")),
            "quality": (7, (3, 24, "int")),
            "gap": (0.15, (0.05, 2)),
            "force": (8, (0.1, 100)),
            "method": (method, ["sew", "relax"]),
        }
        check_keys(sim, opts, "simulation")
        for k, (v, limits) in opts.items():
            control(sim.setdefault(k, v), limits, "simulation." + k)
    return spec
