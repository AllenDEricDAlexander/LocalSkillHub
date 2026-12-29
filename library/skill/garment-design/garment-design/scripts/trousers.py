"""Four-piece tailored trousers, from shorts to wide-leg and cargo styles.

Coordinates and pattern lengths are in centimetres. The common crotch vertex
joins the upper front and back rise seams to the two separate leg inseams.
The waistband consists of four corresponding curved panels.
"""

import itertools
import math
from bisect import bisect_left, bisect_right


def _smooth(value):
    value = max(0.0, min(1.0, value))
    return value * value * (3.0 - 2.0 * value)


def _mix(first, second, weight):
    return first + (second - first) * weight


def _ellipse(circumference, ratio):
    """Return the lateral and sagittal semiaxes using Ramanujan's perimeter."""
    factor = math.pi * (3.0 * (1.0 + ratio) - math.sqrt((3.0 + ratio) * (1.0 + 3.0 * ratio)))
    lateral = circumference / factor
    return lateral, lateral * ratio


def _samples(start, end, divisions):
    return [_mix(start, end, index / divisions) for index in range(divisions + 1)]


def _gaussian(value, center, width):
    return math.exp(-(((value - center) / width) ** 2))


class _TrouserShape:
    def __init__(self, options):
        self.waist = float(options.get("waist", 72))
        self.hip = float(options.get("hip", 96))
        self.ease = float(options.get("ease", 8))
        self.length = float(options.get("length", 100))
        self.rise = float(options.get("rise", 28))
        self.hem = float(options.get("hem", 44))
        self.pocket = options.get("pocket", "slant")
        self.pleats = int(options.get("pleats", 0))
        if min(self.waist, self.hip + self.ease, self.hem) <= 0:
            raise ValueError("Trouser circumferences must be positive.")
        if self.rise < 8.0 or self.length <= self.rise:
            raise ValueError("Trouser length must exceed a rise of at least 8 cm.")

        self.band = min(4.0, self.rise * 0.145)
        self.hip_depth = self.rise * 0.59
        self.inseam = self.length - self.rise

        waist_ease = min(4.0, max(1.2, self.ease * 0.25))
        self.waist_a, self.waist_b = _ellipse(self.waist + waist_ease, 0.72)
        self.hip_a, self.hip_b = _ellipse(self.hip + self.ease, 0.70)
        self.body_waist = _ellipse(self.waist, 0.72)
        self.body_hip = _ellipse(self.hip, 0.70)

        # Each explicit front pleat takes up part of the front waist allowance.
        # Its depth and footprint depend on the available fullness per fold.
        waist_to_hip = max(0.0, self.hip + self.ease - self.waist - waist_ease)
        fullness = (waist_to_hip * 0.10 + self.ease * 0.20) / (2 * max(1, self.pleats))
        self.pleat_depth = min(self.hip_a * 0.07, max(0.20, fullness * 0.40))
        self.pleat_width = max(0.027, min(0.061, self.pleat_depth / self.hip_a))

        # At the crotch each leg starts at the body's vertical centre line.
        # A full leg cross-section is a half-width front/back ellipse.
        self.thigh_a = self.hip_a * 0.485
        self.thigh_b = self.hip_b * 0.73
        self.hem_a, self.hem_b = _ellipse(self.hem, 0.82)

        # The knee stays relatively broad for wide-leg cuts and narrows more
        # quickly for slim cuts, with a continuous profile on both sides.
        knee_fraction = 0.63 if self.hem_a >= self.thigh_a else 0.72
        self.knee_a = _mix(self.thigh_a, self.hem_a, knee_fraction)
        self.knee_b = _mix(self.thigh_b, self.hem_b, knee_fraction)

    def _leg_section(self, depth):
        progress = (depth - self.rise) / self.inseam
        knee = 0.48
        if progress <= knee:
            weight = _smooth(progress / knee)
            a = _mix(self.thigh_a, self.knee_a, weight)
            b = _mix(self.thigh_b, self.knee_b, weight)
        else:
            weight = _smooth((progress - knee) / (1.0 - knee))
            a = _mix(self.knee_a, self.hem_a, weight)
            b = _mix(self.knee_b, self.hem_b, weight)

        # Keep the two legs distinct even for especially broad cuffs.
        # In slim trousers their centre lines remain in a natural position.
        gap = self.hip_a * 0.055 * _smooth(progress / 0.18)
        natural_center = self.thigh_a + self.hip_a * 0.045 * _smooth(progress)
        center = max(natural_center, a + gap)
        return center - a, center + a, b

    def _front_pleats(self, depth, across, face):
        """Shape the specified waist tucks; drape elsewhere belongs to cloth."""
        if face != -1 or not self.pleats or depth <= self.band or depth >= self.rise:
            return 0.0
        under_band = _smooth((depth - self.band) / max(0.65, self.pleat_depth))
        released = 1.0 - _smooth((depth - self.band - self.pleat_depth) / (self.rise * 0.61))
        envelope = 4.0 * across * (1.0 - across)
        locations = (0.42,) if self.pleats == 1 else (0.29, 0.49)
        displacement = 0.0
        for location in locations:
            center = location + self.pleat_width * _smooth((depth - self.band) / self.rise)
            ridge = _gaussian(across, center, self.pleat_width)
            turn = _gaussian(across, center + self.pleat_width * 1.18, self.pleat_width * 1.08)
            displacement += self.pleat_depth * (ridge - 0.70 * turn)
        return displacement * under_band * released * envelope

    def point(self, side, face, depth, across):
        """Evaluate one of the four panels, from its inner seam to outer seam.

        side is -1 (wearer's right) or +1 (wearer's left in a front view);
        face is -1 for front and +1 for back. depth grows downward.
        """
        phi = math.pi * across
        y_side = 0.25 * _smooth(depth / self.rise)

        if depth < self.rise:
            weight = _smooth(depth / self.hip_depth)
            outer = _mix(self.waist_a, self.hip_a, weight)
            torso_b = _mix(self.waist_b, self.hip_b, weight)
            transition = _smooth((depth - self.hip_depth) / (self.rise - self.hip_depth))
            outer = _mix(outer, 2.0 * self.thigh_a, transition)

            # Upper sections form the quarter ellipse of the torso. Through
            # the rise they turn into half-leg ellipses, closing at the crotch.
            torso_x = outer * math.sin(phi / 2.0)
            leg_x = outer * (1.0 - math.cos(phi)) / 2.0
            x = _mix(torso_x, leg_x, transition)

            torso_asym = 0.91 if face == -1 else 1.09
            leg_asym = 0.94 if face == -1 else 1.06
            torso_y = torso_b * torso_asym * math.cos(phi / 2.0)
            leg_y = self.thigh_b * leg_asym * math.sin(phi)
            y_radius = _mix(torso_y, leg_y, transition)
        else:
            inside, outside, b = self._leg_section(depth)
            x = _mix(inside, outside, (1.0 - math.cos(phi)) / 2.0)
            asym = 0.94 if face == -1 else 1.06
            y_radius = b * asym * math.sin(phi)

        y_radius += self._front_pleats(depth, across, face)
        if across == 1.0:
            # Avoid tiny trigonometric mismatch when sewing the side seam.
            y_radius = 0.0
        if depth >= self.rise and across == 0.0:
            y_radius = 0.0
        return side * x, y_side + face * y_radius, -depth

    def normal(self, side, face, depth, across):
        """Outward panel normal, evaluated from adjacent surface points."""
        delta = 0.0005
        t0 = max(0.0, across - delta)
        t1 = min(1.0, across + delta)
        h0 = max(0.0, depth - delta)
        h1 = min(self.length, depth + delta)
        tangent_start = self.point(side, face, depth, t0)
        tangent_end = self.point(side, face, depth, t1)
        vertical_start = self.point(side, face, h0, across)
        vertical_end = self.point(side, face, h1, across)
        tangent = tuple(end - start for start, end in zip(tangent_start, tangent_end))
        vertical = tuple(end - start for start, end in zip(vertical_start, vertical_end))
        normal = (
            tangent[1] * vertical[2] - tangent[2] * vertical[1],
            tangent[2] * vertical[0] - tangent[0] * vertical[2],
            tangent[0] * vertical[1] - tangent[1] * vertical[0],
        )
        norm = math.sqrt(sum(value * value for value in normal))
        if norm < 1e-14:
            return 0.0, float(face), 0.0
        return tuple(value * side * face / norm for value in normal)

    def offset(self, side, face, depth, across, distance):
        point = self.point(side, face, depth, across)
        normal = self.normal(side, face, depth, across)
        return tuple(value + distance * component for value, component in zip(point, normal))

    def side_offset(self, side, depth, around, distance):
        """Side around=0 is the outer seam; positive values run to the front."""
        face = -1 if around >= 0.0 else 1
        return self.offset(side, face, depth, 1.0 - abs(around), distance)


