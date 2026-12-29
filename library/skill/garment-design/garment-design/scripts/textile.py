"""Procedural, seamless textile artwork for material UV maps.

Every motif is built from curves or woven color bands in a square repeat.
Colors are a ground and up to four accents, ordered as documented by DEFAULTS.
"""

from math import ceil, cos, floor, pi, sin, tau
from random import Random

import numpy as np
from PIL import Image, ImageColor, ImageDraw

KINDS = ("floral", "jacquard", "plaid", "nautical", "waves", "celestial")
# Ground plus, in order: flowers/warm flowers/leaves/secondary flowers;
# brocade gold/foliage/secondary petals/highlight; tartan principal yarn/
# secondary yarn/accent/fine yarn; or ivory/brass/red/sea for nautical.
DEFAULTS = {
    "floral": ("#EFE5CF", "#B65D75", "#D6A164", "#527968", "#795974"),
    "jacquard": ("#263D39", "#B6A165", "#789076", "#A06858", "#E5CBA0"),
    "plaid": ("#D4C5AC", "#314754", "#849085", "#AD5843", "#F5E6CA"),
    "waves": ("#155350", "#98CEB8", "#F1C06E", "#102F3C", "#4B9492"),
    "celestial": ("#141F40", "#FAF0D5", "#E2AA56", "#A695BF", "#5E89B2"),
    "nautical": ("#16384D", "#E7DBB8", "#BFA063", "#A65A49", "#648C91"),
}
PERIOD = 1000


def _mix(a, b, amount):
    return tuple(round(x + (y - x) * amount) for x, y in zip(a, b))


def _dark(color, amount):
    return _mix(color, (14, 21, 24), amount)


def _light(color, amount):
    return _mix(color, (251, 245, 225), amount)


def _palette(kind, colors):
    defaults = DEFAULTS[kind]
    if not colors:
        colors = defaults
    return [ImageColor.getrgb(value) for value in (list(colors[:5]) + list(defaults[len(colors) :]))]


def _cubic(start, a, b, end, samples=24):
    path = []
    x0, y0 = start
    x1, y1 = a
    x2, y2 = b
    x3, y3 = end
    for step in range(samples + 1):
        t = step / samples
        u = 1 - t
        w0, w1, w2, w3 = u**3, 3 * u * u * t, 3 * u * t * t, t**3
        path.append((w0 * x0 + w1 * x1 + w2 * x2 + w3 * x3, w0 * y0 + w1 * y1 + w2 * y2 + w3 * y3))
    return path


def _chain(start, *segments):
    points = [start]
    for control_a, control_b, end in segments:
        points.extend(_cubic(points[-1], control_a, control_b, end)[1:])
    return points


def _frame(origin, angle, scale_x, scale_y=None):
    scale_y = scale_x if scale_y is None else scale_y
    ux, uy = cos(angle), sin(angle)

    def transform(point):
        x, y = point[0] * scale_x, point[1] * scale_y
        return origin[0] + ux * x - uy * y, origin[1] + uy * x + ux * y

    return transform


def _mapped(transform, points):
    return [transform(point) for point in points]


def _polar(center, radius, angle):
    return center[0] + radius * cos(angle), center[1] + radius * sin(angle)


class _Canvas:
    """Antialiased drawing in repeat space. Marks that cross a side wrap around."""

    def __init__(self, size, color):
        self.size = size
        self.oversample = 3 if size <= 768 else 2
        self.pixel_size = size * self.oversample
        self.scale = self.pixel_size / PERIOD
        self.image = Image.new("RGB", (self.pixel_size, self.pixel_size), color)
        self.draw = ImageDraw.Draw(self.image)

    def _offsets(self, points, pad=0):
        xs, ys = zip(*points)
        start_x = ceil((-max(xs) - pad) / PERIOD)
        end_x = floor((PERIOD - min(xs) + pad) / PERIOD)
        start_y = ceil((-max(ys) - pad) / PERIOD)
        end_y = floor((PERIOD - min(ys) + pad) / PERIOD)
        for iy in range(start_y, end_y + 1):
            for ix in range(start_x, end_x + 1):
                yield ix * PERIOD, iy * PERIOD

    def _pixels(self, points, offset):
        return [((x + offset[0]) * self.scale, (y + offset[1]) * self.scale) for x, y in points]

    def line(self, points, color, width=1):
        px_width = max(1, round(width * self.scale))
        for offset in self._offsets(points, width):
            self.draw.line(self._pixels(points, offset), color, px_width, joint="curve")

    def polygon(self, points, fill, outline=None, width=1):
        for offset in self._offsets(points, width):
            pixels = self._pixels(points, offset)
            self.draw.polygon(pixels, fill=fill)
            if outline is not None:
                self.draw.line(
                    pixels + pixels[:1], outline, max(1, round(width * self.scale)), joint="curve"
                )

    def circle(self, center, radius, fill=None, outline=None, width=1):
        x, y = center
        corners = [(x - radius, y - radius), (x + radius, y + radius)]
        for offset in self._offsets(corners, width):
            bounds = self._pixels(corners, offset)
            self.draw.ellipse(
                [*bounds[0], *bounds[1]], fill, outline, max(1, round(width * self.scale))
            )

    def image_rgb(self):
        # A periodic border allows the resampling filter to see the opposite edge.
        pad = 5 * self.oversample
        wrapped = Image.fromarray(
            np.pad(np.asarray(self.image), ((pad, pad), (pad, pad), (0, 0)), mode="wrap")
        )
        return wrapped.resize((self.size + 10, self.size + 10), Image.Resampling.LANCZOS).crop(
            (5, 5, self.size + 5, self.size + 5)
        )


