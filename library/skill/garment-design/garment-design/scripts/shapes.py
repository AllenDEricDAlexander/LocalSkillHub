"""Shaped panel blocks. Extend with job-local build(d, body, params) for new cuts."""

from math import ceil, cos, hypot, pi, sin, sqrt

from draft import Draft, sample


def axes(perimeter, ratio=0.77):
    # Ramanujan's ellipse approximation for a prescribed nominal perimeter.
    rx = perimeter / (pi * (3 * (1 + ratio) - sqrt((3 + ratio) * (1 + 3 * ratio))))
    return rx, rx * ratio


def waistline(o):
    if o["type"] == "dress":
        relaxed = max(0, o["chest"] - o["waist"]) * (1 - o["shape"]) * 0.82
        return o["waist"] + o["ease"] * 0.65 + relaxed
    if o["type"] == "cape":
        return o["neck"] + o["ease"]
    return o["waist"] + o["ease"]


def move(p, dx=0, dy=0, dz=0):
    return (p[0] + dx, p[1] + dy, p[2] + dz)


def outward(p, delta):
    x, y, z = p
    a = delta / max(0.1, hypot(x, y))
    return x * (1 + a), y * (1 + a), z


def top_row(n):
    return [(0, i) for i in range(n + 1)]


def sweep_counts(o):
    return max(48, 4 * ceil(o["pleats"] * 0.66))


def sweep(d, o, join=None):
    """Front/back gores for dresses and skirts, left/right gores for open cloaks."""
    cape = o["type"] == "cape"
    length = o["length"] - (o["torso"] if join else 0)
    waist = waistline(o)
    if o["hem"] < waist + 8:
        raise ValueError("圆弧裁片的下摆至少要比腰口多 8 cm，直筒或收口款使用直裁片")
    count = sweep_counts(o)
    rows = max(22, ceil(length / 2.6))
    for layer in range(o["layers"]):
        w = waist - 5.0 * layer
        L = length + (3.4 if not cape else -3) * layer
        total = o["hem"] * (1 - 0.065 * layer)
        pleats = o["pleats"]

        def point(side, u, t, *, w=w, total=total, pleats=pleats, L=L):
            # u runs left to right for front and back. Cape halves meet at the back.
            if cape:
                a = (0.055 + 0.16 * t) * (1 - u) + pi * u
                sx, sy = side * sin(a), -cos(a)
                ambit = w + (total - w) * t**0.78
                ratio = 0.75 - 0.16 * sin(pi * t)
                rx, ry = axes(ambit, ratio)
                rx += 5.5 * sin(pi * t) ** 0.65 * (1 - t) ** 4
                q = a
            else:
                q = (u - 0.5) * pi
                sx, sy = sin(q), side * cos(q)
                rx, ry = axes(w + (total - w) * t**0.95, 0.77 + 0.15 * t)
            # Optional *cut* pleats only. Smooth by default. Each repeat has a
            # geometrically folded ridge and consumes a share of the added fullness.
            fold = 0.0
            if pleats:
                angle = q if cape or side < 0 else pi - q
                phase = (angle * pleats / (2 * pi)) % 1.0
                allowance = min(total * 0.17, (total - w) * 0.24) / pleats
                fold = (4 * abs(phase - 0.5) - 1) * allowance * t
            back = ((sy + 1) * 0.5) ** 2 * o["back_drop"]
            z = -(L + back) * t
            if cape:
                z += o["torso"] + 1.5 - 1.1 * (1 - u) ** 3 * (1 - t)
            return (sx * (rx + fold), sy * (ry + fold), z)

        # Use the same discretisation for both sides of a seam. Close each layer independently.
        ids = []
        for side in (-1, 1):
            label = ("左披片" if side < 0 else "右披片") if cape else ("前裙" if side < 0 else "后裙")
            label = ("外层" if not layer else f"里层 {layer}") + " · " + label
            xyz, flat = [], []
            slant = hypot(L, (total - w) / (2 * pi))
            theta = (total - w) / slant
            for j in range(rows + 1):
                t = j / rows
                xyz.append([point(side, i / count, t) for i in range(count + 1)])
                line = []
                for i, (_, _, z) in enumerate(xyz[-1]):
                    u = i / count
                    back = (1 - cos(pi * u)) * 0.5 if cape else (0.5 + 0.5 * side * cos(pi * (u - 0.5)))
                    dr = o["back_drop"] * back * back
                    a = (u - 0.5) * theta / 2
                    r = w / theta + (slant + dr) * t
                    line.append((r * sin(a), r * cos(a) - w / theta))
                flat.append(line)
            mat = "main" if layer == 0 else "lining"
            idx = d.panel(label, xyz, flat, mat, pins=top_row(count), layer=layer)
            ids.append(idx)
            if not layer and join:
                d.sew("腰节 · " + label, join[int(side > 0)], "bottom", idx, "top")
            if not layer and o["band"] > 0:
                band = min(0.23, o["band"] / L)
                stripe_rows = max(1, round(band * rows))
                band = stripe_rows / rows

                def strips(b, xyz=xyz):
                    return [outward(sample(xyz, (1 - b) * rows, i), 0.145) for i in range(count + 1)]

                d.zone(idx, "contrast", rows=(1 - band, 1))
                d.curve(label + " · 镶边", [outward(q, 0.042) for q in strips(band)], 0.105, "trim")
                d.curve(label + " · 卷边", [outward(q, 0.042) for q in strips(0.002)], 0.085, "trim")
                if band * L > 0.95:
                    d.curve(
                        label + " · 明线",
                        [outward(q, 0.04) for q in strips(band * 0.74)],
                        0.048,
                        "thread",
                    )
            if cape and not layer:
                for i, rad, mat in [(0, 0.135, "trim"), (0.86, 0.07, "contrast")]:
                    d.curve(
                        "披风前沿",
                        [outward(sample(xyz, j, i), 0.14) for j in range(rows + 1)],
                        rad,
                        mat,
                    )
                for k in range(2):
                    v = rows * (0.046 + 0.085 * k)
                    x, y, z = sample(xyz, v, 1.35)
                    d.button("搭扣", (x, y - 0.39, z), (0, -1, 0), 0.72, 0.27)
                    d.curve(
                        "对襟袢",
                        [(x * t / 9, y - 0.34, z - 0.22 * (1 - t / 9) ** 2) for t in range(10)],
                        0.18,
                        "trim",
                    )
            if not layer and not join:
                height = 4 if cape else 3.8
                top = xyz[0]
                rim = [
                    [
                        (x * (1 - 0.035 * j / 4), y * (1 - 0.035 * j / 4), z + height * j / 4)
                        for x, y, z in top
                    ]
                    for j in range(5)
                ]
                band_id = d.panel(
                    "领座 · " + label if cape else "腰头 · " + label,
                    rim,
                    [
                        [(w * 0.5 * i / count, j * height / 4) for i in range(count + 1)]
                        for j in range(5)
                    ],
                    "main",
                    pins=top_row(count) + [(4, i) for i in range(count + 1)],
                )
                d.sew(label + " · 上口", idx, "top", band_id, "top")
                if side < 0:
                    first_band = band_id
                else:
                    for edge in ["right"] if cape else ["left", "right"]:
                        d.sew("领座后缝" if cape else "腰头侧缝", first_band, edge, band_id, edge)
                for row in (0, -1):
                    d.curve(
                        "腰口包边" if not cape else "领座嵌线",
                        [outward(p, 0.08) for p in rim[row]],
                        0.10,
                        "trim",
                    )
        for edge in ["right"] if cape else ["left", "right"]:
            d.sew(
                "披风后缝" if cape else ("左侧缝" if edge == "left" else "右侧缝"),
                ids[0],
                edge,
                ids[1],
                edge,
            )
    # Inner proxy follows the innermost silhouette with space for settling.
    rings = []
    for j in range(17):
        t = j / 16
        ring = []
        for k in range(64):
            x, y, z = point(-1 if k < 32 else 1, k / 32 if k <= 32 else (64 - k) / 32, t)
            shrink = (1.1 + min(7.3, L * 0.09) * t) if not cape else (1.55 + L * 0.07 * t)
            ring.append(outward((x, y, z), -min(0.45 * hypot(x, y), shrink)))
        # XY winding seen from above determines the outside normal.
        if sum(a[0] * b[1] - a[1] * b[0] for a, b in zip(ring, ring[1:] + ring[:1])) < 0:
            ring.reverse()
        rings.append(ring)
    d.support("肩部支撑" if cape else "裙撑", rings)