def _clearance_sections(shape, depth):
    """Sample the garment slices within a vertical collision clearance."""
    sections = []
    across = _samples(0.0, 1.0, 60)
    for offset in (-1.2, -0.6, 0.0, 0.6, 1.2):
        h = min(shape.length, max(0.0, depth + offset))
        front = [shape.point(1, -1, h, t) for t in across]
        back = [shape.point(1, 1, h, t) for t in across]
        sections.append(([p[0] for p in front], [p[1] for p in front], [p[1] for p in back]))
    return sections


def _inside_sections(x, y, sections, torso, gap):
    # Check an entire clearance square within each nearby horizontal slice.
    # This is conservative even when the waist-to-crotch section is concave.
    low, high = x - gap, x + gap
    if torso:
        low, high = (0.0 if low <= 0.0 <= high else min(abs(low), abs(high)), max(abs(low), abs(high)))
    for xs, front, back in sections:
        if low < xs[0] or high > xs[-1]:
            return False
        first = max(0, bisect_right(xs, low) - 1)
        last = min(len(xs) - 1, bisect_left(xs, high))
        if y - gap < max(front[first : last + 1]) or y + gap > min(back[first : last + 1]):
            return False
    return True


def _fit_proxy_ring(shape, depth, cx, cy, a, b, torso):
    """Fit a body-derived ring inside the fabric; shrink only if necessary."""
    sections = _clearance_sections(shape, depth)
    gap = 1.32
    angles = [(math.cos(math.tau * k / 32), math.sin(math.tau * k / 32)) for k in range(32)]
    if not torso:
        inner = max(section[0][0] for section in sections) + gap
        outer = min(section[0][-1] for section in sections) - gap
        if inner >= outer:
            return None
        reserve = min(a * 0.42, (outer - inner) * 0.30)
        cx = max(inner + reserve, min(outer - reserve, cx))
        if not _inside_sections(cx, cy, sections, torso, gap):
            cx = (inner + outer) / 2.0

    def coords(scale):
        return [(cx + a * scale * u, cy + b * scale * v, -depth) for u, v in angles]

    def fits(scale):
        return all(_inside_sections(x, y, sections, torso, gap) for x, y, _ in coords(scale))

    if fits(1.0):
        return coords(1.0)
    if not fits(0.0):
        return None
    low, high = 0.0, 1.0
    for _ in range(11):
        middle = (low + high) / 2.0
        if fits(middle):
            low = middle
        else:
            high = middle
    if min(a, b) * low < 0.30:
        return None
    return coords(low)


