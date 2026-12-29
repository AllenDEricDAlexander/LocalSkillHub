# /// script
# requires-python = ">=3.13,<3.14"
# dependencies = ["bpy==5.2.3", "numpy>=2,<3", "pillow>=11,<14"]
# ///
"""Generate a new review folder. Run with uv run --script generate.py --help."""

import argparse
import runpy
import shutil
import sys
import tempfile
from collections import Counter
from pathlib import Path

# Set before importing sibling modules so a shared skill directory stays read-only.
# ruff: noqa: E402
sys.dont_write_bytecode = True

from design import ROLES, normalize, read, revise, save
from pattern import write_pattern
from shapes import assemble


def prepare(args):
    spec = read(args.input)
    delta = []
    if args.base:
        spec, delta = revise(read(args.base / "design.json"), spec)
    spec = normalize(spec)
    custom = None
    wants = any(p["type"] == "custom" for p in spec["pieces"])
    if wants != bool(args.builder):
        raise ValueError("自定义设计需要且仅需要一份明确指定的 --builder")
    if wants:
        # Explicit trusted AI-authored local recipe only. No executable paths in input JSON.
        custom = runpy.run_path(str(args.builder.resolve())).get("build")
        if not callable(custom):
            raise ValueError("配方缺少 build(d, body, params)")
    draft = assemble(spec, custom)
    return spec, draft, delta


