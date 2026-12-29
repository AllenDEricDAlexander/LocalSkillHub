# /// script
# requires-python = ">=3.13,<3.14"
# dependencies = ["numpy>=2,<3", "pillow>=11,<14"]
# ///
"""Controlled model comparison and same-angle revision proofs."""

import argparse
import json
import sys
from pathlib import Path

# Set before importing sibling modules so a shared skill directory stays read-only.
# ruff: noqa: E402
sys.dont_write_bytecode = True

import numpy as np
from bending import local_change, neighbors, playback
from design import read, save
from PIL import Image, ImageDraw, ImageFont, ImageOps


def compare(a, b):
    first, second = (read(p / "design.json") for p in (a, b))
    if not all(read(p / "qa.json").get("avatar") for p in (a, b)):
        raise ValueError("同版试穿需要两份指定模型的解算结果")
    for spec in (first, second):
        for key in (
            "fit",
            "title",
            "code",
            "revision",
            "brief",
            "features",
            "assumptions",
            "changes",
            "limits",
        ):
            spec.pop(key, None)
    if first != second:
        raise ValueError("除目标模型和定位外，两组款式参数必须相同")
    for relative in ["construction.json", "recipe.py"] + [
        f"fabric-{k}.png" for k in first.get("prints", {})
    ]:
        if relative == "recipe.py" and not (a / relative).exists() and not (b / relative).exists():
            continue
        if (a / relative).read_bytes() != (b / relative).read_bytes():
            if relative == "construction.json":
                left, right = (read(p / relative) for p in (a, b))
                if all(
                    left.get(k, []) == right.get(k, []) for k in ("panels", "seams", "material_zones")
                ):
                    continue
            raise ValueError(f"源数据不一致 {relative}")
    with (
        np.load(a / "drape.npz", allow_pickle=False) as x,
        np.load(b / "drape.npz", allow_pickle=False) as y,
    ):
        if any(not np.array_equal(x[k], y[k]) for k in ("quads", "sewing_pairs", "pins")):
            raise ValueError("采样拓扑或约束不同，不能做逐点比较")
        v1, v2 = x["positions_m"].astype(float), y["positions_m"].astype(float)
        if v1.shape != v2.shape or not np.isfinite(v1).all() or not np.isfinite(v2).all():
            raise ValueError("解算采样不一致或存在无效值")
        a1, a2 = v1[-1], v2[-1]
        # Include translation and non-uniform scaling in the best affine baseline.
        design = np.column_stack([a1, np.ones(len(a1))])
        affine = design @ np.linalg.lstsq(design, a2, rcond=None)[0]
        error = np.linalg.norm(a2 - affine, axis=1) * 1000
        offsets = np.linalg.norm(a2 - a1, axis=1) * 1000
        init = np.linalg.norm(v2[0] - v1[0], axis=1) * 1000
        motion = np.linalg.norm((a2 - v2[0]) - (a1 - v1[0]), axis=1) * 1000
        angles, _ = local_change(a1, a2, x["quads"], neighbors(x["quads"]))
        return dict(
            **angles,
            frames=len(v1),
            panel_points=len(a1),
            prescribed_cut_points=int(len(x["pins"])),
            natural_release_verified=False,
            same_cut=True,
            same_textile=True,
            initial_mean_mm=round(float(init.mean()), 3),
            final_mean_mm=round(float(offsets.mean()), 3),
            final_max_mm=round(float(offsets.max()), 3),
            residual_after_affine_mean_mm=round(float(error.mean()), 3),
            mean_differential_motion_mm=round(float(motion.mean()), 3),
        )


def font(size):
    for path, i in [
        ("/System/Library/Fonts/STHeiti Medium.ttc", 1),
        ("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", 2),
        ("C:/Windows/Fonts/msyh.ttc", 0),
    ]:
        if Path(path).exists():
            return ImageFont.truetype(path, size, index=i)
    return ImageFont.load_default(size=size)