def _leg_body_radii(shape, progress):
    """Proportions of upper thigh, knee, calf and ankle, independent of hems."""
    landmarks = ((0.0, 0.44, 0.66), (0.46, 0.25, 0.35), (0.67, 0.30, 0.40), (1.0, 0.18, 0.25))
    progress = max(0.0, min(1.0, progress))
    for (start, a0, b0), (end, a1, b1) in itertools.pairwise(landmarks):
        if progress <= end:
            weight = _smooth((progress - start) / (end - start))
            return shape.body_hip[0] * _mix(a0, a1, weight), shape.body_hip[1] * _mix(b0, b1, weight)
    return shape.body_hip[0] * landmarks[-1][1], shape.body_hip[1] * landmarks[-1][2]


def _add_collision_proxy(d, shape):
    """Approximate the lower body when the caller has no actual body mesh."""
    hip_start, hip_end = 1.4, shape.rise * 0.84
    torso_rings = []
    for depth in _samples(hip_start, hip_end, max(8, math.ceil((hip_end - hip_start) / 1.5))):
        weight = _smooth(depth / shape.hip_depth)
        a = _mix(shape.body_waist[0], shape.body_hip[0], weight)
        b = _mix(shape.body_waist[1], shape.body_hip[1], weight)
        center_y = 0.25 * _smooth(depth / shape.rise) + b * 0.035
        ring = _fit_proxy_ring(shape, depth, 0.0, center_y, a, b, torso=True)
        if ring is None:
            break
        torso_rings.append(ring)
    if len(torso_rings) >= 2:
        d.support("Lower-body waist and hips", torso_rings)

    leg_start = shape.rise * 0.73
    leg_end = shape.length - 1.4
    body_inseam = max(shape.inseam, shape.rise * 2.45)
    leg_rings = []
    for depth in _samples(leg_start, leg_end, max(8, math.ceil((leg_end - leg_start) / 1.6))):
        progress = max(0.0, (depth - shape.rise) / body_inseam)
        a, b = _leg_body_radii(shape, progress)
        center_x = shape.body_hip[0] * (0.49 + 0.055 * _smooth(progress))
        center_y = 0.25 * _smooth(depth / shape.rise) + b * 0.035
        ring = _fit_proxy_ring(shape, depth, center_x, center_y, a, b, torso=False)
        if ring is None:
            break
        leg_rings.append(ring)
    if len(leg_rings) >= 2:
        d.support("Lower-body left leg", leg_rings)
        # Reverse the reflected ring to retain the same outward winding.
        d.support(
            "Lower-body right leg", [[(-x, y, z) for x, y, z in reversed(row)] for row in leg_rings]
        )