def _leaf(canvas, origin, angle, length, breadth, color, accent, detailed=True):
    transform = _frame(origin, angle, length, breadth)
    boundary = _chain(
        (0, 0), ((0.23, -0.55), (0.73, -0.52), (1, 0)), ((0.71, 0.41), (0.21, 0.53), (0, 0))
    )
    half = _chain((0, 0), ((0.23, -0.55), (0.73, -0.52), (1, 0)), ((0.68, -0.06), (0.32, 0.04), (0, 0)))
    outline = _dark(color, 0.23)
    canvas.polygon(_mapped(transform, boundary), color, outline, 1.2)
    canvas.polygon(_mapped(transform, half), _mix(color, accent, 0.23))
    vein = _mix(outline, accent, 0.37)
    canvas.line(_mapped(transform, _cubic((0, 0), (0.35, 0.07), (0.75, -0.08), (1, 0))), vein, 1.2)
    if detailed:
        for root, tip in ((0.18, 0.36), (0.35, 0.59), (0.52, 0.76), (0.69, 0.88)):
            for side in (-1, 1):
                y = side * 0.32 * sin(pi * tip)
                canvas.line(
                    _mapped(
                        transform,
                        _cubic((root, 0), ((root + tip) / 2, y * 0.3), (tip - 0.03, y), (tip, y)),
                    ),
                    vein,
                    0.75,
                )


def _petal(canvas, center, angle, radius, width, fill, accent, irregularity=0):
    transform = _frame(center, angle, radius, width)
    outer = _chain(
        (0.06, 0),
        ((0.30, -0.40), (0.68, -0.62), (0.92, -0.36 + irregularity)),
        ((1.16, -0.08), (1.02, 0.26), (0.85, 0.43)),
        ((0.60, 0.64), (0.25, 0.29), (0.06, 0)),
    )
    highlight = _chain(
        (0.18, -0.03),
        ((0.48, -0.34), (0.70, -0.45), (0.83, -0.28)),
        ((0.92, -0.13), (0.73, -0.02), (0.58, 0.02)),
        ((0.40, 0.06), (0.27, 0.02), (0.18, -0.03)),
    )
    shadow = _dark(fill, 0.27)
    canvas.polygon(_mapped(transform, outer), fill, shadow, 1.25)
    canvas.polygon(_mapped(transform, highlight), _mix(fill, accent, 0.34))
    for bend in (-0.13, 0.05, 0.18):
        vein = _cubic((0.12, 0), (0.28, bend * 0.35), (0.46, bend), (0.66, bend * 1.2))
        canvas.line(_mapped(transform, vein), _mix(fill, shadow, 0.44), 0.7)


def _flower(canvas, center, radius, fill, heart, accent, rng, count=7, layered=True):
    rotation = rng.uniform(0, tau)
    for index in range(count):
        angle = rotation + tau * index / count + rng.uniform(-0.045, 0.045)
        tint = _mix(fill, accent, rng.uniform(0.03, 0.25))
        petal_width = radius * (4.0 / count) * rng.uniform(0.88, 1.1)
        _petal(
            canvas,
            center,
            angle,
            radius * rng.uniform(0.89, 1.06),
            petal_width,
            tint,
            _light(accent, 0.2),
            rng.uniform(-0.08, 0.08),
        )
    if layered:
        inner_count = max(5, count - 2)
        for index in range(inner_count):
            angle = rotation + 0.42 + tau * index / inner_count
            _petal(
                canvas,
                center,
                angle,
                radius * 0.63,
                radius * 2.5 / inner_count,
                _mix(fill, heart, 0.18),
                _light(fill, 0.5),
            )
    core = radius * 0.19
    canvas.circle(center, core * 1.12, _dark(heart, 0.32))
    canvas.circle(center, core, heart)
    for index in range(25):
        # Phyllotaxis distributes stamens with an organic but repeatable order.
        angle = index * 2.399963 + rotation
        distance = core * 0.86 * ((index + 0.4) / 25) ** 0.5
        canvas.circle(
            _polar(center, distance, angle),
            max(0.8, radius * 0.023),
            _light(heart, 0.45) if index % 3 else _dark(heart, 0.3),
        )


def _sprig(canvas, transform, palette, rng, stem_color, length=0.25):
    tip = transform((length, 0))
    curve = _mapped(transform, _cubic((0, 0), (0.08, -0.04), (0.14, 0.04), (length, 0)))
    canvas.line(curve, stem_color, 2)
    x, y = transform((0, 0))
    reference = transform((0.1, 0))
    angle = np.arctan2(reference[1] - y, reference[0] - x)
    for n in range(3):
        start = transform((length * (0.24 + n * 0.23), 0))
        _leaf(
            canvas,
            start,
            angle + (-1 if n % 2 else 1) * 0.85,
            22 + rng.uniform(-4, 6),
            10,
            palette[3],
            palette[2],
            False,
        )
    canvas.circle(tip, 5, palette[1], _dark(palette[1], 0.24), 0.9)


