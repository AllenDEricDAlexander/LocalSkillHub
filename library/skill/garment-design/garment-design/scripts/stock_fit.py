"""Prove stock-size comparison inputs, then measure unsmoothed cloth in metres.

Call from the job's solver/exporter. This module never edits a body or pattern.
A declared input digest is useful only when calculated from the arrays actually
used by the solver, not from a size label, file name or list of design goals.
"""

from hashlib import sha256
from itertools import product
import json
import numpy as np


def digest(**parts):
    """Stable, named fingerprint of arrays, asset bytes and JSON metadata."""
    if not parts:
        raise ValueError("A fingerprint needs actual inputs")
    result = sha256()
    for key, value in sorted(parts.items()):
        if isinstance(value, np.ndarray):
            if value.dtype.kind not in "biuf" or value.size == 0 or not np.isfinite(value).all():
                raise ValueError(f"Use nonempty finite numeric arrays for {key}")
            data = np.ascontiguousarray(value, dtype=value.dtype.newbyteorder("<"))
            kind = (data.dtype.str, data.shape)
            payload = memoryview(data).cast("B")
        elif isinstance(value, bytes):
            kind, payload = "bytes", value
        else:
            kind = "json"
            payload = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
        header = json.dumps([key, kind, len(payload)], separators=(",", ":")).encode()
        result.update(len(header).to_bytes(8, "little"))
        result.update(header)
        result.update(payload)
    return result.hexdigest()


def verify_matrix(rows, *, bodies, sizes, conditions):
    """Validate a complete factorial design. Return provenance plus fit failures.

    'rest' includes every cut and accessory size. 'material' also includes the
    print and orientation. 'action' is the common motion plan, 'pose' the actual
    unscaled skeleton/skin trajectory for one wearer. 'boundary' includes all
    common anchors, preroll and initial state within the pair. Each condition has
    its own 'solve', hashed from the raw, time-varying fabric vertices.
    """
    axes = tuple(tuple(x) for x in (bodies, sizes, conditions))
    if any(not a or len(set(a)) != len(a) for a in axes):
        raise ValueError("Expected unique, nonempty axes of the comparison")
    expected = set(product(*axes))
    seen, hashes, failed, duplicate_trajectories = set(), {}, [], []
    def agree(key, value):
        if value is None or value == "" or isinstance(value, float) and not np.isfinite(value):
            raise ValueError(f"Missing or invalid {key}")
        if key in hashes and hashes[key] != value:
            raise ValueError(f"Mismatch in {key}")
        hashes[key] = value
    for row in rows:
        b, s, c = key = (row["body"], row["size"], row["condition"])
        if key not in expected or key in seen:
            raise ValueError(f"Unexpected or repeated case {key}")
        seen.add(key)
        for k in ("material", "action", "fps", "frames"):
            agree((k,), row[k])
        if row["fps"] <= 0 or row["frames"] < 2:
            raise ValueError(f"Invalid time base for {key}")
        agree(("body_geometry", b), row["body_geometry"])
        agree(("pose", b), row["pose"])
        agree(("rest", s), row["rest"])
        agree(("boundary", b, s), row["boundary"])
        # Store deliberate failures, without turning them into passes or
        # requiring already-failed garments to have a fabricated motion cache.
        if row.get("failure"):
            failed.append(dict(case=list(key), reason=str(row["failure"])))
            continue
        solve = row.get("solve")
        if not solve:
            raise ValueError(f"Missing solved vertices for {key}")
        if ("trajectory", b, s, solve) in hashes:
            raise ValueError(f"Identical motion reused between conditions at {b}, {s}")
        hashes[("trajectory", b, s, solve)] = c
        prev = hashes.setdefault(("seen", s, c, solve), b)
        if prev != b:
            duplicate_trajectories.append([prev, b, s, c])
    if seen != expected:
        raise ValueError(f"Missing cases: {sorted(expected - seen)}")
    cuts = {s: hashes[("rest", s)] for s in axes[1]}
    if len(set(cuts.values())) != len(cuts):
        raise ValueError("Different size labels on an identical pattern")
    sources = {b: hashes[("body_geometry", b)] for b in axes[0]}
    if len(set(sources.values())) != len(sources):
        raise ValueError("Same body geometry under multiple names")
    return dict(cases=len(seen), frames=hashes[("frames",)], fps=hashes[("fps",)],
                rest_by_size=cuts, geometry_by_body=sources, failures=failed,
                identical_motion_for_review=duplicate_trajectories)


