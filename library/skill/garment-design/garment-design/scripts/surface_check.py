"""Data-only surface availability checks, independent of character formats.

Only NumPy is required; Pillow is imported lazily for local image files. Inputs
are never edited, posed, resized or repaired. Reports contain measurements and
review hints, never an automatic suitability decision or a skin-tone classifier.
"""

from collections.abc import Mapping
from pathlib import Path

import numpy as np


def _image(texture):
    if isinstance(texture, (str, Path)):
        try:
            from PIL import Image
        except ImportError as exc:
            raise ImportError("Pillow is required only when texture is an image path") from exc
        with Image.open(texture) as image:
            pixels = np.asarray(image.convert("RGBA"))
    else:
        pixels = np.asarray(texture)
    if pixels.ndim != 3 or pixels.shape[2] not in (3, 4) or min(pixels.shape[:2]) == 0:
        raise ValueError("texture must be a nonempty H x W x RGB/RGBA array")
    if pixels.dtype == np.uint8:
        maximum = 255
    elif pixels.dtype == np.uint16:
        maximum = 65535
    elif pixels.dtype.kind == "f":
        maximum = 1.0
        if not np.isfinite(pixels).all() or np.any((pixels < 0) | (pixels > 1)):
            raise ValueError("texture values must be finite and in [0, 1]")
    else:
        raise ValueError("texture arrays must be uint8, uint16 or float in [0, 1]")
    if pixels.shape[2] == 3:
        alpha = np.full((*pixels.shape[:2], 1), maximum, dtype=pixels.dtype)
        pixels = np.concatenate((pixels, alpha), axis=2)
    return pixels


def _sample(pixels, uv, origin, wrap):
    if origin not in ("top-left", "bottom-left") or wrap not in ("repeat", "clamp"):
        raise ValueError("uv_origin must be top-left/bottom-left; wrap must be repeat/clamp")
    points = np.array(uv, dtype=float, copy=True)
    if origin == "bottom-left":
        points[:, 1] = 1 - points[:, 1]
    height, width = pixels.shape[:2]
    if wrap == "repeat":
        points %= 1
    else:
        np.clip(points, 0, 1, out=points)
    xy = points * [width, height] - 0.5
    lower = np.floor(xy).astype(np.int64)
    fraction = xy - lower
    x0, y0 = lower[:, 0], lower[:, 1]
    if wrap == "repeat":
        x1, y1 = (x0 + 1) % width, (y0 + 1) % height
        x0, y0 = x0 % width, y0 % height
    else:
        x1, y1 = np.clip(x0 + 1, 0, width - 1), np.clip(y0 + 1, 0, height - 1)
        x0, y0 = np.clip(x0, 0, width - 1), np.clip(y0, 0, height - 1)
    a = pixels[y0, x0] * (1 - fraction[:, 0, None]) + pixels[y0, x1] * fraction[:, 0, None]
    b = pixels[y1, x0] * (1 - fraction[:, 0, None]) + pixels[y1, x1] * fraction[:, 0, None]
    value = a * (1 - fraction[:, 1, None]) + b * fraction[:, 1, None]
    maximum = 255 if pixels.dtype == np.uint8 else 65535 if pixels.dtype == np.uint16 else 1
    return value / maximum


def _lab(rgb):
    linear = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    xyz = linear @ np.array(
        [[0.4124564, 0.2126729, 0.0193339], [0.3575761, 0.7151522, 0.1191920], [0.1804375, 0.0721750, 0.9503041]]
    )
    xyz /= [0.95047, 1.0, 1.08883]
    delta = 6 / 29
    value = np.where(xyz > delta**3, np.cbrt(xyz), xyz / (3 * delta**2) + 4 / 29)
    return np.stack((116 * value[:, 1] - 16, 500 * (value[:, 0] - value[:, 1]), 200 * (value[:, 1] - value[:, 2])), axis=1)