def _pattern_for(grid):
    """Lay out curved rows by their surface arc length, aligning outer seams."""
    pattern = []
    origin_z = grid[0][0][2]
    for row in grid:
        distances = [0.0]
        for first, second in itertools.pairwise(row):
            distances.append(distances[-1] + math.dist(first, second))
        outer_x = abs(row[-1][0])
        pattern.append([(outer_x - distances[-1] + x, row[0][2] - origin_z) for x in distances])
    return pattern


def _stitch_across(d, shape, name, side, face, depth, start=0.0, end=1.0, distance=0.075):
    points = [shape.offset(side, face, depth, t, distance) for t in _samples(start, end, 32)]
    d.curve(name, points, 0.045, "thread")


def _add_belt_loop(d, shape, label, side, face, across):
    heights = _samples(0.22, shape.band + 0.72, 10)
    strip = []
    parameters = []
    for index, depth in enumerate(heights):
        progress = index / (len(heights) - 1)
        p0 = shape.point(side, face, depth, across - 0.01)
        p1 = shape.point(side, face, depth, across + 0.01)
        width = min(0.05, 0.54 / (math.dist(p0, p1) / 0.02))
        lift = 0.15 + progress * (1.0 - progress)
        positions = [across - width, across, across + width]
        parameters.append(positions)
        strip.append([shape.offset(side, face, depth, t, lift) for t in positions])
    d.patch(label, strip, "main")
    for edge in (0, 2):
        points = []
        for index, depth in enumerate(heights):
            progress = index / (len(heights) - 1)
            lift = 0.205 + progress * (1.0 - progress)
            points.append(shape.offset(side, face, depth, parameters[index][edge], lift))
        d.curve(label + " topstitch " + str(edge), points, 0.041, "thread")
    for index, end_name in ((0, "top"), (-1, "bottom")):
        points = [shape.offset(side, face, heights[index], t, 0.205) for t in parameters[index]]
        d.curve(label + " bar tack " + end_name, points, 0.048, "thread")


def _add_fly(d, shape):
    side, face = 1, -1
    button_depth = shape.band * 0.48
    button_center = shape.offset(side, face, button_depth, 0.015, 0.17)
    d.button(
        "Waist fastening button",
        button_center,
        shape.normal(side, face, button_depth, 0.015),
        0.58,
        0.25,
        "metal",
    )

    start = shape.band + 0.35
    end = min(shape.rise - 1.1, start + min(12.5, shape.rise * 0.48))
    for index, width in enumerate((0.105, 0.124)):
        points = []
        for fraction in _samples(0.0, 1.0, 40):
            depth = _mix(start, end + index * 0.26, fraction)
            across = 0.025 + width * (1.0 - _smooth((fraction - 0.65) / 0.35))
            points.append(shape.offset(side, face, depth, across, 0.09))
        d.curve("Fly J-stitch " + str(index + 1), points, 0.055, "thread")

    # The fly curves merge visually into the stitched lower rise. The back
    # rise has a longer construction seam, continuing from the waistband.
    if end < shape.rise - 0.65:
        lower_rise = [
            shape.offset(side, face, h, 0.027, 0.080) for h in _samples(end, shape.rise - 0.65, 22)
        ]
        d.curve("Front lower rise stitch", lower_rise, 0.044, "thread")
    rear_rise = [
        shape.offset(side, 1, h, 0.023, 0.080)
        for h in _samples(shape.band + 0.24, shape.rise - 0.65, 42)
    ]
    d.curve("Back rise topstitch", rear_rise, 0.044, "thread")