def _bouquet(canvas, center, angle, size, palette, rng, variant):
    base, rose, yellow, green, violet = palette
    axial = _frame(center, angle, size)
    origin = axial((-0.45, 0))
    transform = _frame(origin, angle, size)
    stem = _mix(green, _dark(base, 0.4), 0.23)
    stem_curve = _chain(
        (0, 0),
        ((0.23, -0.055), (0.42, 0.07), (0.56, 0.015)),
        ((0.72, -0.05), (0.78, -0.04), (0.9, -0.14)),
    )
    canvas.line(_mapped(transform, stem_curve), _dark(stem, 0.19), 3.3)
    canvas.line(_mapped(transform, stem_curve), stem, 1.9)

    branch_specs = [
        ((0.22, -0.01), (0.33, 0.06), (0.38, 0.20), (0.48, 0.28)),
        ((0.43, 0.026), (0.56, -0.005), (0.57, -0.24), (0.66, -0.31)),
        ((0.63, -0.01), (0.70, 0.08), (0.75, 0.23), (0.84, 0.24)),
    ]
    for branch_index, (start, control_a, control_b, end) in enumerate(branch_specs):
        branch = _cubic(start, control_a, control_b, end)
        canvas.line(_mapped(transform, branch), stem, 2.1)
        side = 1 if end[1] > 0 else -1
        for fraction, leaf_angle in ((0.36, -0.78), (0.61, 0.90)):
            point = branch[round(fraction * (len(branch) - 1))]
            _leaf(
                canvas,
                transform(point),
                angle + side * leaf_angle,
                size * rng.uniform(0.12, 0.19),
                size * rng.uniform(0.047, 0.079),
                _mix(green, violet, 0.08 * branch_index),
                _light(green, 0.6),
            )

    # Stalk leaves have alternating lean and varied silhouettes.
    for point, relative_angle, length in [
        ((0.14, -0.015), -0.88, 0.22),
        ((0.28, 0.002), 1.08, 0.24),
        ((0.48, 0.026), -0.90, 0.17),
        ((0.65, -0.026), 1.0, 0.18),
    ]:
        _leaf(
            canvas,
            transform(point),
            angle + relative_angle,
            size * length * rng.uniform(0.88, 1.1),
            size * 0.09,
            _mix(green, base, rng.uniform(0.04, 0.25)),
            _light(green, 0.52),
        )

    if variant == 0:
        _flower(canvas, transform((0.9, -0.14)), size * 0.15, rose, yellow, violet, rng, 7)
        _flower(
            canvas,
            transform((0.48, 0.28)),
            size * 0.088,
            _mix(yellow, rose, 0.17),
            violet,
            _light(yellow, 0.65),
            rng,
            6,
            False,
        )
        _flower(canvas, transform((0.66, -0.31)), size * 0.058, violet, yellow, rose, rng, 5, False)
    elif variant == 1:
        _flower(
            canvas,
            transform((0.9, -0.14)),
            size * 0.125,
            _mix(yellow, base, 0.2),
            violet,
            _light(yellow, 0.65),
            rng,
            11,
            False,
        )
        _flower(canvas, transform((0.48, 0.28)), size * 0.104, violet, yellow, rose, rng, 6)
        _flower(
            canvas,
            transform((0.66, -0.31)),
            size * 0.062,
            rose,
            yellow,
            _light(rose, 0.3),
            rng,
            7,
            False,
        )
    else:
        _flower(canvas, transform((0.9, -0.14)), size * 0.122, violet, yellow, rose, rng, 7)
        _flower(
            canvas,
            transform((0.48, 0.28)),
            size * 0.089,
            rose,
            _dark(yellow, 0.15),
            _light(rose, 0.34),
            rng,
            8,
        )
        _flower(
            canvas,
            transform((0.66, -0.31)),
            size * 0.057,
            yellow,
            violet,
            _light(yellow, 0.4),
            rng,
            5,
            False,
        )

    # Closed and opening buds balance the larger flower heads.
    bud = transform((0.84, 0.24))
    _leaf(
        canvas,
        bud,
        angle - 0.35,
        size * 0.11,
        size * 0.081,
        _mix(rose, violet, 0.32),
        _light(rose, 0.45),
        False,
    )
    _leaf(canvas, bud, angle + 0.35, size * 0.058, size * 0.033, green, _light(green, 0.5), False)


