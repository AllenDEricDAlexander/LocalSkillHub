"""数字样衣的裁片、接缝与表面辅料。单位 cm，正面相机在 -Y 方向。"""

import itertools
from dataclasses import dataclass
from math import dist, isfinite, sqrt
from numbers import Real


def point(p, n):
    if len(p) != n or not all(isinstance(x, Real) and isfinite(x) for x in p):
        raise ValueError(f"需要 {n} 个有限坐标，收到 {p!r}")
    return tuple(map(float, p))


def grid(rows, dim):
    rows = [[point(p, dim) for p in row] for row in rows]
    if len(rows) < 2 or len(rows[0]) < 2 or any(len(r) != len(rows[0]) for r in rows):
        raise ValueError("曲面需要至少 2×2 的矩形采样表")
    return rows


def mix(a, b, t):
    return tuple(x + t * (y - x) for x, y in zip(a, b, strict=True))


def sample(table, row, col):
    """双线性插值。坐标是浮点行、列索引。"""
    h, w = len(table), len(table[0])
    if not (0 <= row <= h - 1 and 0 <= col <= w - 1):
        raise ValueError(f"超出裁片范围 {(row, col)} / {(h, w)}")
    j, i = min(int(row), h - 2), min(int(col), w - 2)
    return mix(
        mix(table[j][i], table[j][i + 1], col - i),
        mix(table[j + 1][i], table[j + 1][i + 1], col - i),
        row - j,
    )


@dataclass
class Panel:
    name: str
    xyz: list
    xy: list
    material: str
    pins: list
    layer: int

    def index(self, rc):
        r, c = rc
        nr, nc = len(self.xyz), len(self.xyz[0])
        if not all(isinstance(x, int) for x in rc) or not (-nr <= r < nr and -nc <= c < nc):
            raise ValueError(f"{self.name} 上不存在顶点 {rc}")
        return r % nr, c % nc

    def edge(self, key):
        h, w = len(self.xyz), len(self.xyz[0])
        if isinstance(key, str):
            if key not in ("left", "right", "top", "bottom"):
                raise ValueError(f"{self.name} 未知边 {key}")
            if key in ("left", "right"):
                return [(j, 0 if key == "left" else w - 1) for j in range(h)]
            return [(0 if key == "top" else h - 1, i) for i in range(w)]
        idx = [self.index(p) for p in key]
        if len(idx) < 2:
            raise ValueError(f"{self.name} 缝边至少要有两个采样点")
        for (r, c), (s, d) in itertools.pairwise(idx):
            if abs(r - s) + abs(c - d) != 1 or not (
                (r == s and r in (0, h - 1)) or (c == d and c in (0, w - 1))
            ):
                raise ValueError(f"{self.name} 缝线须沿连续边界布置")
        return idx


@dataclass
class Seam:
    name: str
    a: int
    edge_a: list
    b: int
    edge_b: list


class Draft:
    def __init__(self):
        self.panels, self.seams, self.details, self.supports = [], [], [], []
        self.anchors = {}
        self.zones = []
        self._used = set()

    def zone(self, panel, material, rows=(0, 1), cols=(0, 1)):
        """Assign the original cloth faces in a parametric range to a material."""
        if not 0 <= panel < len(self.panels):
            raise ValueError(f"没有裁片 {panel + 1}")
        if not all(len(a) == 2 and 0 <= a[0] < a[1] <= 1 for a in (rows, cols)):
            raise ValueError("面料分区的 rows/cols 须为 0 到 1 的递增区间")
        self.zones.append(
            {"panel": panel, "material": material, "rows": list(rows), "cols": list(cols)}
        )

    def carry(self, detail_point, anchor):
        """Translate a stiff detail relative to a specific underlying cloth point."""
        self.anchors[point(detail_point, 3)] = point(anchor, 3)

    def panel(self, name, xyz, xy, material="main", *, pins=(), layer=0):
        p = Panel(name, grid(xyz, 3), grid(xy, 2), material, [], int(layer))
        if len(p.xyz) != len(p.xy) or len(p.xyz[0]) != len(p.xy[0]):
            raise ValueError(f"{name} 的二维和三维采样数量不同")
        p.pins = [p.index(v) for v in pins]
        self.panels.append(p)
        return len(self.panels) - 1

    def sew(self, name, a, edge1, b, edge2):
        if not (0 <= a < len(self.panels) and 0 <= b < len(self.panels)):
            raise ValueError(f"{name} 引用了不存在的裁片")
        one, two = self.panels[a].edge(edge1), self.panels[b].edge(edge2)
        if len(one) != len(two):
            raise ValueError(f"{name} 两侧采样数量不同，须先匹配刀口并按弧长重采样")
        used = set()
        for pid, chain in ((a, one), (b, two)):
            for start, end in itertools.pairwise(chain):
                k = (pid, *sorted((start, end)))
                if k in self._used or k in used:
                    raise ValueError(f"{name} 试图重复缝合已经占用的边")
                used.add(k)
        self._used.update(used)
        self.seams.append(Seam(name, a, one, b, two))

    def patch(self, name, xyz, material="contrast"):
        self.details.append(("patch", name, grid(xyz, 3), material, ()))

    def curve(self, name, points, radius, material="trim", closed=False):
        pts = [point(p, 3) for p in points]
        pts = [p for i, p in enumerate(pts) if i == 0 or dist(p, pts[i - 1]) > 1e-6]
        if closed and len(pts) > 1 and dist(pts[0], pts[-1]) < 1e-6:
            pts.pop()
        if len(pts) < 2 + bool(closed) or not (isfinite(radius) and radius > 0):
            raise ValueError(f"{name} 曲线缺少有效点或半径")
        self.details.append(("curve", name, pts, material, (radius, closed)))

    def button(self, name, center, normal, radius, thickness, material="metal"):
        normal = point(normal, 3)
        if not (
            0 < radius < float("inf")
            and 0 < thickness < float("inf")
            and sqrt(sum(x * x for x in normal)) > 1e-7
        ):
            raise ValueError(f"{name} 扣件缺少有效尺寸或法向")
        self.details.append(("button", name, [point(center, 3)], material, (normal, radius, thickness)))

    def support(self, name, xyz):
        """环形碰撞面。每行绕 Z 轴按逆时针，无重复端点，从上向下。"""
        self.supports.append((name, grid(xyz, 3)))

    def validate(self, palette):
        if not self.panels:
            raise ValueError("设计没有生成裁片")
        for key in (
            [p.material for p in self.panels]
            + [t[3] for t in self.details]
            + [z["material"] for z in self.zones]
        ):
            if key not in palette:
                raise ValueError(f"未声明面料颜色 {key}")
        for p in self.panels:
            for j, row in enumerate(p.xy[:-1]):
                for i, a in enumerate(row[:-1]):
                    b, c, e = row[i + 1], p.xy[j + 1][i + 1], p.xy[j + 1][i]
                    area2 = (a[0] - c[0]) * (b[1] - e[1]) - (a[1] - c[1]) * (b[0] - e[0])
                    if abs(area2) < 1e-9:
                        raise ValueError(f"{p.name} 平面网格在 {j},{i} 退化")
        for s in self.seams:
            if any((s.a, i) == (s.b, j) for i, j in zip(s.edge_a, s.edge_b)):
                raise ValueError(f"{s.name} 不能把一个顶点缝到自身")
