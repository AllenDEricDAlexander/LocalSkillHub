"""Render the flat pattern reference and a matching seam construction index."""

import itertools
import json
import math
import re
import unicodedata
from pathlib import Path
from xml.sax.saxutils import escape

INK = "#20364a"
MUTED = "#5d6a72"
PAPER = "#fffdf7"
BACKGROUND = "#f3efe6"
RULE = "#d5cfc1"
SEAM_COLORS = (
    "#176a80",
    "#a45537",
    "#4a7056",
    "#785b96",
    "#946c23",
    "#366097",
    "#a44266",
    "#586e36",
    "#715849",
    "#2a7971",
)
FONT = "-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif"
SCALE = 6.0  # SVG viewBox units per centimetre, shared by all pieces


def _number(value):
    return f"{value:.3f}".rstrip("0").rstrip(".") or "0"


def _ref(prefix, index):
    return f"{prefix}{index + 1:02d}"


def _point(values):
    return [float(value) for value in values]


def _length(points):
    return round(sum(math.dist(first, second) for first, second in itertools.pairwise(points)), 6)


def _outline_indices(rows, columns):
    return (
        [(0, c) for c in range(columns)]
        + [(r, columns - 1) for r in range(1, rows)]
        + [(rows - 1, c) for c in range(columns - 2, -1, -1)]
        + [(r, 0) for r in range(rows - 2, 0, -1)]
    )


def _grid_record(panel, index):
    row, column = index
    if not (0 <= row < len(panel.xy) and 0 <= column < len(panel.xy[row])):
        raise ValueError(f"Grid index {index} is outside panel {panel.name!r}")
    return {
        "index": [int(row), int(column)],
        "xy_cm": _point(panel.xy[row][column]),
        "xyz_cm": _point(panel.xyz[row][column]),
    }


def _panel_record(panel, index):
    rows, columns = len(panel.xy), len(panel.xy[0])
    outline = [_grid_record(panel, location) for location in _outline_indices(rows, columns)]
    points = [location["xy_cm"] for location in outline]
    xs, ys = zip(*points)
    closed = points + points[:1]
    area = (
        abs(
            sum(
                first[0] * second[1] - second[0] * first[1]
                for first, second in itertools.pairwise(closed)
            )
        )
        / 2
    )
    return {
        "id": index,
        "ref": _ref("P", index),
        "name": panel.name,
        "material": panel.material,
        "layer": panel.layer,
        "grid_shape": [rows, columns],
        "bounds_xy_cm": {"min": [min(xs), min(ys)], "max": [max(xs), max(ys)]},
        "width_cm": round(max(xs) - min(xs), 6),
        "height_cm": round(max(ys) - min(ys), 6),
        "perimeter_cm": _length(closed),
        "outline_area_cm2": round(area, 6),
        "outline_closed": True,
        "outline": outline,
        "pins": [_grid_record(panel, location) for location in panel.pins],
    }


def _seam_side(panels, panel_id, edge, side):
    if panel_id < 0 or panel_id >= len(panels):
        raise ValueError(f"Seam references missing panel {panel_id}")
    points = [_grid_record(panels[panel_id], index) for index in edge]
    if not points:
        raise ValueError(f"Empty seam edge on panel {panel_id}")
    return {
        "side": side,
        "panel_id": panel_id,
        "panel_ref": _ref("P", panel_id),
        "indices": [point["index"] for point in points],
        "edge_xy_cm": [point["xy_cm"] for point in points],
        "edge_xyz_cm": [point["xyz_cm"] for point in points],
        "arc_length_cm": _length([point["xy_cm"] for point in points]),
        "arc_length_3d_cm": _length([point["xyz_cm"] for point in points]),
        "direction": {
            "start_index": points[0]["index"],
            "end_index": points[-1]["index"],
            "order": "first_to_last",
        },
    }