def _add_slant_pocket(d, shape, side, label):
    face = -1
    start = shape.band + 0.4
    end = min(shape.rise - 0.65, start + min(13.0, shape.rise * 0.48))
    parameters = []
    for progress in _samples(0.0, 1.0, 25):
        depth = _mix(start, end, progress)
        across = _mix(0.61, 0.971, progress)
        parameters.append((depth, across))
    # A low, broad facing and a narrow dark mouth follow the diagonal opening.
    welt = []
    for depth, across in parameters:
        welt.append(
            [shape.offset(side, face, depth, across + width, 0.15) for width in (-0.030, -0.006, 0.012)]
        )
    d.patch(label + " slant pocket facing", welt, "main")
    mouth = [shape.offset(side, face, depth, across + 0.012, 0.19) for depth, across in parameters]
    stitch = [shape.offset(side, face, depth, across - 0.028, 0.20) for depth, across in parameters]
    d.curve(label + " slant pocket mouth", mouth, 0.10, "trim")
    d.curve(label + " slant pocket stitch", stitch, 0.045, "thread")


def _add_cargo_pocket(d, shape, side, label):
    # Position the pocket at the upper thigh, shifting upward on short cuts.
    bottom = min(shape.length - 2.0, shape.rise + min(23.0, shape.inseam * 0.48 + 4.0))
    pocket_height = min(17.0, max(7.0, (shape.length - shape.band) * 0.29), bottom - shape.band - 1.1)
    top = bottom - pocket_height

    def around_for(horizontal, vertical):
        inset = 0.085 * _smooth((vertical - 0.83) / 0.17)
        return _mix(-0.18 + inset, 0.68 - inset, horizontal)

    def lift_for(horizontal, vertical):
        vertical = max(0.0, min(1.0, vertical))
        horizontal = max(0.0, min(1.0, horizontal))
        dome = 16.0 * horizontal * (1.0 - horizontal) * vertical * (1.0 - vertical)
        return 0.16 + dome * 0.80

    def body_point(horizontal, vertical, extra=0.0):
        depth = top + pocket_height * vertical
        around = around_for(horizontal, vertical)
        return shape.side_offset(side, depth, around, lift_for(horizontal, vertical) + extra)

    body = [[body_point(u, v) for u in _samples(0.0, 1.0, 18)] for v in _samples(0.0, 1.0, 20)]
    d.patch(label + " cargo pocket body", body, "main")
    for edge, points in (
        ("rear", [body_point(0.025, v, 0.055) for v in _samples(0.08, 0.98, 24)]),
        ("front", [body_point(0.975, v, 0.055) for v in _samples(0.08, 0.98, 24)]),
        ("bottom", [body_point(u, 0.975, 0.055) for u in _samples(0.025, 0.975, 24)]),
    ):
        d.curve(label + " cargo pocket " + edge + " stitch", points, 0.045, "thread")

    flap_depth = min(4.6, pocket_height * 0.32)

    def flap_values(horizontal, vertical):
        center_tip = 0.40 * (1.0 - abs(2.0 * horizontal - 1.0))
        depth = top - 0.64 + vertical * (flap_depth + 0.64 + center_tip)
        around = _mix(-0.205, 0.705, horizontal)
        corresponding_u = (around + 0.18) / 0.86
        corresponding_v = (depth - top) / pocket_height
        # The flap is stitched against the leg above the mouth, then overlaps
        # the loaded pocket face. Keep its anchored edge low on the fabric.
        if depth <= top:
            lift = _mix(0.15, 0.31, _smooth((depth - top + 0.64) / 0.64))
        else:
            lift = lift_for(corresponding_u, corresponding_v) + 0.15
        return depth, around, lift

    def flap_point(horizontal, vertical, extra=0.0):
        depth, around, lift = flap_values(horizontal, vertical)
        return shape.side_offset(side, depth, around, lift + extra)

    flap = [[flap_point(u, v) for u in _samples(0.0, 1.0, 18)] for v in _samples(0.0, 1.0, 8)]
    d.patch(label + " cargo pocket flap", flap, "main")
    flap_top = [flap_point(u, 0.04, 0.055) for u in _samples(0.025, 0.975, 28)]
    d.curve(label + " cargo flap attachment stitch", flap_top, 0.045, "thread")
    flap_stitch = [flap_point(u, 0.91, 0.055) for u in _samples(0.025, 0.975, 28)]
    d.curve(label + " cargo flap stitch", flap_stitch, 0.052, "thread")

    button_h, button_around, button_lift = flap_values(0.52, 0.64)
    button_face = -1 if button_around >= 0.0 else 1
    button_t = 1.0 - abs(button_around)
    button = shape.offset(side, button_face, button_h, button_t, button_lift + 0.13)
    d.button(
        label + " cargo flap snap",
        button,
        shape.normal(side, button_face, button_h, button_t),
        0.35,
        0.18,
        "metal",
    )