def produce(args, temp):
    spec, draft, delta = prepare(args)
    save(temp / "design.json", spec)
    if delta:
        save(temp / "changes.json", {"base": args.base.name, "edits": delta})
    if args.builder:
        shutil.copyfile(args.builder, temp / "recipe.py")
    write_pattern(temp, draft, spec)
    if args.pattern_only:
        return
    import bpy
    import numpy as np
    from construction import Bind, dataset, decorations, settle, sheet, surface_test
    from prints import produce_tiles
    from review import write_review
    from studio import VIEWS, contact, export_glb, orbit, render, setup, textiles

    if not bpy.app.background:
        raise RuntimeError("请在独立后台 Python 进程运行")
    avatar = None
    if args.avatar:
        from avatar import load

        if not spec["simulation"]:
            raise ValueError("使用人台时必须用布料模拟，不能仅进行静态摆片")
        avatar = load(args.avatar, spec.get("fit", {}))
    else:
        if "fit" in spec:
            raise ValueError("fit 配置需要 --avatar 指向相应人台")
        bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.name = spec["title"]
    cut = dataset(draft, spec["prints"])
    simulation = bool(spec["simulation"])
    tiles = produce_tiles(spec, temp, dict(t.split("=", 1) for t in args.tile))
    initial = cut.gaps(cut.pts)
    if not simulation and initial.max() > 0.05:
        raise ValueError(
            f"静态样衣有未对齐的接缝，最大间距 {initial.max():.3f} mm。先检查摆片和端点方向"
        )
    states = settle(draft, cut, spec, avatar) if simulation else [cut.pts]
    mapping = cut.weld_map()
    positions, faces = cut.stitch(states[-1], mapping)
    by_frame = []
    for i, xyz in enumerate(states):
        current, _ = cut.stitch(xyz, mapping)
        hits = surface_test(current, faces, cut.group)
        gaps = cut.gaps(xyz)
        by_frame.append(
            {
                "frame": i + 1,
                "max_gap_mm": round(float(gaps.max()), 5),
                "mean_gap_mm": round(float(gaps.mean()), 5),
                "crossings": len(hits),
            }
        )
        if avatar:
            by_frame[-1]["body"] = avatar.inspect(current, faces)
    if simulation:
        np.savez_compressed(
            temp / "drape.npz",
            positions_m=np.asarray(states, dtype=np.float32),
            quads=np.asarray(cut.faces, np.int32),
            sewing_pairs=np.asarray(cut.pairs, np.int32),
            pins=np.array(cut.pins, np.int32),
        )
    if by_frame[-1]["max_gap_mm"] > 1.5:
        raise ValueError(f"模拟接缝过宽 {by_frame[-1]['max_gap_mm']} mm，检查纸样、固定点和缝合力")
    if hits:
        parts = [
            (draft.panels[a].name, draft.panels[b].name, n)
            for (a, b), n in Counter(hits).most_common(5)
        ]
        raise ValueError(f"最终布面存在非相邻面相交，请调整摆片或尺寸。{parts}")
    if avatar:
        avatar.info["initial"] = avatar.inspect(*cut.stitch(cut.pts, mapping))
        avatar.info["final"] = by_frame[-1]["body"]
        final = avatar.info["final"]
        if final["crossings"] or final["inside_vertices"]:
            raise ValueError(f"人台穿模，请调整初始摆片、尺寸、姿态与碰撞参数。{final}")
    materials = textiles(spec, tiles)
    cloth = sheet("样衣主体", positions.tolist(), faces, materials, cut.mat, cut.loop_uv)
    transform = (
        Bind(cut, states[-1], draft.anchors)
        if simulation or tiles
        else (lambda p: tuple(v * 0.01 for v in p))
    )
    objects = [cloth, *decorations(draft, materials, transform, spec["prints"])]
    cloth.select_set(True)
    bpy.context.view_layer.objects.active = cloth
    parts, roles = export_glb(objects, temp / "garment.glb", spec["palette"], tiles)
    ntris = sum(len(p["indices"]) // 3 for p in parts)
    if set(tiles) - set(roles):
        raise ValueError(f"印花没有匹配到实际面料 {sorted(set(tiles) - set(roles))}")
    if avatar:
        from mathutils.bvhtree import BVHTree

        count = 0
        for part in parts:
            xyz = np.asarray(part["positions"]).reshape(-1, 3)
            tri = np.asarray(part["indices"]).reshape(-1, 3)
            count += len(
                avatar.tree.overlap(
                    BVHTree.FromPolygons(xyz.tolist(), tri.tolist(), all_triangles=True)
                )
            )
        avatar.info["render_surface_crossings"] = count
        if count:
            raise ValueError(f"成衣细分、厚度或辅料与人台存在 {count} 处三角面交叉，请重新调整")
        avatar.obj.data.materials.append(materials["form"])
        if spec.get("fit", {}).get("show", True):
            parts, _ = export_glb(
                objects + [avatar.obj],
                temp / "fitted.glb",
                {**spec["palette"], "form": "#AF9E8B"},
                tiles,
            )
        else:
            bpy.data.objects.remove(avatar.obj, do_unlink=True)
    pose, span, bounds = setup(parts, args.size, args.samples)
    pose(*VIEWS["three-quarter"])
    sc.render.filepath = "//renders/"
    sc.render.use_persistent_data = False
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=str(temp / "garment.blend"), compress=True)
    sc.render.use_persistent_data = True
    views = {v: render(temp / (v + ".png"), pose, v) for v in VIEWS}
    if args.orbit:
        orbit(temp, pose, span, args.orbit)
    status = "人台约束试缝" if avatar else ("约束试缝" if simulation else "几何样衣")
    checks = [
        f"{len(draft.panels)} 片主体裁片，{len(draft.seams)} 组缝边，{len(cut.pairs)} 对连接点。",
        "已检查正面、侧面、背面和斜前方的图像边界。",
    ]
    limits = ["数字样衣用于审版。裁片图未加缝份，实物合体性需另行打样。", *spec["limits"]]
    intermediate = sum(f["crossings"] > 0 for f in by_frame[:-1])
    fixture_ids = sorted({int(i) for i in cut.pins}) if simulation else []
    if simulation:
        limits.insert(0, f"布面按预设位置固定了 {len(fixture_ids)} 个缝合前采样点。此图只检查约束试缝，不能推断衣物会在哪里停住、是否下滑或能否穿脱。")
        if spec["simulation"]["method"] == "sew":
            checks.append(
                f"试缝 {len(states)} 帧，合并顶点前的末帧最大缝隙 {by_frame[-1]['max_gap_mm']:.3g} mm。"
            )
        else:
            checks.append(f"先按缝边连接衣片，再用重力与碰撞模拟垂坠，共 {len(states)} 帧。")
        if intermediate:
            limits.append(f"有 {intermediate} 个中间帧检测到布面相交，仅供静态终帧验收。")
        if not avatar:
            limits.append("仅预览衣物垂坠，未与指定的角色模型做碰撞检查。")
    else:
        limits.append("本版采用几何造型，未进行动态布料或真人试穿测试。")
    checks.append("终帧主体布面未检出非相邻面相交。此项检查不含辅料和厚度。")
    if avatar:
        checks.append("终帧成衣与人台三角面未检出交叉，已计入厚度和辅料。")
        if avatar.info["open_or_nonmanifold_edges"]:
            limits.append("人台表面存在开口或非流形边，内外判定仅供参考。")
    if args.orbit:
        limits.append("动态展示为相机环绕静态样衣。")
    meta = dict(
        spec,
        mode=status,
        checks=checks,
        limits=limits,
        textiles=list(tiles.values()),
        swatches=[{"name": ROLES.get(k, k), "color": spec["palette"][k]} for k in roles],
    )
    contact(temp, meta)
    write_review(temp, meta, parts)
    qa = {
        "engine": "bpy " + bpy.app.version_string,
        "mode": status,
        "revision": spec["revision"],
        "panels": len(draft.panels),
        "seams": len(draft.seams),
        "sewing_pairs": len(cut.pairs),
        "shell_vertices": len(positions),
        "shell_quads": len(faces),
        "details": len(draft.details),
        "glb_triangles": ntris,
        "bounds": bounds,
        "views": views,
        "simulation": simulation,
        "boundary": {"type": "prescribed" if simulation else "geometric",
                     "pinned_cut_indices": fixture_ids, "natural_release_verified": False},
        "supports": len(draft.supports) if simulation and not avatar else 0,
        "avatar": avatar.info if avatar else None,
        "printed_materials": sorted(tiles),
        "initial_max_gap_mm": float(initial.max()),
        "geometry_checks": by_frame,
        "checks": checks,
        "limits": limits,
        "orbit_frames": args.orbit,
    }
    save(temp / "qa.json", qa)