def _fern(canvas, center, angle, size, palette, rng):
    ground, _, yellow, green, violet = palette
    transform = _frame(_frame(center, angle, size)((-0.5, 0)), angle, size)
    spine = _cubic((0, 0), (0.31, 0.12), (0.76, 0.16), (1, -0.14))
    color = _mix(green, ground, 0.28)
    canvas.line(_mapped(transform, spine), _mix(green, ground, 0.18), 1.9)
    for index in range(2, len(spine) - 2, 3):
        position = index / (len(spine) - 1)
        tangent = np.arctan2(
            spine[index + 1][1] - spine[index][1], spine[index + 1][0] - spine[index][0]
        )
        for side in (-1, 1):
            leaf_length = size * (0.045 + 0.22 * sin(pi * position) ** 0.8) * rng.uniform(0.88, 1.1)
            lean = (0.6 + 0.52 * (1 - position)) * side
            _leaf(
                canvas,
                transform(spine[index]),
                angle + tangent + lean,
                leaf_length,
                6 + leaf_length * 0.18,
                _mix(color, green, 0.14 * (index % 4)),
                _light(green, 0.6),
                False,
            )
    _leaf(canvas, transform(spine[-1]), angle - 0.34, size * 0.10, size * 0.034, color, yellow, False)
    # Tiny paired seed heads add a softer second botanical scale.
    for side in (-1, 1):
        start = transform((0.38, 0.06))
        end = transform((0.55, 0.31 * side))
        branch = _cubic(start, transform((0.43, 0.15 * side)), transform((0.47, 0.28 * side)), end)
        canvas.line(branch, color, 1.1)
        for offset in (-0.04, 0.03, 0.09):
            point = transform((0.55 + offset, 0.31 * side + offset * side))
            canvas.line([end, point], color, 0.9)
            canvas.circle(point, rng.uniform(2.0, 3.4), _mix(violet, ground, 0.33))


def _floral(size, palette, rng):
    canvas = _Canvas(size, palette[0])
    for x, y, degrees, length in (
        (248, 307, -62, 145),
        (537, 486, -47, 180),
        (862, 649, 100, 147),
        (87, 577, 75, 127),
        (660, 928, -79, 137),
        (671, 300, -38, 129),
        (310, 980, 152, 122),
    ):
        _fern(
            canvas,
            (x + rng.uniform(-8, 8), y + rng.uniform(-8, 8)),
            (degrees + rng.uniform(-6, 6)) * pi / 180,
            length,
            palette,
            rng,
        )
    arrangements = (
        (125, 180, -72, 330),
        (505, 198, -123, 308),
        (845, 135, 28, 292),
        (310, 550, 147, 327),
        (715, 535, -34, 341),
        (70, 825, 65, 315),
        (487, 873, 205, 318),
        (925, 855, -21, 260),
    )
    for index, (x, y, degrees, length) in enumerate(arrangements):
        center = x + rng.uniform(-14, 14), y + rng.uniform(-14, 14)
        _bouquet(
            canvas,
            center,
            (degrees + rng.uniform(-8, 8)) * pi / 180,
            length * rng.uniform(0.92, 1.07),
            palette,
            rng,
            index % 3,
        )
    for x, y, degrees in (
        (370, 32, 70),
        (960, 360, 153),
        (450, 406, -108),
        (100, 415, -25),
        (390, 740, -50),
        (788, 790, 155),
        (200, 980, 124),
        (670, 52, -70),
    ):
        transform = _frame((x, y), degrees * pi / 180 + rng.uniform(-0.25, 0.25), 170)
        _sprig(canvas, transform, palette, rng, _mix(palette[0], palette[3], 0.65), 0.34)
    return canvas.image_rgb()


def _rosette(canvas, center, radius, palette, alternate=False):
    ground, gold, leaf_color, ruby, pale = palette
    line = _mix(ground, gold, 0.82)
    shadow = _mix(ground, gold, 0.34)
    fill = _mix(ground, ruby if alternate else leaf_color, 0.57)
    for index in range(8):
        angle = index * tau / 8
        transform = _frame(center, angle, radius, radius * 0.41)
        petal = _chain(
            (0.10, 0),
            ((0.27, -0.48), (0.66, -0.62), (0.95, 0)),
            ((0.66, 0.62), (0.27, 0.48), (0.10, 0)),
        )
        canvas.polygon(_mapped(transform, petal), fill, line, 1.6)
        inward = _chain(
            (0.17, 0),
            ((0.43, -0.26), (0.63, -0.34), (0.81, 0)),
            ((0.63, 0.34), (0.43, 0.26), (0.17, 0)),
        )
        canvas.polygon(_mapped(transform, inward), shadow, line, 0.85)
        canvas.line(_mapped(transform, [(0.25, 0), (0.73, 0)]), _mix(gold, pale, 0.48), 0.95)
        for side in (-1, 1):
            crescent = _cubic((0.17, 0), (0.32, side * 0.07), (0.46, side * 0.28), (0.55, side * 0.38))
            canvas.line(_mapped(transform, crescent), line, 0.85)
    for index in range(8):
        angle = (index + 0.5) * tau / 8
        transform = _frame(center, angle, radius * 0.48, radius * 0.19)
        petal = _chain(
            (0.10, 0), ((0.28, -0.46), (0.79, -0.40), (1, 0)), ((0.79, 0.40), (0.28, 0.46), (0.10, 0))
        )
        canvas.polygon(_mapped(transform, petal), _mix(ground, gold, 0.48), line, 1)
    canvas.circle(center, radius * 0.16, fill, line, 1.6)
    canvas.circle(center, radius * 0.095, _mix(gold, pale, 0.44), shadow, 1)


