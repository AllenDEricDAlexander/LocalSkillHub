"""Measure local bending on corresponding cloth cells. No renderer is required."""

import base64
import json
from pathlib import Path

import numpy as np


def neighbors(quads):
    """Only edges in a cut piece. Paired sewing edges remain separate in drape.npz."""
    cells = {}
    shared = []
    for i, face in enumerate(quads.tolist()):
        for u, v in zip(face, face[1:] + face[:1]):
            key = (min(u, v), max(u, v))
            if key in cells:
                if cells[key] == -1:
                    raise ValueError("布面存在非流形边，无法计算相邻面夹角")
                shared.append((cells[key], i, u, v))
                cells[key] = -1
            else:
                cells[key] = i
    return np.array(shared, dtype=np.int32).reshape(-1, 4).T


def angles(points, quads, edges):
    """Angle between area-weighted normals of neighboring quadrilaterals, in degrees."""
    p = points[quads]
    normal = np.cross(p[:, 2] - p[:, 0], p[:, 3] - p[:, 1])
    length = np.linalg.norm(normal, axis=1)
    valid = length > 1e-12
    normal /= np.maximum(length, 1e-12)[:, None]
    left, right = edges[:2]
    cosines = np.einsum("ij,ij->i", normal[left], normal[right])
    return np.degrees(np.arccos(np.clip(cosines, -1, 1))), valid[left] & valid[right]


def local_change(a, b, quad, adj):
    aa, ma = angles(a, quad, adj)
    bb, mb = angles(b, quad, adj)
    ok = ma & mb
    change = np.abs(aa[ok] - bb[ok])
    endpoints = adj[2:, ok].ravel()
    sums = np.bincount(endpoints, weights=np.tile(change, 2), minlength=len(a))
    counts = np.bincount(endpoints, minlength=len(a))
    value = sums / np.maximum(counts, 1)
    return {
        "shared_interior_edges": len(change),
        "mean_abs_bend_change_deg": round(float(np.mean(change)), 3) if len(change) else None,
        "p95_abs_bend_change_deg": round(float(np.percentile(change, 95)), 3) if len(change) else None,
    }, value


def encode(array, dtype):
    return base64.b64encode(np.ascontiguousarray(array, dtype=dtype).tobytes()).decode("ascii")


def playback(a, b, out, metrics):
    """Embed the two original point caches without synthesizing intermediate motion."""
    from design import read

    reports = [read(path / "qa.json") for path in (a, b)]
    samples = []
    heat = []
    with (
        np.load(a / "drape.npz", allow_pickle=False) as left,
        np.load(b / "drape.npz", allow_pickle=False) as right,
    ):
        quads = left["quads"]
        adj = neighbors(quads)
        x, y = left["positions_m"], right["positions_m"]
        if len(x) != metrics["frames"] or any(len(r["geometry_checks"]) != len(x) for r in reports):
            raise ValueError("解算帧与检查记录长度不匹配")
        if len(quads) == 0 or quads.min() < 0 or quads.max() >= x.shape[1]:
            raise ValueError("布面索引越界")
        bbox = np.stack(
            [np.minimum(x.min((0, 1)), y.min((0, 1))), np.maximum(x.max((0, 1)), y.max((0, 1)))]
        )
        for i, (u, v) in enumerate(zip(x, y, strict=True)):
            stats, patch = local_change(u.astype(float), v.astype(float), quads, adj)
            distances = np.linalg.norm(v.astype(float) - u, axis=1) * 1000
            heat.append(patch)
            checks = [r["geometry_checks"][i] for r in reports]
            body = [row.get("body") for row in checks]
            if any(row["crossings"] for row in checks) or any(
                s and (s["inside_vertices"] or s["crossings"]) for s in body
            ):
                status = "有交叉，限排查"
            elif not all(body):
                status = "此帧缺少人台复核"
            else:
                status = "两组主体均未检出交叉"
            samples.append(
                dict(
                    frame=i + 1,
                    mean_mm=round(float(distances.mean()), 3),
                    max_mm=round(float(distances.max()), 3),
                    status=status,
                    **stats,
                )
            )
        # One common legend for the whole sequence. Values above the legend saturate.
        ceiling = max(1.0, round(float(np.percentile(heat, 99)), 1))
        spec = read(a / "design.json")
        data = {
            "title": spec["title"],
            "frames": samples,
            "points": metrics["panel_points"],
            "a": encode(x, "<f4"),
            "b": encode(y, "<f4"),
            "quads": encode(quads, "<u4"),
            "heat": encode(np.clip(np.rint(np.asarray(heat) * 255 / ceiling), 0, 255), "u1"),
            "scale": ceiling,
            "bounds": bbox.tolist(),
        }
    template = Path(__file__).resolve().parents[1] / "assets" / "drape.html"
    page = template.read_text("utf-8")
    if page.count("{{DATA}}") != 1:
        raise ValueError("解算对照模板需要一个数据插槽")
    payload = json.dumps(data, ensure_ascii=True, separators=(",", ":"), allow_nan=False).replace(
        "<", r"\u003c"
    )
    (out / "drape.html").write_text(page.replace("{{DATA}}", payload), "utf-8")
    return samples