def trousers(d, o):
    """Draft pants with a closed rise, two separate legs, and optional pockets."""
    shape = _TrouserShape(o)
    columns = 40
    across = _samples(0.0, 1.0, columns)
    upper_rows = _samples(shape.band, shape.rise, max(12, math.ceil((shape.rise - shape.band) / 1.1)))
    lower_rows = _samples(shape.rise, shape.length, max(8, math.ceil(shape.inseam / 2.0)))
    body_rows = upper_rows + lower_rows[1:]
    crotch_row = len(upper_rows) - 1
    band_rows = _samples(0.0, shape.band, 5)

    body_panels = {}
    band_panels = {}

    for side in (-1, 1):
        side_name = "Right" if side == -1 else "Left"
        for face in (-1, 1):
            face_name = "front" if face == -1 else "back"
            part = side_name + " " + face_name
            body_grid = [[shape.point(side, face, depth, t) for t in across] for depth in body_rows]
            band_grid = [[shape.point(side, face, depth, t) for t in across] for depth in band_rows]
            key = (side, face)
            body_panels[key] = d.panel(part + " leg", body_grid, _pattern_for(body_grid), "main")
            band_panels[key] = d.panel(
                part + " waistband",
                band_grid,
                _pattern_for(band_grid),
                "main",
                pins=[(0, col) for col in range(columns + 1)],
            )
            d.sew(part + " waist seam", band_panels[key], "bottom", body_panels[key], "top")

            _stitch_across(d, shape, part + " waistband topstitch", side, face, 0.30)
            _stitch_across(d, shape, part + " waistband bottom stitch", side, face, shape.band - 0.30)
            _stitch_across(
                d,
                shape,
                part + " cuff stitch",
                side,
                face,
                shape.length - min(1.1, shape.inseam * 0.31),
            )

        front = (side, -1)
        back = (side, 1)
        d.sew(side_name + " outer leg seam", body_panels[front], "right", body_panels[back], "right")
        d.sew(
            side_name + " waistband side seam", band_panels[front], "right", band_panels[back], "right"
        )
        inseam = [(row, 0) for row in range(crotch_row, len(body_rows))]
        d.sew(side_name + " inseam", body_panels[front], inseam, body_panels[back], inseam)

        side_stitch = [
            shape.offset(side, -1, h, 0.985, 0.075)
            for h in _samples(shape.band + 0.25, shape.length - 0.35, 80)
        ]
        d.curve(side_name + " outseam topstitch", side_stitch, 0.052, "thread")

        _add_belt_loop(d, shape, side_name + " front belt loop", side, -1, 0.39)
        _add_belt_loop(d, shape, side_name + " rear belt loop", side, 1, 0.28)
        _add_belt_loop(d, shape, side_name + " side-back belt loop", side, 1, 0.83)

        if shape.pocket in ("slant", "cargo"):
            _add_slant_pocket(d, shape, side, side_name)
        if shape.pocket == "cargo":
            _add_cargo_pocket(d, shape, side, side_name)

    rise_edge = [(row, 0) for row in range(crotch_row + 1)]
    for face, name in ((-1, "Front"), (1, "Back")):
        d.sew(
            name + " rise seam", body_panels[(-1, face)], rise_edge, body_panels[(1, face)], rise_edge
        )
        d.sew(
            name + " waistband centre seam",
            band_panels[(-1, face)],
            "left",
            band_panels[(1, face)],
            "left",
        )

    _add_fly(d, shape)
    _add_collision_proxy(d, shape)