def assemble(spec, custom=None):
    all_parts = Draft()
    for piece in spec["pieces"]:
        sub = Draft()
        o = {**spec["measurements"], **piece}
        kind = o["type"]
        if kind == "custom":
            if not custom:
                raise ValueError("custom 需要本次设计的 --builder 脚本")
            custom(sub, dict(spec["measurements"]), o["params"])
        elif kind in ("skirt", "cape"):
            sweep(sub, o)
        elif kind in ("top", "dress", "jacket"):
            from upper import upper

            ids = upper(sub, o)
            if kind == "dress":
                sweep(sub, o, ids)
        elif kind == "trousers":
            from trousers import trousers

            trousers(sub, o)
        shift = piece["offset"]
        remap = piece["colors"]

        def translate(table, shift=shift):
            return [[move(p, *shift) for p in row] for row in table]

        offset = len(all_parts.panels)
        for p in sub.panels:
            all_parts.panel(
                p.name,
                translate(p.xyz),
                p.xy,
                remap.get(p.material, p.material),
                pins=p.pins,
                layer=p.layer,
            )
        for s in sub.seams:
            all_parts.sew(s.name, offset + s.a, s.edge_a, offset + s.b, s.edge_b)
        for z in sub.zones:
            all_parts.zone(
                offset + z["panel"], remap.get(z["material"], z["material"]), z["rows"], z["cols"]
            )
        for typ, name, pts, mat, args in sub.details:
            xyz = translate(pts) if typ == "patch" else [move(p, *shift) for p in pts]
            all_parts.details.append((typ, name, xyz, remap.get(mat, mat), args))
        for label, table in sub.supports:
            all_parts.support(label, translate(table))
        for pt, base in sub.anchors.items():
            all_parts.carry(move(pt, *shift), move(base, *shift))
    for z in spec.get("zones", []):
        all_parts.zone(int(z["panel"][1:]) - 1, z["material"], z["rows"], z["cols"])
    all_parts.validate(spec["palette"])
    return all_parts