def _arabesque(canvas, center, angle, size, palette):
    ground, gold, leaf_color, _ruby, pale = palette
    transform = _frame(center, angle, size)
    line = _mix(ground, gold, 0.76)
    bright = _mix(gold, pale, 0.42)
    for direction in (-1, 1):
        s = direction
        curve = _chain(
            (0.08, 0),
            ((0.22, s * 0.13), (0.36, s * 0.41), (0.65, s * 0.36)),
            ((0.98, s * 0.29), (1, -s * 0.05), (0.77, -s * 0.08)),
            ((0.60, -s * 0.12), (0.62, s * 0.12), (0.75, s * 0.12)),
        )
        canvas.line(_mapped(transform, curve), _mix(ground, gold, 0.24), 7)
        canvas.line(_mapped(transform, curve), line, 2.3)
        canvas.line(
            _mapped(transform, _cubic((0.10, 0), (0.25, s * 0.1), (0.38, s * 0.35), (0.64, s * 0.32))),
            bright,
            0.85,
        )
        for position, relative_angle, length in (
            (0.25, s * 0.65, 0.23),
            (0.44, -s * 0.52, 0.22),
            (0.64, s * 0.84, 0.23),
        ):
            start = transform((position, s * 0.18))
            _leaf(
                canvas,
                start,
                angle + relative_angle,
                size * length,
                size * 0.09,
                _mix(ground, leaf_color, 0.55),
                bright,
                True,
            )
        canvas.circle(transform((0.75, s * 0.12)), 2.5, bright)


def _paisley(canvas, center, angle, size, palette, alternate):
    ground, gold, leaf_color, ruby, pale = palette
    transform = _frame(center, angle, size, size * 0.88)
    fill = _mix(ground, ruby if alternate else leaf_color, 0.47)
    border = _mix(ground, gold, 0.81)
    outline = _chain(
        (0, 0),
        ((0.14, -0.28), (0.60, -0.46), (0.92, -0.13)),
        ((1.10, 0.14), (0.78, 0.49), (0.46, 0.36)),
        ((0.19, 0.28), (0.05, 0.12), (0, 0)),
    )
    canvas.polygon(_mapped(transform, outline), fill, border, 1.6)
    whorl = _chain(
        (0.10, 0),
        ((0.35, -0.06), (0.50, -0.18), (0.71, -0.19)),
        ((0.91, -0.15), (0.80, 0.14), (0.62, 0.17)),
        ((0.51, 0.18), (0.42, 0.06), (0.50, -0.02)),
    )
    canvas.line(_mapped(transform, whorl), _mix(gold, pale, 0.31), 1.25)
    for index in range(5):
        pos = 0.22 + index * 0.12
        point = transform((pos, -0.17 - 0.15 * sin(pi * pos)))
        canvas.circle(point, 1.5, border)
    for index in range(3):
        pos = 0.29 + index * 0.13
        leaf = _cubic((pos - 0.10, 0.02), (pos, 0.09), (pos + 0.06, 0.17), (pos + 0.10, 0.22))
        canvas.line(_mapped(transform, leaf), border, 0.75)


def _medallion(canvas, center, palette, alternate, flower_size):
    ground, gold, _leaf_color, _ruby, _pale = palette
    fine = _mix(ground, gold, 0.76)
    soft = _mix(ground, gold, 0.34)
    # Four curved points form an ogee enclosure, repeated with an inner filament.
    for radius, color, width in (
        (238, soft, 6.5),
        (238, fine, 2.5),
        (228, _mix(ground, gold, 0.55), 1.2),
    ):
        for quadrant in range(4):
            transform = _frame(center, quadrant * pi / 2, radius)
            ogee = _chain(
                (1, 0), ((0.75, 0.07), (0.54, 0.08), (0.54, 0.46)), ((0.54, 0.76), (0.08, 0.75), (0, 1))
            )
            canvas.line(_mapped(transform, ogee), color, width)
    _rosette(canvas, center, flower_size, palette, alternate)
    for index in range(4):
        angle = pi / 2 * index
        _arabesque(canvas, _polar(center, 86, angle), angle, 115, palette)
    for index in range(4):
        angle = (index + 0.5) * pi / 2
        spot = _polar(center, 112, angle)
        _paisley(canvas, spot, angle - 0.1, 48, palette, alternate)
        canvas.circle(_polar(center, 169, angle), 3.1, fine)


def _jacquard(size, palette, rng):
    canvas = _Canvas(size, palette[0])
    ground, gold, _leaf_color, _ruby, _pale = palette
    # Fine diagonal lattice threads run continuously around all boundaries.
    filament = _mix(ground, gold, 0.09)
    for start in range(0, PERIOD, 40):
        canvas.line([(start, 0), (start + PERIOD, PERIOD)], filament, 1)
        canvas.line([(start, 0), (start - PERIOD, PERIOD)], filament, 1)
    flip = rng.randrange(2)
    for row in range(2):
        for column in range(2):
            alternate = (row + column + flip) % 2 == 0
            flower_size = (104 if alternate else 116) * rng.uniform(0.95, 1.05)
            _medallion(canvas, (250 + 500 * column, 250 + 500 * row), palette, alternate, flower_size)
            junction = 500 * column, 500 * row
            _rosette(canvas, junction, 58, palette, (row + column + flip) % 2 != 0)
            for index in range(4):
                angle = (index + 0.5) * pi / 2
                _arabesque(canvas, _polar(junction, 48, angle), angle, 88, palette)
    return canvas.image_rgb()