def _seam_record(panels, seam, index):
    if len(seam.edge_a) != len(seam.edge_b):
        raise ValueError(f"Seam {seam.name!r} must have equally many A/B indices")
    a = _seam_side(panels, seam.a, seam.edge_a, "A")
    b = _seam_side(panels, seam.b, seam.edge_b, "B")
    delta = round(a["arc_length_cm"] - b["arc_length_cm"], 6)
    return {
        "id": index,
        "ref": _ref("S", index),
        "name": seam.name,
        "a": a,
        "b": b,
        "point_count": len(a["indices"]),
        "correspondence": "a.indices[i] matches b.indices[i] in the supplied order",
        "length_difference_cm": abs(delta),
        "signed_length_difference_a_minus_b_cm": delta,
        "length_difference_3d_cm": round(abs(a["arc_length_3d_cm"] - b["arc_length_3d_cm"]), 6),
    }


def _xml(value):
    # XML 1.0 permits only these Unicode ranges, including in element text.
    valid = "".join(
        character
        for character in str(value)
        if (
            ord(character) in (9, 10, 13)
            or 0x20 <= ord(character) <= 0xD7FF
            or 0xE000 <= ord(character) <= 0xFFFD
            or 0x10000 <= ord(character) <= 0x10FFFF
        )
    )
    return escape(valid)


def _text_width(value, size):
    return sum(
        size if unicodedata.east_asian_width(character) in ("W", "F") else size * 0.59
        for character in str(value)
        if not unicodedata.combining(character)
    )


def _wrap(value, width, size):
    lines = []
    for paragraph in str(value).splitlines() or [""]:
        line = ""
        for character in paragraph:
            if line and _text_width(line + character, size) > width:
                lines.append(line.rstrip())
                line = ""
            if character != " " or line:
                line += character
        lines.append(line.rstrip())
    return lines


class _Drawing:
    def __init__(self):
        self.parts = []

    def add(self, markup):
        self.parts.append(markup)

    def rect(self, x, y, w, h, fill, stroke="none", radius=0, stroke_width=1):
        self.add(
            f'<rect x="{_number(x)}" y="{_number(y)}" width="{_number(w)}" '
            f'height="{_number(h)}" rx="{_number(radius)}" fill="{fill}" '
            f'stroke="{stroke}" stroke-width="{stroke_width}"/>'
        )

    def text(self, x, y, value, size=14, fill=INK, weight=400, anchor="start"):
        self.add(
            f'<text x="{_number(x)}" y="{_number(y)}" font-size="{size}" '
            f'fill="{fill}" font-weight="{weight}" text-anchor="{anchor}">{_xml(value)}</text>'
        )

    def lines(self, x, y, values, size=14, step=20, fill=INK, weight=400):
        for index, value in enumerate(values):
            self.text(x, y + index * step, value, size, fill, weight)

    def line(self, first, second, color, width=1, dash=None):
        dash_attr = f' stroke-dasharray="{dash}"' if dash else ""
        self.add(
            f'<line x1="{_number(first[0])}" y1="{_number(first[1])}" '
            f'x2="{_number(second[0])}" y2="{_number(second[1])}" '
            f'stroke="{color}" stroke-width="{width}" stroke-linecap="round"{dash_attr}/>'
        )

    def path(self, points, color, width=1, fill="none", close=False, dash=None):
        path = "M " + " L ".join(f"{_number(x)},{_number(y)}" for x, y in points)
        if close:
            path += " Z"
        dash_attr = f' stroke-dasharray="{dash}"' if dash else ""
        self.add(
            f'<path d="{path}" fill="{fill}" stroke="{color}" stroke-width="{width}" '
            f'stroke-linecap="round" stroke-linejoin="round"{dash_attr}/>'
        )

    def circle(self, point, radius, fill, stroke, width=1):
        self.add(
            f'<circle cx="{_number(point[0])}" cy="{_number(point[1])}" '
            f'r="{radius}" fill="{fill}" stroke="{stroke}" stroke-width="{width}"/>'
        )