def main():
    p = argparse.ArgumentParser(description="AI 服装制版与无界面生成，单位 cm")
    p.add_argument("input", type=Path, help="design JSON or revision patch")
    p.add_argument("--out", required=True, type=Path, help="new output directory")
    p.add_argument("--base", type=Path, help="previous output directory for a revision")
    p.add_argument("--builder", type=Path, help="explicit, trusted local custom recipe")
    p.add_argument("--avatar", type=Path, help="local static target mesh")
    p.add_argument(
        "--tile",
        action="append",
        default=[],
        help="explicit local material tile, e.g. main=/path/fabric.png",
    )
    p.add_argument("--size", type=int, default=960, help="resolution per view, 256–4096")
    p.add_argument("--samples", type=int, default=12)
    p.add_argument(
        "--orbit", type=int, default=0, help="12–96 frames of an optional rotating product view"
    )
    p.add_argument(
        "--pattern-only", action="store_true", help="write the plan and panel references only"
    )
    args = p.parse_args()
    target = args.out.absolute()
    if target.exists() or target.is_symlink():
        p.error(f"{target} 已存在，保留原版并换用新目录")
    if (
        not 256 <= args.size <= 4096
        or not 1 <= args.samples <= 512
        or args.orbit
        and not 12 <= args.orbit <= 96
    ):
        p.error("检查 --size/--samples/--orbit 参数")
    if args.pattern_only and args.orbit:
        p.error("纸样模式无法输出环绕视图")
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".garment-") as scratch:
        temp = Path(scratch) / "result"
        temp.mkdir()
        produce(args, temp)
        if target.exists() or target.is_symlink():
            raise FileExistsError(target)
        temp.rename(target)
    print(target / ("pattern.svg" if args.pattern_only else "review.html"))


if __name__ == "__main__":
    main()