def _weld(xyz, tolerance):
    # Matching is analytical only. Exact duplicates are removed first so UV
    # splits do not create a quadratic bucket for coincident seam vertices.
    points, inverse = np.unique(xyz, axis=0, return_inverse=True)
    if tolerance == 0 or not len(points):
        return points, inverse
    parent = list(range(len(points)))

    def root(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    scaled = (points - points.min(axis=0)) / tolerance
    if not np.isfinite(scaled).all() or np.max(scaled, initial=0) > 2**62:
        raise ValueError("weld_tolerance is too small relative to the input coordinates")
    cells = np.floor(scaled).astype(np.int64)
    buckets = {}
    offsets = [(a, b, c) for a in (-1, 0, 1) for b in (-1, 0, 1) for c in (-1, 0, 1)]
    for i, (point, cell) in enumerate(zip(points, cells)):
        for offset in offsets:
            key = tuple(cell + offset)
            for j in buckets.get(key, ()):
                if np.linalg.norm(point - points[j]) <= tolerance:
                    parent[root(i)] = root(j)
        buckets.setdefault(tuple(cell), []).append(i)
    representative = np.array([root(i) for i in range(len(points))])
    unique, mapping = np.unique(representative, return_inverse=True)
    return points[unique], mapping[inverse]


def _topology(xyz, faces, tolerance):
    used, index = np.unique(faces, return_inverse=True)
    points, welded = _weld(xyz[used], tolerance)
    triangles = welded[index].reshape(-1, 3)
    collapsed = (triangles[:, 0] == triangles[:, 1]) | (triangles[:, 1] == triangles[:, 2]) | (triangles[:, 0] == triangles[:, 2])
    valid = np.flatnonzero(~collapsed)
    edges = np.sort(np.concatenate((triangles[valid][:, [0, 1]], triangles[valid][:, [1, 2]], triangles[valid][:, [2, 0]])), axis=1)
    face_ids = np.tile(valid, 3)
    unique, inverse, counts = np.unique(edges, axis=0, return_inverse=True, return_counts=True)
    order = np.argsort(inverse, kind="stable")
    start = np.cumsum(counts) - counts
    pairs = np.flatnonzero(counts == 2)
    neighbors = np.column_stack((face_ids[order[start[pairs]]], face_ids[order[start[pairs] + 1]]))
    return dict(points=points, triangles=triangles, edges=unique, inverse=inverse, counts=counts, edge_faces=face_ids, neighbors=neighbors, pair_edges=unique[pairs], collapsed=collapsed)


def _boundary_components(points, edges):
    if not len(edges):
        return []
    parent = {}

    def root(a):
        parent.setdefault(a, a)
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    for a, b in edges:
        parent[root(int(b))] = root(int(a))
    groups = {}
    for a, b in edges:
        groups.setdefault(root(int(a)), []).append((int(a), int(b)))
    result = []
    for group in groups.values():
        e = np.asarray(group)
        vertices, degree = np.unique(e, return_counts=True)
        p = points[vertices]
        result.append(dict(edge_count=len(e), closed_loop=bool(np.all(degree == 2)), length=float(np.linalg.norm(points[e[:, 0]] - points[e[:, 1]], axis=1).sum()), bounds=[p.min(axis=0).tolist(), p.max(axis=0).tolist()], center=p.mean(axis=0).tolist()))
    return sorted(result, key=lambda value: value["length"], reverse=True)


def _geometry(topology, mask):
    edge_selected = mask[topology["edge_faces"]]
    counts = np.bincount(topology["inverse"], weights=edge_selected.astype(int), minlength=len(topology["edges"]))
    boundary = counts == 1
    original = boundary & (topology["counts"] == 1)
    selection = boundary & (topology["counts"] > 1)
    points, edges = topology["points"], topology["edges"]
    length = lambda chosen: float(np.linalg.norm(points[edges[chosen, 0]] - points[edges[chosen, 1]], axis=1).sum())
    return dict(boundary_edge_count=int(original.sum()), boundary_length=length(original), boundary_components=_boundary_components(points, edges[original]), selection_border_edge_count=int(selection.sum()), selection_border_length=length(selection), nonmanifold_edge_count=int(np.sum((counts > 0) & (topology["counts"] > 2))), collapsed_face_count=int(np.sum(mask & topology["collapsed"])))


def _alpha(values, thresholds, areas=None):
    result = dict(sample_count=len(values), minimum=float(values.min()) if len(values) else None, median=float(np.median(values)) if len(values) else None, below=[])
    for threshold in thresholds:
        affected = values < threshold
        entry = dict(threshold=threshold, sample_count=int(affected.sum()), sample_fraction=float(affected.mean()) if len(values) else None)
        if areas is not None:
            entry["affected_area"] = float(areas[affected].sum())
            entry["area_fraction"] = float(areas[affected].sum() / areas.sum()) if areas.sum() else None
        result["below"].append(entry)
    return result


def check_surface(
    xyz,
    faces,
    *,
    uv=None,
    face_material=None,
    materials=None,
    regions=None,
    uv_origin="top-left",
    wrap="repeat",
    weld_tolerance=0.0,
    alpha_thresholds=(0.05, 0.5, 0.95),
    color_reference=None,
    color_difference_threshold=25.0,
    color_jump_threshold=25.0,
    color_alpha_threshold=0.5,
):
    """Return a JSON-compatible evidence report for an arbitrary triangle mesh.

    ``xyz`` is actual N x 3 geometry in caller-chosen units; ``faces`` is an
    integer F x 3 array. No units, anatomy, pose or expected region is inferred.
    ``uv`` is N x 2 or per-corner F x 3 x 2. ``face_material`` contains material
    keys per face (default 0); ``materials`` maps keys to dictionaries with
    optional ``texture`` (local path, uint8/uint16 or float RGB/RGBA image),
    ``rgba`` (factor, default white), ``uv_origin`` and ``wrap`` overrides.
    Textured faces require UVs. Missing image files fail explicitly.

    ``regions`` maps arbitrary names to F-element Boolean face masks. Reported
    geometry distinguishes actual input boundaries from cuts made by a region
    mask. Coincident UV seams are matched for topology only. Positive
    ``weld_tolerance`` additionally matches nearby points in input units.

    Each report has unique vertex/UV/material sample alpha and face-centroid
    alpha, affected area estimates, boundary components and colour continuity.
    A centroid's alpha represents its whole triangle: affected area is a
    sampling estimate, not a texture integral. Surface absent from the supplied
    mesh has no measurable area; boundaries provide evidence without inventing
    an expected body. UVs crossing wrap seams must be split by the caller.

    ``color_reference`` optionally specifies RGB in [0,1] or the name of a
    caller-selected reference region. Without it, only median colour and local
    adjacent-face jumps are measured. All colour thresholds use DeltaE76 in
    CIE Lab. A colour difference can be paint, shading, clothing, a tattoo or
    original stylisation; it does not identify its meaning or suitability.
    ``color_alpha_threshold`` controls which samples participate in colour
    checks, independently of the reported transparency thresholds.

    NumPy alone supports array textures and colour-only materials. Pillow is
    needed only to open local image paths. No inputs are modified.
    """
    p = np.asarray(xyz, dtype=float)
    f = np.asarray(faces)
    if p.ndim != 2 or p.shape[1] != 3 or not np.isfinite(p).all():
        raise ValueError("xyz must be finite N x 3 coordinates")
    if f.ndim != 2 or f.shape[1] != 3 or f.dtype.kind not in "iu":
        raise ValueError("faces must be an integer F x 3 array")
    if f.size and (f.min() < 0 or f.max() >= len(p)):
        raise ValueError("triangle index outside xyz")
    if not np.isfinite(weld_tolerance) or weld_tolerance < 0:
        raise ValueError("weld_tolerance must be finite and nonnegative")
    thresholds = tuple(float(value) for value in alpha_thresholds)
    if not thresholds or not np.isfinite(thresholds).all() or any(value < 0 or value > 1 for value in thresholds):
        raise ValueError("alpha_thresholds must contain finite values in [0, 1]")
    for name, value in (("color_difference_threshold", color_difference_threshold), ("color_jump_threshold", color_jump_threshold)):
        if not np.isfinite(value) or value < 0:
            raise ValueError(f"{name} must be finite and nonnegative")
    if not np.isfinite(color_alpha_threshold) or not 0 <= color_alpha_threshold <= 1:
        raise ValueError("color_alpha_threshold must be in [0, 1]")
    if uv_origin not in ("top-left", "bottom-left") or wrap not in ("repeat", "clamp"):
        raise ValueError("uv_origin must be top-left/bottom-left; wrap must be repeat/clamp")
    region_masks = {}
    for name, value in (regions or {}).items():
        mask = np.asarray(value)
        if not isinstance(name, str) or mask.shape != (len(f),) or mask.dtype.kind != "b":
            raise ValueError("regions must map string names to Boolean face masks")
        region_masks[name] = mask
    if uv is None:
        corners = np.zeros((len(f), 3, 2))
    else:
        value = np.asarray(uv, dtype=float)
        if value.shape == (len(p), 2):
            corners = value[f]
        elif value.shape == (len(f), 3, 2):
            corners = value
        else:
            raise ValueError("uv must be N x 2 or F x 3 x 2")
        if not np.isfinite(corners).all():
            raise ValueError("uv must be finite")
    if materials is None:
        materials = {0: {}}
    if not isinstance(materials, Mapping) or not materials:
        raise ValueError("materials must be a nonempty mapping")
    keys = list(materials)
    mapping = {key: i for i, key in enumerate(keys)}
    face_keys = np.asarray(face_material, dtype=object) if face_material is not None else np.full(len(f), 0)
    if face_keys.shape != (len(f),):
        raise ValueError("face_material must contain one material key per face")
    try:
        material_ids = np.array([mapping[key] for key in face_keys], dtype=int)
    except (KeyError, TypeError) as exc:
        raise ValueError("face_material references an unknown material") from exc
    # Each UV/material seam can have a different texture value at the same
    # geometric vertex. Do not silently merge these colour/alpha samples.
    sample_keys = np.column_stack((f.ravel(), np.repeat(material_ids, 3), corners.reshape(-1, 2)))
    unique, sample_map = np.unique(sample_keys, axis=0, return_inverse=True)
    sample_map = sample_map.reshape(-1, 3)
    vertex_rgba = np.empty((len(unique), 4))
    centroid_rgba = np.empty((len(f), 4))
    material_info = []
    for i, key in enumerate(keys):
        spec = materials[key]
        if not isinstance(spec, Mapping):
            raise ValueError("each material must be a mapping")
        factor = np.asarray(spec.get("rgba", [1, 1, 1, 1]), dtype=float)
        if factor.shape != (4,) or not np.isfinite(factor).all() or np.any((factor < 0) | (factor > 1)):
            raise ValueError("material rgba must contain four finite factors in [0, 1]")
        vm = unique[:, 1] == i
        fm = material_ids == i
        info = dict(key=str(key), face_count=int(fm.sum()), textured=spec.get("texture") is not None)
        if spec.get("texture") is not None:
            if uv is None:
                raise ValueError("textured materials require UV coordinates")
            pixels = _image(spec["texture"])
            origin, mode = spec.get("uv_origin", uv_origin), spec.get("wrap", wrap)
            vertex_rgba[vm] = _sample(pixels, unique[vm, 2:], origin, mode) * factor
            centroid_rgba[fm] = _sample(pixels, corners[fm].mean(axis=1), origin, mode) * factor
            info.update(width=pixels.shape[1], height=pixels.shape[0], uv_origin=origin, wrap=mode)
        else:
            vertex_rgba[vm] = factor
            centroid_rgba[fm] = factor
        material_info.append(info)
    areas = np.linalg.norm(np.cross(p[f[:, 1]] - p[f[:, 0]], p[f[:, 2]] - p[f[:, 0]]), axis=1) * 0.5
    topology = _topology(p, f, weld_tolerance)
    visible = centroid_rgba[:, 3] >= color_alpha_threshold
    reference_source = None
    if isinstance(color_reference, str):
        if color_reference not in region_masks:
            raise ValueError("color_reference names an unknown region")
        chosen = region_masks[color_reference] & visible
        if not chosen.any():
            raise ValueError("color_reference region contains no visible face samples")
        reference = np.median(centroid_rgba[chosen, :3], axis=0)
        reference_source = color_reference
    elif color_reference is None:
        reference = None
    else:
        reference = np.asarray(color_reference, dtype=float)
        if reference.shape != (3,) or not np.isfinite(reference).all() or np.any((reference < 0) | (reference > 1)):
            raise ValueError("color_reference must be RGB in [0, 1] or a region name")
        reference_source = "caller_rgb"
    colors = _lab(centroid_rgba[:, :3])
    differences = np.linalg.norm(colors - _lab(reference[None])[0], axis=1) if reference is not None else None
    pair = topology["neighbors"]
    a, b = pair[:, 0], pair[:, 1]
    pair_difference = np.linalg.norm(colors[a] - colors[b], axis=1)
    pair_length = np.linalg.norm(topology["points"][topology["pair_edges"][:, 0]] - topology["points"][topology["pair_edges"][:, 1]], axis=1)

    def report(mask):
        vertices = np.unique(sample_map[mask])
        chosen = mask & visible
        adjacent = mask[a] & mask[b] & visible[a] & visible[b]
        jumps = adjacent & (pair_difference > color_jump_threshold)
        touched = np.unique(pair[jumps])
        color = dict(visible_face_samples=int(chosen.sum()), visible_area=float(areas[chosen].sum()), median_rgb=np.median(centroid_rgba[chosen, :3], axis=0).tolist() if chosen.any() else None, adjacent_visible_pair_count=int(adjacent.sum()), cross_material_pair_count=int(np.sum(adjacent & (material_ids[a] != material_ids[b]))), jump_pair_count=int(jumps.sum()), jump_pair_fraction=float(jumps.sum() / adjacent.sum()) if adjacent.any() else None, jump_edge_length=float(pair_length[jumps].sum()), jump_touched_face_area=float(areas[touched].sum()))
        if differences is not None:
            marked = chosen & (differences > color_difference_threshold)
            color.update(reference_difference_median=float(np.median(differences[chosen])) if chosen.any() else None, reference_difference_area=float(areas[marked].sum()), reference_difference_area_fraction=float(areas[marked].sum() / areas[chosen].sum()) if areas[chosen].sum() else None)
        hints = []
        if any(entry.get("affected_area", 0) > 0 for entry in _alpha(centroid_rgba[mask, 3], thresholds, areas[mask])["below"]):
            hints.append("Sampled transparency affects part of this input surface; inspect the area estimates and original material.")
        geometry = _geometry(topology, mask)
        if geometry["boundary_edge_count"]:
            hints.append("Open input boundaries may be intended seams, openings or missing surfaces; inspect their bounds.")
        if color["jump_pair_count"] or color.get("reference_difference_area", 0):
            hints.append("Colour differences may indicate texture marks, shading or original style; their meaning requires human review.")
        return dict(face_count=int(mask.sum()), geometric_vertex_count=len(np.unique(f[mask])), surface_area=float(areas[mask].sum()), zero_area_face_count=int(np.sum(mask & (areas == 0))), vertex_alpha=_alpha(vertex_rgba[vertices, 3], thresholds), centroid_alpha=_alpha(centroid_rgba[mask, 3], thresholds, areas[mask]), geometry=geometry, color=color, review_hints=hints)

    overall = report(np.ones(len(f), dtype=bool))
    for i, info in enumerate(material_info):
        info["surface"] = report(material_ids == i)
    return dict(method="vertex_uv_material_samples_and_triangle_centroids", area_units="square input coordinate units", length_units="input coordinate units", parameters=dict(uv_origin=uv_origin, wrap=wrap, weld_tolerance=float(weld_tolerance), alpha_thresholds=list(thresholds), color_difference_threshold=float(color_difference_threshold), color_jump_threshold=float(color_jump_threshold), color_alpha_threshold=float(color_alpha_threshold)), color_reference_rgb=reference.tolist() if reference is not None else None, color_reference_source=reference_source, surface=overall, materials=material_info, regions={name: report(mask) for name, mask in region_masks.items()}, interpretation="Measurements assist human review. They do not classify skin tone, identify painted content or decide whether a model is usable. Boundaries do not prove missing anatomy, and centroid sampling does not integrate every texture pixel.")


def midpoint_topology(faces):
    """Return edge pairs and a stitched one-to-four split of oriented triangles.

    In an overlap query, ignoring *all* face pairs sharing a vertex hides
    local turnovers. Splitting without moving the surface exposes crossings
    away from that vertex. Test the resulting non-adjacent faces as well.
    Supply the actual triangulation after resolving any UV seam aliases.
    """
    tri = np.asarray(faces)
    if (tri.ndim != 2 or tri.shape[1] != 3 or not len(tri)
            or tri.dtype.kind not in "ui" or tri.min() < 0):
        raise ValueError("Expected finite indexed triangles")
    tri = tri.astype(np.int64)
    if np.any(tri == np.roll(tri, -1, axis=1)):
        raise ValueError("Repeated corner")
    a, b, c = tri.T
    pairs = np.stack([tri, np.roll(tri, -1, axis=1)], axis=2)
    edges, lookup = np.unique(np.sort(pairs.reshape(-1, 2), axis=1), axis=0, return_inverse=True)
    ab, bc, ca = (lookup.reshape(-1, 3) + tri.max() + 1).T
    faces = np.stack([np.column_stack(row) for row in
                      [(a, ab, ca), (b, bc, ab), (c, ca, bc), (ab, bc, ca)]], axis=1)
    return edges, faces.reshape(-1, 3)


def midpoint_vertices(xyz, edges):
    """Evaluate affine edge midpoints without introducing artificial smoothing."""
    p = np.asarray(xyz)
    e = np.asarray(edges)
    if (p.ndim not in (2, 3) or p.shape[-1] != 3 or p.dtype.kind not in "uif"
            or e.ndim != 2 or e.shape[1] != 2 or not len(e) or e.dtype.kind not in "iu"
            or e.min() < 0 or e.max() >= p.shape[-2] or not np.isfinite(p).all()):
        raise ValueError("Invalid vertices or subdivision indices")
    if p.dtype.kind != "f":
        p = p.astype(float)
    active = p[..., :int(e.max()) + 1, :]
    mid = (p[..., e[:, 0], :] + p[..., e[:, 1], :]) * .5
    return np.concatenate([active, mid], axis=-2)


def corner_pairs(faces):
    """Prepare a reusable list of triangle pairs sharing precisely one corner."""
    f = np.asarray(faces)
    if f.ndim != 2 or f.shape[1] != 3 or f.dtype.kind not in "iu" or not f.size or f.min() < 0:
        raise ValueError("Expected triangle indices")
    rings = {}
    pairs = []
    for face, tri in enumerate(f.tolist()):
        if len(set(tri)) != 3:
            raise ValueError("Repeated corner")
        for i, p in enumerate(tri):
            a, b = tri[(i+1) % 3], tri[(i+2) % 3]
            incident = rings.setdefault(p, [])
            for other, c, d in incident:
                if a not in (c,d) and b not in (c,d):
                    pairs.append((other,face,p,c,d,a,b))
            incident.append((face,a,b))
    return np.array(pairs,dtype=np.int64).reshape(-1,7)


def corner_crossings(xyz, pairs, tolerance=1e-6):
    """Return (face1, face2, crossing length) beyond the common vertex.

    Tests proper non-coplanar interior crossings. Complements, not a replacement
    for, a mesh intersection test. The ray in both triangles starts at their
    common vertex. Find its other endpoint on the opposite edge of the first
    triangle, then clip to the barycentric extent of the second.
    """
    x = np.asarray(xyz, dtype=np.float64)
    t = np.asarray(pairs)
    if (x.ndim != 2 or x.shape[1] != 3 or not np.isfinite(x).all()
            or t.ndim != 2 or t.shape[1] != 7 or t.dtype.kind not in "iu"
            or tolerance < 0 or not np.isfinite(tolerance)):
        raise ValueError("Invalid shared-corner inputs")
    if not len(t):
        return []
    if t.min()<0 or t[:,2:].max()>=len(x):
        raise ValueError("Out-of-range corner")
    def dot(p,q):
        return np.einsum('ij,ij->i',p,q)
    p=x[t[:,2]]
    a,b,c,d=(x[t[:,i]]-p for i in range(3,7))
    n=np.cross(c,d)
    u,v=dot(a,n),dot(b,n)
    take=np.flatnonzero(((u<0)&(v>0))|((u>0)&(v<0)))
    if not len(take):return []
    n=n[take]
    w=u[take]/(u[take]-v[take])
    hit=a[take]*(1-w[:,None])+b[take]*w[:,None]
    norm2=dot(n,n)
    s=dot(np.cross(hit,d[take]),n)/norm2
    r=dot(np.cross(c[take],hit),n)/norm2
    length=np.linalg.norm(hit,axis=1)/np.maximum(1.,s+r)
    valid=(r>1.e-8)&(s>1.e-8)&(length>tolerance)
    return [(int(t[i,0]),int(t[i,1]),float(distance))
            for i,distance in zip(take[valid],length[valid])]