def _plaid(size, palette, rng):
    ground, dark_yarn, middle_yarn, accent, pale = (
        np.asarray(item, dtype=np.float32) for item in palette
    )
    coord = np.arange(size, dtype=np.float32) / size
    colors = np.broadcast_to(ground, (size, 3)).copy()
    shift = rng.choice((0, 0.125, 0.25, 0.375))

    def stripe(center, width, color, alpha=1):
        distance = abs((coord - center - shift + 0.5) % 1 - 0.5)
        position = np.clip((width / 2 - distance) * size + 0.5, 0, 1)[:, None] * alpha
        colors[:] = colors * (1 - position) + color * position

    stripe(0, 0.21, middle_yarn)
    stripe(0.5, 0.29, dark_yarn)
    for center in (0.207, 0.793):
        stripe(center, 0.092, middle_yarn, 0.58)
        stripe(center, 0.009, dark_yarn, 0.75)
    for center in (0.39, 0.61):
        stripe(center, 0.027, accent)
        stripe(center, 0.007, pale)
    for center in (0.126, 0.874):
        stripe(center, 0.009, pale)
        stripe(center + (-0.014 if center < 0.5 else 0.014), 0.004, dark_yarn, 0.8)
    stripe(0, 0.011, dark_yarn, 0.8)
    stripe(0.5, 0.009, pale, 0.88)

    # Twill warp/weft crossings and uneven filament widths are colors of yarn,
    # rather than transparent bands painted on the surface.
    thread_count = max(16, round(size / 3 / 4) * 4)
    thread = np.floor(coord * thread_count).astype(np.int32)
    warp_weight = np.where((thread[:, None] + thread[None, :]) % 4 < 2, 0.73, 0.27)
    warp_weight = warp_weight[:, :, None]
    weave = colors[None, :, :] * warp_weight + colors[:, None, :] * (1 - warp_weight)
    return Image.fromarray(np.clip(weave, 0, 255).astype(np.uint8))


def _star(canvas, center, radius, rays, angle, fill, outline=None):
    points = [
        _polar(center, radius if index % 2 == 0 else radius * 0.26, angle + pi * index / rays)
        for index in range(rays * 2)
    ]
    canvas.polygon(points, fill, outline, 0.9)


def _compass(canvas, center, radius, angle, palette):
    ground, ivory, brass, red, sea = palette
    ink = _mix(ground, ivory, 0.87)
    subdued = _mix(ground, brass, 0.58)
    canvas.circle(center, radius, None, ink, 2.3)
    canvas.circle(center, radius * 0.94, None, subdued, 1)
    canvas.circle(center, radius * 0.79, None, ink, 1.3)
    canvas.circle(center, radius * 0.74, None, subdued, 0.9)
    for index in range(48):
        bearing = angle + index * tau / 48
        minor = index % 4
        length = 0.87 if not minor else 0.90 if minor == 2 else 0.915
        canvas.line(
            _polar_segment(center, radius * length, radius * 0.94, bearing),
            ink,
            1.8 if not minor else 0.8,
        )
    for index in range(8):
        bearing = angle + index * pi / 4
        end = _polar(center, radius * (0.77 if not index % 2 else 0.54), bearing)
        wing_a = _polar(center, radius * 0.21, bearing - pi / 4)
        wing_b = _polar(center, radius * 0.21, bearing + pi / 4)
        fill = brass if not index % 2 else sea
        canvas.polygon([center, wing_a, end], fill, ink, 0.9)
        canvas.polygon([center, wing_b, end], ivory if not index % 2 else _light(sea, 0.21), ink, 0.9)
    canvas.circle(center, radius * 0.17, ground, brass, 1.8)
    canvas.circle(center, radius * 0.095, red, ivory, 1)
    for cardinal in range(4):
        bearing = angle + cardinal * pi / 2
        point = _polar(center, radius * 1.12, bearing)
        _star(canvas, point, radius * 0.075, 4, bearing, brass, subdued)


def _polar_segment(center, radius_a, radius_b, angle):
    return [_polar(center, radius_a, angle), _polar(center, radius_b, angle)]


def _anchor(canvas, center, size, angle, palette):
    ground, ivory, brass, _red, sea = palette
    transform = _frame(center, angle, size)
    metal = _mix(ivory, brass, 0.22)
    shadow = _mix(ground, sea, 0.55)

    def metal_line(path, width):
        canvas.line(_mapped(transform, path), shadow, width + 3)
        canvas.line(_mapped(transform, path), metal, width)
        canvas.line(_mapped(transform, path), _light(metal, 0.55), max(1, width * 0.15))

    # The ring, crossbar, shank and swept arms are separate shaped hardware.
    ring = transform((0, -0.64))
    canvas.circle(ring, size * 0.144, None, shadow, 12)
    canvas.circle(ring, size * 0.144, None, metal, 8)
    canvas.circle(ring, size * 0.119, None, brass, 1.5)
    metal_line([(0, -0.49), (0, 0.52)], 13)
    metal_line([(-0.45, -0.36), (0.45, -0.36)], 11)
    for side in (-1, 1):
        canvas.circle(transform((side * 0.45, -0.36)), 7, brass, metal, 1.2)
        arm = _chain((0, 0.48), ((side * 0.28, 0.64), (side * 0.66, 0.38), (side * 0.67, 0.05)))
        metal_line(arm, 12.5)
        arrow = [(side * 0.67, -0.07), (side * 0.83, 0.17), (side * 0.67, 0.13), (side * 0.53, 0.23)]
        canvas.polygon(_mapped(transform, arrow), brass, metal, 1.4)
    canvas.polygon(
        _mapped(transform, [(0, 0.66), (-0.11, 0.48), (0, 0.38), (0.11, 0.48)]), metal, brass, 1.5
    )

    rope = _chain(
        (-0.10, -0.71),
        ((-0.43, -0.55), (0.39, -0.38), (0.38, -0.19)),
        ((0.39, -0.02), (-0.42, -0.05), (-0.39, 0.13)),
        ((-0.33, 0.30), (0.38, 0.21), (0.33, 0.40)),
        ((0.28, 0.52), (-0.13, 0.65), (-0.33, 0.48)),
    )
    rope = _mapped(transform, rope)
    canvas.line(rope, _dark(brass, 0.45), 11)
    canvas.line(rope, brass, 7)
    canvas.line(rope, _light(brass, 0.42), 2)
    for index in range(5, len(rope) - 1, 5):
        x, y = rope[index]
        dx, dy = rope[index + 1][0] - x, rope[index + 1][1] - y
        length = (dx * dx + dy * dy) ** 0.5 or 1
        canvas.line(
            [(x - dy / length * 3, y + dx / length * 3), (x + dy / length * 3, y - dx / length * 3)],
            _dark(brass, 0.27),
            0.9,
        )