def revision_proof(a, b, out):
    old, new = (read(p / "design.json") for p in (a, b))
    if old["code"] != new["code"] or old["revision"] == new["revision"]:
        raise ValueError("普通改款对照需要同款号、不同版本")

    def changes(x, y, key=""):
        if x == y:
            return []
        if isinstance(x, dict) and isinstance(y, dict):
            return [
                entry
                for k in sorted(x.keys() | y.keys())
                for entry in changes(x.get(k), y.get(k), f"{key}.{k}" if key else k)
            ]
        if isinstance(x, list) and isinstance(y, list) and len(x) == len(y):
            return [
                entry
                for n, (left, right) in enumerate(zip(x, y))
                for entry in changes(left, right, key + "." + str(n))
            ]
        return [{"field": key, "before": x, "after": y}]

    diff = [e for e in changes(old, new) if e["field"].split(".")[0] not in ("revision", "changes")]
    data = {"code": old["code"], "previous": old["revision"], "current": new["revision"], "edits": diff}
    if (a / "drape.npz").exists() and (b / "drape.npz").exists():
        with (
            np.load(a / "drape.npz", allow_pickle=False) as first,
            np.load(b / "drape.npz", allow_pickle=False) as second,
        ):
            p, q = first["positions_m"], second["positions_m"]
            if p.shape == q.shape and np.array_equal(first["quads"], second["quads"]):
                data["max_vertex_change_mm"] = round(
                    float(np.max(np.linalg.norm(p - q, axis=-1))) * 1000, 4
                )
    page = Image.new("RGB", (1920, 1080), "#F5F3ED")
    draw = ImageDraw.Draw(page)
    ink = "#232B28"
    cn = isinstance(getattr(font(20), "path", None), str)
    title = new["title"][:25] if cn else "DESIGN REVISION"
    draw.text((65, 72), title, font=font(44), fill=ink, anchor="lm")
    draw.line((65, 137, 1855, 137), fill="#BBBAB5", width=2)
    for i, base in enumerate((a, b)):
        x = 60 + i * 922
        label = (old if not i else new)["revision"]
        draw.text((x + 434, 205), label[:25], font=font(32), fill=ink, anchor="mm")
        with Image.open(base / "three-quarter.png") as img:
            fg = img.crop(img.getchannel("A").getbbox())
            crop = ImageOps.contain(fg, (840, 648), Image.Resampling.LANCZOS)
            page.paste(crop, (x + (868 - crop.width) // 2, 581 - crop.height // 2), crop)
    draw.line((960, 180, 960, 918), fill="#CBC9C2", width=1)
    draw.line((65, 955, 1855, 955), fill="#BBBAB5", width=2)
    note = "  /  ".join(new["changes"]) if cn else f"Changed fields: {len(diff)}"
    if len(note) > 62:
        note = note[:60] + "…"
    draw.text((65, 1016), note, font=font(26), anchor="lm", fill=ink)
    out.mkdir(parents=True, exist_ok=False)
    page.save(out / "comparison.png")
    return data


def board(a, b, out, stats):
    cn = bool(getattr(font(20), "path", None)) and isinstance(getattr(font(20), "path", None), str)
    color = "#242E29"
    muted = "#5F675F"
    page = Image.new("RGB", (1820, 1130), "#F5F3ED")
    draw = ImageDraw.Draw(page)
    title = read(a / "design.json")["title"]
    if len(title) > 24:
        title = title[:23] + "…"
    draw.text((66, 64), title if cn else "GARMENT STUDY", fill=color, font=font(46), anchor="lm")
    heading = "同一纸样、纹样与面料  /  两个人台" if cn else "ONE CUT  /  TWO FORMS"
    if stats.get("prescribed_cut_points"):
        heading = "约束试缝  /  同版双人台，未验证自由滑移" if cn else "PINNED DRAPE / TWO FORMS"
    draw.text((1754, 66), heading, fill=muted, font=font(26), anchor="rm")
    draw.line((65, 128, 1755, 128), fill="#BFBCB2", width=2)
    for i, base in enumerate((a, b)):
        x = 60 + i * 865
        name = "A" if i == 0 else "B"
        draw.text(
            (x + 405, 188), ("人台 " if cn else "FORM ") + name, fill=color, font=font(32), anchor="mm"
        )
        for j, view in enumerate(("three-quarter", "side")):
            with Image.open(base / (view + ".png")) as im:
                fg = im.convert("RGBA")
                fg = fg.crop(fg.getchannel("A").getbbox())
                fg = ImageOps.contain(fg, (420 if not j else 340, 720), Image.Resampling.LANCZOS)
                left = x + (219 if j == 0 else 610) - fg.width // 2
                page.paste(fg, (left, 594 - fg.height // 2), fg)
    draw.line((910, 174, 910, 966), fill="#CFCDC3", width=1)
    draw.line((65, 1000, 1755, 1000), fill="#BFBCB2", width=2)
    if cn:
        labels = ["布面采样点", "终帧平均位置差", "终帧最大位置差", "扣除整体仿射变换后的平均差异"]
    else:
        labels = [
            "Surface points",
            "Mean distance",
            "Maximum distance",
            "Mean residual after affine fit",
        ]
    values = [f"{stats['panel_points']:,}"] + [
        f"{stats[k]:.2f} mm" for k in ("final_mean_mm", "final_max_mm", "residual_after_affine_mean_mm")
    ]
    for x, k, v in zip([76, 445, 858, 1270], labels, values):
        draw.text((x, 1036), k, font=font(22), fill=muted, anchor="lm")
        draw.text((x, 1083), v, font=font(36), fill=color, anchor="lm")
    page.save(out)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("a", type=Path)
    ap.add_argument("b", type=Path)
    ap.add_argument("--revision", action="store_true", help="compare revisions of one style")
    ap.add_argument("--out", type=Path, required=True)
    opt = ap.parse_args()
    if opt.revision:
        result = revision_proof(opt.a, opt.b, opt.out)
    else:
        result = compare(opt.a, opt.b)
        opt.out.mkdir(parents=True, exist_ok=False)
        board(opt.a, opt.b, opt.out / "comparison.png", result)
        per_frame = playback(opt.a, opt.b, opt.out, result)
        save(opt.out / "per-frame.json", {"frames": per_frame})
    save(opt.out / "metrics.json", result)
    print(json.dumps(result, ensure_ascii=False))