def _seam_incidents(seams, panel_count):
    grouped = [[] for _ in range(panel_count)]
    for seam in seams:
        for side in (seam["a"], seam["b"]):
            grouped[side["panel_id"]].append(
                {
                    "label": f"{seam['ref']}-{side['side']}",
                    "color": SEAM_COLORS[seam["id"] % len(SEAM_COLORS)],
                    "xy": side["edge_xy_cm"],
                }
            )
    return grouped


def _card(panel, incidents):
    geometry_width = panel["width_cm"] * SCALE
    geometry_height = panel["height_cm"] * SCALE
    longest_label = max((_text_width(item["label"], 12) for item in incidents), default=40)
    tag_width = max(63, longest_label + 16)
    width = max(340, geometry_width + 2 * (tag_width + 29))
    title = _wrap(f"{panel['ref']}  {panel['name']}", width - 40, 18)
    details = _wrap(
        f"{panel['material']}  ·  层 {panel['layer']}  ·  "
        f"{panel['width_cm']:.1f} × {panel['height_cm']:.1f} cm",
        width - 58,
        13,
    )
    header_height = 32 + len(title) * 23 + len(details) * 18
    plot_height = max(138, geometry_height + 66, len(incidents) * 27 + 35)
    return {
        "panel": panel,
        "incidents": incidents,
        "geometry_width": geometry_width,
        "geometry_height": geometry_height,
        "width": width,
        "height": header_height + plot_height + 12,
        "header_height": header_height,
        "plot_height": plot_height,
        "tag_width": tag_width,
        "title": title,
        "details": details,
    }


def _shelf(cards, limit, gap):
    rows = []
    current = []
    width = 0
    for card in cards:
        next_width = width + card["width"] + (gap if current else 0)
        if current and next_width > limit + 1e-6:
            rows.append(current)
            current = []
            width = 0
        width += card["width"] + (gap if current else 0)
        current.append(card)
    if current:
        rows.append(current)
    row_widths = [sum(card["width"] for card in row) + gap * (len(row) - 1) for row in rows]
    row_heights = [max(card["height"] for card in row) for row in rows]
    return rows, row_widths, row_heights


def _layout(cards, gap=18):
    if not cards:
        return [], [], []
    widest = max(card["width"] for card in cards)
    area = sum(card["width"] * card["height"] for card in cards)
    ideal = math.sqrt(area * 1.35)
    limits = {widest}
    limits.update(max(widest, ideal * factor) for factor in (0.7, 0.85, 1, 1.2, 1.45, 1.7))
    # Exact row breaks matter for smaller batches of partly different sizes.
    if len(cards) <= 24:
        for first in range(len(cards)):
            running_width = 0
            for card in cards[first:]:
                running_width += card["width"] + (gap if running_width else 0)
                limits.add(max(widest, running_width))

    def score(candidate):
        _, widths, heights = candidate
        width = max(widths)
        height = sum(heights) + gap * (len(heights) - 1)
        empty_fraction = 1 - area / (width * height)
        return empty_fraction + 0.35 * abs(math.log((width / height) / 1.35))

    return min((_shelf(cards, limit, gap) for limit in sorted(limits)), key=score)


def _midpoint(points):
    lengths = [math.dist(first, second) for first, second in itertools.pairwise(points)]
    halfway = sum(lengths) / 2
    for first, second, length in zip(points, points[1:], lengths):
        if length and halfway <= length:
            fraction = halfway / length
            return tuple(a + (b - a) * fraction for a, b in zip(first, second))
        halfway -= length
    return points[0]


def _lane_centers(items, plot_top, plot_height):
    """Spread labels in order along the side lane, preserving readable spacing."""
    items.sort(key=lambda item: item["anchor"][1])
    previous = plot_top - 11
    for item in items:
        item["label_y"] = max(item["anchor"][1], previous + 27)
        previous = item["label_y"]
    ceiling = plot_top + plot_height - 15
    for item in reversed(items):
        item["label_y"] = min(item["label_y"], ceiling)
        ceiling = item["label_y"] - 27