def measure(points, faces, hem, reference, fps):
    """Return per-frame signals and an aligned (frame, internal edge) angle array.

    points: F × V × 3 material vertices in world metres. faces: quads with
    consistent winding, or triangles. hem: a one-dimensional selection of
    material indices. reference: F × 4 × 4 rigid local-to-world transforms
    with local X across the wearer. Keep the same topology across subjects.
    """
    from bending import neighbors
    xyz = np.asarray(points, dtype=float)
    f = np.asarray(faces)
    ids = np.asarray(hem)
    r = np.asarray(reference, dtype=float)
    if (xyz.ndim != 3 or xyz.shape[2] != 3 or len(xyz) < 2 or r.shape != (len(xyz), 4, 4)
            or f.ndim != 2 or f.shape[1] not in (3, 4) or not len(f)
            or ids.ndim != 1 or len(ids) < 2 or not 0 < fps < 1.e5
            or not np.isfinite(xyz).all() or not np.isfinite(r).all()):
        raise ValueError("Invalid cloth motion inputs")
    for indices in (f, ids):
        if indices.dtype.kind not in "iu" or indices.min() < 0 or indices.max() >= xyz.shape[1]:
            raise ValueError("Material index outside cloth")
    rot = r[:, :3, :3]
    if (not np.allclose(np.swapaxes(rot, 1, 2) @ rot, np.eye(3), atol=1e-6, rtol=0)
            or not np.allclose(np.linalg.det(rot), 1, atol=1e-6, rtol=0)
            or not np.allclose(r[:, 3, :], [0, 0, 0, 1])):
        raise ValueError("Use a proper rigid transform, without camera scaling or reflection")
    edges = neighbors(f)
    if edges.shape[1] == 0:
        raise ValueError("No shared material edges")
    left, right = edges[:2]
    angles = np.empty((len(xyz), len(left)), dtype="f4")
    for i, x in enumerate(xyz):
        p = x[f]
        # Diagonal cross product for quads, ordinary cross for triangles.
        normal = np.cross(p[:, 2] - p[:, 0], p[:, -1] - p[:, 1] if p.shape[1] == 4
                          else p[:, 0] - p[:, 1])
        norm = np.linalg.norm(normal, axis=1)
        if np.any(norm < 1.e-13):
            raise ValueError(f"Degenerate material face in frame {i}")
        normal /= norm[:, None]
        cosines = np.einsum("ij,ij->i", normal[left], normal[right])
        angles[i] = np.degrees(np.arccos(np.clip(cosines, -1., 1.)))
    local = (xyz[:, ids] - r[:, None, :3, 3]) @ rot
    delta = np.linalg.norm(np.diff(local, axis=0), axis=-1)
    return dict(
        width_cm=np.ptp(local[:, :, 0], axis=1)*100,
        ground_clearance_cm=xyz[:, ids, 2].min(1)*100,
        mean_bend_deg=angles.mean(1),
        p90_bend_deg=np.percentile(angles, 90, axis=1),
        mean_bend_change_deg=np.abs(angles - angles[0]).mean(1),
        mean_speed_cm_s=np.r_[0., delta.mean(1)*fps*100],
        max_excursion_cm=np.linalg.norm(local-local[0], axis=-1).max(1)*100,
    ), angles