def _nautical(size, palette, rng):
    canvas = _Canvas(size, palette[0])
    ground, ivory, brass, _red, sea = palette
    for x, y, radius in ((205, 250, 132), (705, 750, 125)):
        _compass(canvas, (x, y), radius * rng.uniform(0.95, 1.05), rng.uniform(-0.16, 0.16), palette)
    for x, y, angle in ((725, 225, 0.31), (245, 724, -0.43)):
        _anchor(
            canvas, (x, y), 148 * rng.uniform(0.94, 1.04), angle + rng.uniform(-0.08, 0.08), palette
        )
    for x, y, radius in (
        (470, 6, 32),
        (16, 510, 32),
        (489, 504, 27),
        (982, 984, 25),
        (450, 302, 14),
        (770, 449, 17),
        (177, 472, 17),
        (525, 790, 16),
        (928, 269, 15),
        (90, 875, 16),
    ):
        center = (x + rng.uniform(-12, 12), y + rng.uniform(-12, 12))
        _star(canvas, center, radius, 4, rng.choice((0, pi / 4)), brass if radius >= 25 else ivory)
        if radius >= 25:
            _star(canvas, center, radius * 0.7, 4, pi / 4, _mix(ground, brass, 0.62))
            canvas.circle(center, radius * 1.14, None, _mix(ground, sea, 0.67), 0.85)
    for x, y in (
        (340, 28),
        (600, 425),
        (34, 693),
        (834, 959),
        (950, 50),
        (514, 619),
        (353, 937),
        (44, 335),
    ):
        transform = _frame((x, y), rng.uniform(-0.55, 0.55), 75)
        for offset in (-0.09, 0.09):
            wave = _chain(
                (-0.5, offset),
                ((-0.37, offset - 0.13), (-0.12, offset - 0.13), (0, offset)),
                ((0.12, offset + 0.13), (0.37, offset + 0.13), (0.5, offset)),
            )
            canvas.line(_mapped(transform, wave), _mix(ground, sea, 0.7), 1.4)
        canvas.circle(transform((0.62, 0)), 2, brass)
    return canvas.image_rgb()


def _waves(size, palette, rng):
    """Overlapping fan crests: choose the nearest visible course at each pixel.

    Wrap row and column IDs *before* evaluating the colour. This keeps accents
    and outlines continuous across repeat boundaries, including staggered rows.
    """
    ground, foam, brass, shade, glass = palette
    step = PERIOD / 12.0
    span = PERIOD / 4.0
    radius = (step**2 + (span / 2) ** 2) ** 0.5
    coord = (np.arange(size, dtype=np.float32) + 0.5) * (PERIOD / size)
    x, y = coord[None, :], coord[:, None]
    first = np.floor(y / step).astype(np.int32) + 1

    # Use the foremost of two overlapping courses at each sample.
    def course(row):
        col = np.floor(x / span - row % 2 * 0.5 + 0.5).astype(np.int32)
        dx = x - (col + 0.5 * (row % 2)) * span
        dy = y - row * step
        return np.hypot(dx, dy), (row % 12) * 4 + (col % 4)

    arc, cell = course(first)
    next_arc, next_cell = course(first + 1)
    mask = next_arc < radius
    arc = np.where(mask, next_arc, arc)
    cell = np.where(mask, next_cell, cell)
    bases = np.array([_mix(ground, shade, rng.uniform(0.0, 0.63)) for _ in range(48)], np.float32)
    highlights = np.array([_mix(ground, glass, rng.uniform(0.43, 0.96)) for _ in range(48)], np.float32)
    tips = np.array([_mix(foam, brass, rng.random() ** 2) for _ in range(48)], np.float32)
    paint = bases[cell]
    for r, width, colour in [
        (radius - 3, 6.0, tips[cell]),
        (radius - 12, 2.3, brass),
        (radius - 31, 13, highlights[cell]),
        (radius - 46, 4.0, foam),
        (radius - 63, 4.0, glass),
        (radius - 80, 7.5, highlights[cell]),
        (radius - 98, 2.2, brass),
        (radius - 112, 6.4, foam),
    ]:
        alpha = np.clip(0.5 + (width * 0.5 - np.abs(arc - r)) * (size / PERIOD), 0, 1)[:, :, None]
        paint += (colour - paint) * alpha
    return Image.fromarray(np.clip(paint, 0, 255).astype(np.uint8))


