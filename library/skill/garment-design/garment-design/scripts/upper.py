"""Body block, shaped armholes, cut-in sleeves, collars and trim."""

import itertools
from math import asin, atan2, cos, dist, hypot, pi, sin, sqrt

from draft import mix, sample
from shapes import axes, move, outward, sweep_counts, waistline


def smooth(t):
    t = max(0, min(1, t))
    return t * t * (3 - 2 * t)


def upper(d, o):
    dress = o["type"] == "dress"
    style = o["neck_style"]
    coat = o["type"] == "jacket"
    L = o["torso"] if dress else o["length"]
    neck_half = o["neck"] * 0.198 + (1.1 if style in ("crew", "v", "sailor") else 0.55)
    shoulder = o["shoulder"] * 0.5 + o["ease"] * 0.073
    if shoulder < neck_half + 3:
        raise ValueError("肩宽与领围不匹配，请按目标体型重算")
    depth = min(o["torso"] * 0.55, L - 2.5, o["chest"] * 0.19 + 3.6 + o["ease"] * 0.10)
    slope = min(shoulder * 0.16, depth * 0.2)
    chest = o["chest"] + o["ease"]
    waist = (
        waistline(o)
        if dress
        else o["waist"] + o["ease"] + max(0, o["chest"] - o["waist"]) * (1 - o["shape"])
    )
    hip = max(o["hip"] + o["ease"], waist + 3)
    if coat:
        waist += 3
        hip += 2
    cap = min(depth * 0.42, o["chest"] * 0.066 + 1.28 + o["ease"] * 0.04)
    n = sweep_counts(o) if dress else 56
    q = n // 4
    k = 12
    h = k + max(12, round((L - depth) / 1.65))

    def size(drop):
        if drop <= o["torso"]:
            return chest + (waist - chest) * smooth((drop - depth) / (o["torso"] - depth))
        return (
            waist
            + (hip - waist) * smooth((drop - o["torso"]) / 19)
            + max(0, drop - o["torso"] - 14) * 0.33
        )

    def start(i, side):
        u = (i - n / 2) / q
        if abs(u) > 1:
            t = abs(u) - 1
            return (
                (1 if u > 0 else -1) * (neck_half + t * (shoulder - neck_half)),
                0,
                -slope * t**1.35,
            )
        a = u * pi / 2
        vneck = side < 0 and style in ("v", "sailor")
        # Densify the shoulder corner where the opening turns into the neck.
        v = sin(a)
        c = 1 - abs(v) if vneck else cos(v * pi / 2)
        dip = (
            (min(depth * 0.71, 15) if vneck else (5.1 if style in ("shirt", "stand") else 8.5))
            if side < 0
            else 2.15
        )
        x = neck_half * (v if vneck else sin(v * pi / 2))
        rx, ry = axes(chest)
        # The cut edge follows the chest cross-section at the actual neck depth.
        y = ry * sqrt(max(0, 1 - (x / rx) ** 2)) * sqrt(max(0, 1 - (1 - dip * c / depth) ** 3))
        return (x, side * y, -dip * c)

    def torso_point(i, j, side):
        angle = (i / n - 0.5) * pi
        s, c = sin(angle), cos(angle)
        x0, y0, z0 = start(i, side)
        if j <= k:
            t = (j / k) ** 1.43
            rx, ry = axes(chest)
            edge = abs(s) ** 6
            blend = t * (1 - edge) + 0.5 * (1 - cos(pi * t)) * edge
            x = (1 - t) * x0 + s * (t * rx - (1.45 if side < 0 else 1.1) * sin(t * pi) ** 2)
            shoulder_arc = (1 - t) ** 2.85
            y = side * sqrt(
                shoulder_arc * y0 * y0
                + (1 - shoulder_arc) * (ry * c) ** 2
                + (s * cap * sin(t * pi)) ** 2
            )
            z = z0 * (1 - blend) - depth * blend
        else:
            t = (j - k) / (h - k)
            drop = depth + (L - depth) * t
            rx, ry = axes(size(drop))
            x, y, z = s * rx, side * c * ry, -drop
        return x, y, z + o["torso"]

    ids = []
    for side in (-1, 1):
        points = [[torso_point(i, j, side) for i in range(n + 1)] for j in range(h + 1)]
        flat = []
        for j, row in enumerate(points):
            coords = []
            for i, (x, y, z) in enumerate(row):
                frac = i / n - 0.5
                if j <= k:
                    weight = j / k
                    xf = (1 - weight) * start(i, side)[0] + weight * frac * chest * 0.5
                    xf -= frac * min(depth * 0.39, shoulder * 0.48) * sin(pi * weight) ** 1.3
                else:
                    xf = frac * size(depth + (L - depth) * (j - k) / (h - k)) * 0.5
                coords.append((xf, o["torso"] - z))
            flat.append(coords)
        ids.append(
            d.panel("前身" if side < 0 else "后身", points, flat, pins=[(0, i) for i in range(n + 1)])
        )
    a, b = ids
    front, back = d.panels[a].xyz, d.panels[b].xyz
    support = []
    for row in front[8:]:
        rx = abs(row[0][0]) * 0.87
        ry = abs(row[n // 2][1]) * 0.855
        support.append([(rx * sin(j * pi / 24), -ry * cos(j * pi / 24), row[0][2]) for j in range(48)])
    d.support("躯干支撑", support)
    for direction in (-1, 1):
        label = "左" if direction < 0 else "右"
        col = 0 if direction < 0 else n
        shoulder_line = [(0, i if direction < 0 else n - i) for i in range(q + 1)]
        side_line = [(j, col) for j in range(k, h + 1)]
        d.sew(label + "肩", a, shoulder_line, b, shoulder_line)
        d.sew(label + "侧缝", a, side_line, b, side_line)
        d.curve(
            label + "肩线", [move(front[j][i], dz=0.052) for j, i in shoulder_line], 0.052, "thread"
        )
        edge = [(j, col) for j in range(k + 1)]
        arm = [back[j][col] for j in range(k, 0, -1)] + [front[j][col] for j in range(k + 1)]
        if o["sleeve"] > 0:
            _sleeve(
                d, o, arm, k, edge, a, b, direction, label, depth, slope, cap, axes(max(chest, hip))[0]
            )
        else:
            d.curve(label + "袖窿", arm, 0.29, "trim", True)
    _finish_neck(d, style, n, q, k, front, back, o)
    _finish_front(d, o, front, n, k, h)
    if not dress:
        for table in (front, back):
            d.curve(
                "下摆双明线",
                [outward(sample(table, h - 0.44, i), 0.09) for i in range(n + 1)],
                0.062,
                "thread",
            )
            d.curve("下摆卷边", [outward(p, 0.04) for p in table[-1]], 0.114, "main")
    else:
        for pid, table in zip(ids, (front, back)):
            d.zone(pid, "trim", rows=((h - 2) / h, 1))
            d.curve("腰带嵌线", [outward(p, 0.075) for p in table[-3]], 0.084, "trim")
    return ids


def _sleeve(d, o, arm, k, edge, a, b, sign, title, depth, slope, cap, body_half):
    length = o["sleeve"]
    long = length > 37
    radius = cap * (0.715 if long else 0.955)
    tip_x = abs(arm[k][0])
    arc = atan2(2 * radius, length)
    target = max(1.0, body_half + 0.4 - tip_x)
    angle = max(0.385 if long else 0.65, arc + asin(min(0.76, target / hypot(length, 2 * radius))))
    angle = min(1.42, angle)
    s, c = sin(angle), cos(angle)
    cuff = (sign * (tip_x + length * s - radius * c), 0, arm[k][2] - length * c - radius * s)
    # A cap sleeve can be shorter at the underarm than the outward bow
    # of a regular sleeve. Bound that bow by the remaining seam length
    # so its tangent cannot reverse direction next to the cuff.
    underarm = move(cuff, -sign * c * radius, 0, -radius * s)
    sweep = min(cap, dist(underarm, arm[0]) / 0.80)
    rows = max(15, round(length / 1.55))
    # Fit the cap to the *planar* armhole as well as matching vertices in 3D.
    armhole = [d.panels[a].xy[j][i] for j, i in edge]
    target = sum(dist(p, q) for p, q in itertools.pairwise(armhole))
    cap_height = min(length * 0.66, (depth - slope) * 0.62, target * 0.69)
    heights = [cap_height * (1 - cos(pi * j / k)) * 0.5 for j in range(k + 1)]
    lo, hi = 0.0, target
    for _ in range(32):
        half = (lo + hi) * 0.5
        if sum(hypot(half / k, h2 - h1) for h1, h2 in itertools.pairwise(heights)) < target:
            lo = half
        else:
            hi = half
    pts, flat = [], []
    for j in range(rows + 1):
        t = j / rows
        xyz, xy = [], []
        for i, p in enumerate(arm):
            theta = (i / k - 1) * pi
            end = move(
                cuff, sign * c * radius * cos(theta), -radius * sin(theta), radius * s * cos(theta)
            )
            x, y, z = mix(p, end, t)
            # Clearance at the underarm and an anatomical elbow sweep, no baked folds.
            x += sign * ((1 - t) * min(1.0, t * 9) * sweep * 0.12 + t * (1 - t) * sweep * 0.46)
            y -= 4 * t * (1 - t) * length * 0.013
            xyz.append((x, y, z))
            height = heights[abs(i - k)]
            xy.append(
                ((i / k - 1) * (half * (1 - t) + pi * radius * t), height + (length - height) * t)
            )
        pts.append(xyz)
        flat.append(xy)
    ident = d.panel(title + "袖", pts, flat, pins=[(0, i) for i in range(0, 2 * k + 1, 2)])
    d.sew(title + "袖后山", b, edge, ident, [(0, j) for j in range(k, -1, -1)])
    d.sew(title + "袖前山", a, edge, ident, [(0, j) for j in range(k, 2 * k + 1)])
    d.sew(title + "袖底", ident, "left", ident, "right")
    width = max(1, round(rows * min(0.23, (4.5 if long else 2.65) / length)))

    def ring(offset):
        r = rows - width * offset
        return [
            move(
                sample(pts, r, i),
                sign * 0.155 * c * cos((i / k - 1) * pi),
                -0.155 * sin((i / k - 1) * pi),
                0.155 * s * cos((i / k - 1) * pi),
            )
            for i in range(2 * k + 1)
        ]

    d.zone(ident, "contrast", rows=((rows - width) / rows, 1))
    for t in (0, 1):
        d.curve(title + "袖口嵌条", ring(t), 0.114, "trim", True)
    if long:
        center = ring(0.5)[k // 2]
        d.button(title + "袖扣", move(center, dy=0.21), (0, 1, 0), 0.61, 0.34)
    else:
        d.curve(title + "袖口明线", ring(0.7), 0.052, "thread", True)


def _finish_neck(d, style, n, q, k, front, back, o):
    neckline = front[0][q : 3 * q + 1] + list(reversed(back[0][q + 1 : 3 * q]))
    if style in ("stand", "shirt"):
        height = 4.3 if style == "stand" else 2.55
        for t in (front, back):
            pts = [
                [
                    (x * (1 - j * 0.014), y * (1 - j * 0.014), z + height * j / 5)
                    for x, y, z in t[0][q : 3 * q + 1]
                ]
                for j in range(6)
            ]
            for row in pts[1:]:
                for detail, base in zip(row, pts[0]):
                    d.carry(detail, base)
            d.patch("立领", pts, "contrast")
            d.curve("领口嵌条", pts[-1], 0.132, "trim")
            d.curve("领下线", pts[0], 0.13, "contrast")
    else:
        d.curve("领口包条", neckline, 0.365 if style != "sailor" else 0.20, "trim", True)
    if style in ("crew", "v"):
        for t in (front, back):
            rib = [
                [outward(sample(t, j * 0.115, i), 0.086) for i in range(q, 3 * q + 1)] for j in range(6)
            ]
            d.patch("领口罗纹", rib, "contrast")
            d.curve("领缘明线", rib[-1], 0.076, "trim")
    if style not in ("shirt", "sailor"):
        return
    sailor = style == "sailor"
    for direction in (-1, 1):
        patch = []
        for j in range(19):
            t = j / 18
            narrow = n * 0.012
            outer = n * 0.427 if sailor else n * 0.375
            reach = q * (1 - t) + narrow * t
            row = []
            for i in range(11):
                v = i / 10
                col = n * 0.5 + direction * (
                    reach
                    + (outer - q) * (1 - 0.60 * t) * v
                    + (n * (0.054 if sailor else 0.114)) * t * v
                )
                depth = k * (0.70 if sailor else 0.52) * t * v
                r = depth + (0.03 if sailor else 0)
                p = sample(front, r, col)
                row.append(
                    move(p, dy=-(0.15 + v * 0.34 + t * 0.16), dz=(1 - t) * 0.18 + 0.22 * (1 - v))
                )
            patch.append(row)
        d.patch("前翻领", patch, "contrast")
        d.curve("翻领滚条", [row[-1] for row in patch] + list(reversed(patch[-1][:-1])), 0.094, "trim")
        if sailor:
            d.curve("水手领明线", [move(row[-3], dy=-0.065) for row in patch], 0.063, "trim")
    if sailor:
        # A broad back flap spans the two shoulders.
        flap = [
            [
                move(
                    sample(back, (j / 14) * k * 0.84, n * (0.073 + 0.854 * i / 32)),
                    dy=0.27 + 0.012 * j,
                    dz=0.15,
                )
                for i in range(33)
            ]
            for j in range(15)
        ]
        d.patch("水手领后片", flap, "contrast")
        for v in (0, 1):
            path = (
                [r[v] for r in flap[: -v or None]]
                + flap[-1 - v][v + 1 : 32 - v]
                + [r[-1 - v] for r in reversed(flap[: -v or None])]
            )
            d.curve("后领饰边", [move(p, dy=0.082) for p in path], 0.106 if not v else 0.061, "trim")
        for sign in (-1, 1):
            tail = [
                [
                    move(
                        sample(front, 1 + j * 0.64, n / 2 + sign * (0.24 + 1.95 * i / 6 + j * 0.062)),
                        dy=-0.75 - 0.15 * sin(i * pi / 6),
                        dz=-0.1 * i,
                    )
                    for i in range(7)
                ]
                for j in range(14)
            ]
            d.patch("领巾垂片", tail, "trim")
        d.button("领结", move(front[1][n // 2], dy=-1.1), (0, -1, 0), 1.64, 0.86, "metal")


def _finish_front(d, o, front, n, k, h):
    center = n / 2
    closure = o["closure"]
    if closure != "none":
        zippered = closure == "zip"
        width = n * (0.009 if zippered else 0.019)
        last = h - (3 if o["type"] == "dress" else 0)

        def line(c, off=0.16):
            return [move(sample(front, j, c), dy=-off) for j in range(last + 1)]

        placket = [
            [move(sample(front, j, center + t * width / 2), dy=-0.128) for t in range(-2, 3)]
            for j in range(last + 1)
        ]
        d.patch("门襟", placket, "main")
        for t in (-1, 1):
            d.curve("门襟线", line(center + width * t), 0.062, "thread")
        if zippered:
            d.curve("拉链", line(center, 0.235), 0.17, "metal")
            d.curve(
                "拉头",
                [
                    move(sample(front, 1, center), dy=-0.35),
                    move(sample(front, 1, center), dy=-0.75, dz=-2.5),
                ],
                0.25,
                "metal",
            )
        else:
            count = max(4, round((front[0][0][2] - front[last][0][2]) / 8.2))
            for i in range(count):
                row = 1.25 + (last - 3) * i / (count - 1)
                for at in (-0.09 * n, 0.09 * n) if closure == "double" else (0,):
                    p = move(sample(front, row, center + at), dy=-0.39)
                    d.button("门襟扣", p, (0, -1, 0), 0.84 if closure == "double" else 0.62, 0.34)
    if o["pocket"] == "none":
        return
    patch = o["pocket"] == "patch"
    j0 = max(k - 0.25, h - 10) if patch else k - 0.95
    j1 = min(h - 1, j0 + 7)
    for sign in (-1, 1) if patch else (1,):
        pocket = []
        for j in range(9):
            row = []
            for i in range(13):
                u, t = i / 12, j / 8
                shift = (0.062 + 0.168 * u) if patch else (0.041 + 0.141 * u)
                corner = 0.83 * max(0, (abs(u - 0.5) - 0.31) / 0.19) * t**7
                p = sample(front, j0 + t * (j1 - j0) - corner, center + sign * n * shift)
                row.append(outward(p, 0.26 + 0.41 * sin(pi * u) * sin(pi * t)))
            pocket.append(row)
        d.patch("外贴袋", pocket, "main")
        d.curve(
            "贴袋明线",
            [
                outward(p, 0.068)
                for p in ([r[0] for r in pocket] + pocket[-1][1:-1] + [r[-1] for r in reversed(pocket)])
            ],
            0.065,
            "thread",
        )
        d.curve("袋口贴条", pocket[0], 0.155, "trim")
        if patch:
            flap = [[outward(p, 0.275) for p in row] for row in pocket[:3]]
            d.patch("袋盖", flap, "contrast")
            d.button("袋盖扣", outward(flap[1][6], 0.23), (0, -1, 0), 0.57, 0.27)