def fixed_opening(seam, samples, gap=0., *, tolerance=1.e-8):
    """Test a closed rigid convex seam against a section or a swept point cloud.

    Both inputs are coplanar 2-D metric coordinates in the fixture frame. Rows
    of seam must be in sewing order, without repeating the first point. Rows of
    samples come from intersections with the actual body, not its bounding box.
    The signed slack is the minimum inward *normal* clearance over all edges
    after deducting gap. It need not equal the slack on sampled radial rays.
    This is a containment test only, never an elastic fit or a comfort measure.
    """
    s, p = (np.asarray(x, dtype=np.float64) for x in (seam, samples))
    if (any(q.ndim != 2 or q.shape[1] != 2 or len(q) < 3 or not np.isfinite(q).all()
            for q in (s, p)) or not np.isfinite([gap, tolerance]).all()
            or gap < 0 or tolerance < 0):
        raise ValueError("Use finite plane sections and nonnegative gap and tolerance")
    d = np.roll(s, -1, axis=0) - s
    lengths = np.linalg.norm(d, axis=1)
    twice_area = np.sum((s[:, 0] - s[0, 0]) * d[:, 1] - (s[:, 1] - s[0, 1]) * d[:, 0])
    if (lengths.min() <= tolerance or abs(twice_area) <= tolerance * lengths.sum()
            or len(np.unique(s, axis=0)) != len(s) or np.linalg.matrix_rank(p-p[0]) < 2):
        raise ValueError("A closed loop and a nondegenerate body section are required")
    normal = np.sign(twice_area) * np.column_stack((d[:, 1], -d[:, 0])) / lengths[:, None]
    base = s.mean(axis=0)
    limit = np.einsum('ij,ij->i', normal, s-base)
    # Bounded scratch space for scans containing many frames or a dense seam.
    furthest = np.full(len(s), -np.inf)
    witness = np.zeros(len(s), dtype=np.int64)
    block = max(1, (1 << 18) // len(s))
    for start in range(0, len(s), block):
        if np.any((s[start:start+block]-base) @ normal.T > limit + max(tolerance, 1.e-12)):
            raise ValueError("Use a convex fixed seam in perimeter order")
    for start in range(0, len(p), block):
        dots = (p[start:start+block]-base) @ normal.T
        indices = dots.argmax(axis=0)
        values = dots[indices, np.arange(len(s))]
        update = values > furthest
        furthest[update], witness[update] = values[update], indices[update] + start
    slack = limit - furthest - gap
    i = int(np.argmin(slack))
    return dict(fits=bool(slack[i] >= -tolerance), margin=float(slack[i]),
                minimum_clearance=float(limit[i]-furthest[i]), gap=float(gap),
                limiting_edge=i, limiting_sample=int(witness[i]),
                outward_normal=normal[i].tolist(), infringed_edges=np.flatnonzero(slack < -tolerance).tolist())


def support_pair(unsupported, supported, *, added, common):
    """Check recorded solver inputs and the exact list of added collision meshes.

    Pass plain dictionaries. The listed common fields hold fingerprints of
    actual numerical inputs or scalar settings. A collider record needs a
    unique name and a fingerprint of the animated mesh. Additional entries,
    such as friction and contact thickness, are compared on the common set.
    """
    added, common = tuple(added), tuple(common)
    if not common or not added or len(set(added)) != len(added):
        raise ValueError("Specify the common inputs and distinct support colliders")
    for k in common:
        if k not in unsupported or k not in supported or unsupported[k] is None or unsupported[k] != supported[k]:
            raise ValueError(f"Different or missing common input: {k}")
    a, b = unsupported.get("run_id"), supported.get("run_id")
    if not a or not b or a == b:
        raise ValueError("Separate solver invocations are required")
    def read(row):
        data = row.get("colliders", [])
        names = {}
        for entry in data:
            name = entry.get("name")
            if not name or name in names or not entry.get("mesh"):
                raise ValueError("Missing collider provenance or repeated collider name")
            names[name] = entry
        return names
    first, second = read(unsupported), read(supported)
    extra = set(added)
    if extra.intersection(first) or set(second) != set(first).union(extra):
        raise ValueError("Only the listed extra support colliders may change")
    if any(first[k] != second[k] for k in first):
        raise ValueError("A common collider changed")
    if list(first) != [k for k in second if k in first]:
        raise ValueError("Common collider order changed")
    return dict(common_colliders=list(first), added_colliders=list(added), run_ids=[a, b])


def edge_strain(rest, loaded, edges):
    """Dimensionless change of actual material edge length: (L - L0) / L0.

    Rest vertices have shape (V, 3). Loaded vertices have shape (V, 3) or
    (frames, V, 3). The caller supplies matching material indices, not projected
    lengths or a per-body reference. Negative means shortening. This is a
    kinematic quantity, not force, pressure or a comfort rating.
    """
    a, b, ix = map(np.asarray, (rest, loaded, edges))
    if a.ndim != 2 or a.shape[-1] != 3 or len(a) < 2:
        raise ValueError("Expected rest positions of shape [V, 3]")
    if b.ndim not in (2, 3) or not len(b) or b.shape[-2:] != a.shape:
        raise ValueError("Expected corresponding loaded positions")
    if any(x.dtype.kind not in 'iuf' or not np.isfinite(x).all() for x in (a, b)):
        raise ValueError("Use finite real coordinates")
    if ix.ndim != 2 or ix.shape[1] != 2 or not len(ix) or ix.dtype.kind not in 'iu':
        raise ValueError("Expected pairs of integer vertex indices")
    if ix.min() < 0 or ix.max() >= len(a):
        raise ValueError("Invalid vertex index")
    i, j = ix.T
    def lengths(x):
        x = x.astype(np.float64, copy=False)
        return np.linalg.norm(x[..., i, :] - x[..., j, :], axis=-1)
    natural = lengths(a)
    if not np.all(np.isfinite(natural) & (natural > 0)):
        raise ValueError("A rest edge has no measurable length")
    ratio = lengths(b) / natural
    if not np.isfinite(ratio).all():
        raise ValueError("Invalid loaded edge ratio")
    return ratio - 1.