def _celestial(size, palette, rng):
    """An invented sky chart with linked asterisms, a crescent and orbit lines."""
    sky, star, gold, haze, blue = palette
    canvas = _Canvas(size, sky)
    for center, radius in [((199, 270), 191), ((708, 711), 210)]:
        canvas.circle(center, radius, None, _mix(sky, blue, 0.62), 1.6)
        for i in range(64):
            a = tau * i / 64
            outer = _polar(center, radius, a)
            inner = _polar(center, radius - (14 if i % 4 == 0 else 5), a)
            canvas.line([outer, inner], _mix(sky, gold, 0.55), 1.3)
    # Woven points of light are placed on the torus, not clipped at the tile edge.
    for _ in range(236):
        p = (rng.uniform(0, PERIOD), rng.uniform(0, PERIOD))
        r = rng.uniform(0.8, 3.45)
        canvas.circle(p, r, _mix(sky, rng.choice([star, gold, haze]), rng.uniform(0.28, 0.97)))
    for x, y, rad in [
        (442, 34, 22),
        (29, 683, 21),
        (871, 241, 26),
        (450, 843, 18),
        (688, 428, 28),
        (204, 279, 41),
    ]:
        _star(canvas, (x, y), rad, 4, 0, star)
        _star(canvas, (x, y), rad * 0.61, 4, pi / 4, gold)
        canvas.circle((x, y), rad * 0.16, star)
    for origin, nodes in [
        ((122, 130), [(0, 0), (76, 28), (166, -18), (184, 49), (138, 111)]),
        ((510, 328), [(0, 0), (38, -103), (136, -157), (207, -79), (180, -37), (281, 16)]),
        ((136, 851), [(0, 0), (67, -103), (34, -188), (141, -172), (205, -65), (139, 20)]),
        ((812, 705), [(0, 0), (42, -111), (121, -150), (180, -249), (249, -219)]),
        ((370, 515), [(0, 0), (57, 44), (110, 28), (166, 76), (162, 146)]),
    ]:
        path = [
            (origin[0] + x + rng.uniform(-11, 11), origin[1] + y + rng.uniform(-11, 11))
            for x, y in nodes
        ]
        canvas.line(path, _mix(sky, blue, 0.97), 2.6)
        for i, pt in enumerate(path):
            radius = rng.uniform(4.2, 8.3)
            canvas.circle(pt, radius + 4, sky, haze, 1.6)
            canvas.circle(pt, radius, star if i % 2 else gold)
    moon = (686, 716)
    canvas.circle(moon, 103, gold)
    canvas.circle((728, 686), 92, sky)
    for angle in (-0.47, 0, 0.47):
        _star(canvas, _polar(moon, 65, angle - 0.74), 15, 4, 0, star)
    for x, y in ((425, 256), (758, 965), (51, 488)):
        _star(canvas, (x, y), 20, 8, pi / 8, haze)
        canvas.circle((x, y), 6, gold)
    return canvas.image_rgb()


def _weave(image, seed, amplitude):
    """A periodic over-under grain at yarn scale, independent of the artwork."""
    size = image.width
    coords = np.arange(size, dtype=np.float32) / size
    threads = max(8, round(size / 3 / 2) * 2)
    warp = (coords * threads) % 1
    weft = (coords * threads + 0.37) % 1
    relief = np.cos(tau * warp[None, :]) * np.cos(tau * weft[:, None])
    relief += 0.4 * np.sin(tau * warp[None, :]) + 0.4 * np.sin(tau * weft[:, None])
    generator = np.random.default_rng(seed % (2**64))
    fine = generator.normal(0, 0.43, (size, size)).astype(np.float32)
    # Low-amplitude dyed-yarn variation also wraps at the repeat boundary.
    band_x = np.sin(tau * 29 * coords + generator.uniform(0, tau))[None, :]
    band_y = np.sin(tau * 37 * coords + generator.uniform(0, tau))[:, None]
    texture = (relief + fine + 0.14 * (band_x + band_y)) * amplitude
    color = np.asarray(image, dtype=np.float32) + texture[:, :, None]
    return Image.fromarray(np.clip(color, 0, 255).astype(np.uint8))


def tile(kind: str, colors: list[str], seed: int = 7, size: int = 1024) -> Image.Image:
    """Return one RGB repeat of a textile pattern in the supplied palette."""
    renderers = {
        "floral": _floral,
        "jacquard": _jacquard,
        "plaid": _plaid,
        "nautical": _nautical,
        "waves": _waves,
        "celestial": _celestial,
    }
    if kind not in renderers:
        raise ValueError(f"Unknown textile pattern: {kind!r}; available: {', '.join(KINDS)}")
    if not isinstance(size, int) or size < 16:
        raise ValueError("Textile tile size must be an integer of at least 16 pixels")
    palette = _palette(kind, colors)
    image = renderers[kind](size, palette, Random(seed))
    return _weave(image, seed, 1.6 if kind in ("jacquard", "plaid") else 0.9)