def _draw_direction(drawing, points, color, marker_scale):
    drawing.circle(points[0], 3.5 * marker_scale, PAPER, color, 1.8 * marker_scale)
    end = points[-1]
    for previous in reversed(points[:-1]):
        dx, dy = end[0] - previous[0], end[1] - previous[1]
        distance = math.hypot(dx, dy)
        if distance > 0.001:
            ux, uy = dx / distance, dy / distance
            base = end[0] - ux * 9 * marker_scale, end[1] - uy * 9 * marker_scale
            wing_a = base[0] - uy * 4 * marker_scale, base[1] + ux * 4 * marker_scale
            wing_b = base[0] + uy * 4 * marker_scale, base[1] - ux * 4 * marker_scale
            drawing.path([end, wing_a, wing_b], color, 0.8 * marker_scale, color, close=True)
            break


def _swatch(palette, material):
    selected = palette.get(material)
    if isinstance(selected, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", selected):
        return selected
    return "#e0d9c9"


def _draw_card(drawing, card, x, y, palette):
    panel = card["panel"]
    width, height = card["width"], card["height"]
    plot_top = y + card["header_height"]
    plot_height = card["plot_height"]
    center_x = x + width / 2
    geom_x = center_x - card["geometry_width"] / 2
    geom_y = plot_top + (plot_height - card["geometry_height"]) / 2
    min_x, min_y = panel["bounds_xy_cm"]["min"]
    max_y = panel["bounds_xy_cm"]["max"][1]
    # The drafting convention may use either drop from the shoulder or Y-up.
    # Align the on-screen vertical axis to the dressed piece, including its tags.
    pairs = [(v["xy_cm"][1], v["xyz_cm"][2]) for v in panel["outline"]]
    mean_y = sum(y for y, _ in pairs) / len(pairs)
    down = sum((y - mean_y) * z for y, z in pairs) < 0
    marker_scale = min(1, max(0.23, min(card["geometry_width"], card["geometry_height"]) / 20))

    def transform(point):
        dy = point[1] - min_y if down else max_y - point[1]
        return geom_x + (point[0] - min_x) * SCALE, geom_y + dy * SCALE

    drawing.add(f"<g><title>{_xml(panel['ref'])} {_xml(panel['name'])}</title>")
    drawing.rect(x, y, width, height, PAPER, RULE, radius=6)
    drawing.rect(x + 1, y + 1, width - 2, 4, INK, radius=2)
    drawing.lines(x + 19, y + 28, card["title"], 18, 23, INK, 600)
    detail_y = y + 28 + 23 * len(card["title"])
    drawing.rect(x + 20, detail_y - 11, 12, 12, _swatch(palette, panel["material"]), RULE, radius=2)
    drawing.lines(x + 40, detail_y, card["details"], 13, 18, MUTED)
    drawing.line((x + 16, plot_top), (x + width - 16, plot_top), RULE)
    drawing.path(
        [transform(point["xy_cm"]) for point in panel["outline"]],
        INK,
        1.8 * marker_scale,
        "#eee9dd",
        close=True,
    )

    left, right = [], []
    for incidence in card["incidents"]:
        item = dict(incidence)
        item["points"] = [transform(point) for point in item["xy"]]
        item["anchor"] = _midpoint(item["points"])
        item["left"] = item["anchor"][0] <= center_x
        (left if item["left"] else right).append(item)
    for lane in (left, right):
        _lane_centers(lane, plot_top, plot_height)
    incidents = left + right
    tag_width = card["tag_width"]
    for item in incidents:
        tag_x = x + 12 if item["left"] else x + width - 12 - tag_width
        label_edge = tag_x + tag_width if item["left"] else tag_x
        drawing.line(item["anchor"], (label_edge, item["label_y"]), item["color"], 0.8, "2 3")
    for item in incidents:
        if len(item["points"]) > 1:
            dash = f"{_number(7 * marker_scale)} {_number(3 * marker_scale)}"
            drawing.path(item["points"], item["color"], 2.8 * marker_scale, dash=dash)
        _draw_direction(drawing, item["points"], item["color"], marker_scale)
    for pin in panel["pins"]:
        px, py = transform(pin["xy_cm"])
        drawing.circle((px, py), 3.2 * marker_scale, PAPER, INK, marker_scale)
        pin_radius = 4.7 * marker_scale
        drawing.line((px - pin_radius, py), (px + pin_radius, py), INK, 0.8 * marker_scale)
        drawing.line((px, py - pin_radius), (px, py + pin_radius), INK, 0.8 * marker_scale)
    for item in incidents:
        tag_x = x + 12 if item["left"] else x + width - 12 - tag_width
        tag_y = item["label_y"]
        drawing.rect(tag_x, tag_y - 10, tag_width, 20, PAPER, item["color"], radius=3)
        drawing.text(tag_x + tag_width / 2, tag_y + 4, item["label"], 12, item["color"], 600, "middle")
    drawing.add("</g>")


def _draw_header(drawing, width, margin, meta, panel_count, seam_count):
    drawing.rect(0, 0, width, 7, INK)
    inner_width = width - 2 * margin
    drawing.text(margin, 36, "DIGITAL GARMENT  /  裁片参考", 13, MUTED, 600)
    title = _wrap(meta["title"], inner_width, 28)
    drawing.lines(margin, 76, title, 28, 35, INK, 700)
    y = 75 + len(title) * 35
    code = _wrap(f"{meta['code']}  ·  修订 {meta['revision']}", inner_width, 15)
    drawing.lines(margin, y, code, 15, 21, MUTED, 500)
    y += len(code) * 21 + 9
    stats = f"{panel_count} 片裁片   ·   {seam_count} 组缝合   ·   单位 cm"
    stats_lines = _wrap(stats, inner_width - 105, 13)
    drawing.lines(margin, y, stats_lines, 13, 18, MUTED)
    scale_x = width - margin - 75
    ruler_y = y - 6
    drawing.line((scale_x, ruler_y), (scale_x + 10 * SCALE, ruler_y), INK, 1.4)
    for tick in (0, 5, 10):
        tick_x = scale_x + tick * SCALE
        drawing.line((tick_x, ruler_y - 4), (tick_x, ruler_y + 4), INK, 1)
        label = f"{tick} cm" if tick == 10 else str(tick)
        drawing.text(tick_x, ruler_y + 16, label, 11, MUTED, anchor="middle")
    y += max(33, len(stats_lines) * 18 + 11)
    notice = "数字样衣参考轮廓 · 未加缝份 · 仍需实际打样、试穿与制版校准"
    notice_lines = _wrap(notice, inner_width - 30, 13)
    notice_height = 20 + len(notice_lines) * 19
    drawing.rect(margin, y, inner_width, notice_height, "#e9e1d0", RULE, radius=4)
    drawing.lines(margin + 13, y + 12 + 13, notice_lines, 13, 19, INK, 500)
    return y + notice_height + 24


def _draw_seam_index(drawing, seams, margin, width, y):
    inner_width = width - 2 * margin
    drawing.text(margin, y + 21, "缝合关系索引", 20, INK, 600)
    legend = _wrap(
        "○ 起点  →  终点  ·  同编号 A/B 按边格点顺序配对  ·  十字为定位标  ·  Δ 为平面缝长绝对差",
        inner_width,
        13,
    )
    drawing.lines(margin, y + 46, legend, 13, 19, MUTED)
    y += 54 + len(legend) * 19
    if not seams:
        drawing.text(margin, y + 15, "当前裁片无缝合配对记录", 14, MUTED)
        return y + 38

    gap = 12
    columns = max(1, int((inner_width + gap) // (425 + gap)))
    column_width = (inner_width - gap * (columns - 1)) / columns
    for offset in range(0, len(seams), columns):
        row = []
        for seam in seams[offset : offset + columns]:
            a, b = seam["a"], seam["b"]
            title = _wrap(seam["name"], column_width - 79, 14)
            metrics = _wrap(
                f"{a['panel_ref']}-A  {a['arc_length_cm']:.2f} cm   ·   "
                f"{b['panel_ref']}-B  {b['arc_length_cm']:.2f} cm   ·   "
                f"Δ {seam['length_difference_cm']:.2f} cm",
                column_width - 26,
                12,
            )
            row.append((seam, title, metrics))
        row_height = max(25 + len(title) * 19 + len(metrics) * 17 for _, title, metrics in row)
        for column, (seam, title, metrics) in enumerate(row):
            x = margin + column * (column_width + gap)
            color = SEAM_COLORS[seam["id"] % len(SEAM_COLORS)]
            drawing.rect(x, y, column_width, row_height, PAPER, RULE, radius=4)
            drawing.rect(x + 10, y + 10, 47, 19, PAPER, color, radius=3)
            drawing.text(x + 33.5, y + 24, seam["ref"], 12, color, 600, "middle")
            drawing.lines(x + 67, y + 24, title, 14, 19, INK, 500)
            drawing.lines(x + 13, y + 24 + len(title) * 19, metrics, 12, 17, MUTED)
        y += row_height + gap
    return y


def _render_svg(meta, panels, seams):
    grouped = _seam_incidents(seams, len(panels))
    cards = [_card(panel, incidents) for panel, incidents in zip(panels, grouped)]
    gap = 18
    rows, row_widths, row_heights = _layout(cards, gap)
    margin = 28
    content_width = max([540] + row_widths)
    width = content_width + margin * 2
    drawing = _Drawing()
    y = _draw_header(drawing, width, margin, meta, len(panels), len(seams))
    for row, row_width, row_height in zip(rows, row_widths, row_heights):
        x = margin + (content_width - row_width) / 2
        for card in row:
            _draw_card(drawing, card, x, y, meta["palette"])
            x += card["width"] + gap
        y += row_height + gap
    y = _draw_seam_index(drawing, seams, margin, width, y + 10)
    height = y + margin
    return "\n".join(
        [
            '<?xml version="1.0" encoding="UTF-8"?>',
            (
                f'<svg xmlns="http://www.w3.org/2000/svg" width="{math.ceil(width)}" height="{math.ceil(height)}" '
                f'viewBox="0 0 {_number(width)} {_number(height)}" role="img" aria-labelledby="title description">'
            ),
            f'<title id="title">{_xml(meta["title"])} · 数字样衣裁片参考</title>',
            '<desc id="description">统一比例的厘米制裁片轮廓及缝合索引。未加缝份，需要实际打样校准。</desc>',
            f'<rect width="{_number(width)}" height="{_number(height)}" fill="{BACKGROUND}"/>',
            f'<g font-family="{FONT}">',
            *drawing.parts,
            "</g>",
            "</svg>",
            "",
        ]
    )


def write_pattern(out: Path, draft, meta: dict) -> None:
    """Write the same panel/seam references to a standalone SVG and JSON index."""
    panels = [_panel_record(panel, index) for index, panel in enumerate(draft.panels)]
    seams = [_seam_record(draft.panels, seam, index) for index, seam in enumerate(draft.seams)]
    construction = {
        "schema_version": 1,
        "title": meta["title"],
        "code": meta["code"],
        "revision": meta["revision"],
        "units": "cm",
        "purpose": "digital_garment_reference",
        "seam_allowance_included": False,
        "requires_physical_sampling_and_fit_calibration": True,
        "coordinate_system": {
            "xy": "panel-local flat coordinates, Y increasing upward",
            "xyz": "3D draft coordinates",
            "grid_indices": "zero-based [row, column]",
            "outline": "closed perimeter in grid boundary order, without repeated first point",
            "svg_scale_units_per_cm": SCALE,
        },
        "panels": panels,
        "seams": seams,
        "material_zones": getattr(draft, "zones", []),
    }
    index = json.dumps(construction, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
    svg = _render_svg(meta, panels, seams)
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "pattern.svg").write_text(svg, encoding="utf-8")
    (out / "construction.json").write_text(index, encoding="utf-8")
