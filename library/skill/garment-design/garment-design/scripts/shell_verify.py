"""Independent triangle-surface audit, in metres, without modifying the inputs.

The C++ filter rejects *only* body/body queries. No Python collision callback
is installed. CCD audits piecewise-linear vertex trajectories, not an unknown
trajectory between samples. Warnings are fail-closed, never a collision-free
certificate. Exact duplicate seam vertices are deliberately not welded.
"""
from __future__ import annotations

import math
import time
import numpy as np

_MAX_EVIDENCE = 8


def _faces(value, n, name):
    a = np.asarray(value)
    if a.ndim != 2 or a.shape[1] != 3:
        raise ValueError(f"{name} must have shape [triangles,3]")
    if not np.issubdtype(a.dtype, np.integer):
        raise ValueError(f"{name} must contain integer vertex indices")
    if a.size and (a.min() < 0 or a.max() >= n):
        raise ValueError(f"{name} vertex index out of range")
    return np.asarray(a, dtype=np.int32)


def _edges(f):
    if not len(f):
        return np.empty((0, 2), dtype=np.int32)
    return np.unique(np.sort(np.vstack((f[:, :2], f[:, 1:], f[:, [2, 0]])), axis=1), axis=0)


def _duplicate_faces(f):
    seen, out = {}, []
    for i, row in enumerate(np.sort(f, axis=1)):
        key = tuple(map(int, row))
        if key in seen:
            out.append([seen[key], i])
        else:
            seen[key] = i
    return out


def _degenerate(v, f, eps):
    if not len(f):
        return []
    q = v[f]
    # Altitude relative to the longest side, rather than an area-only cutoff.
    side = np.maximum.reduce([np.linalg.norm(q[:, 1]-q[:, 0], axis=1),
                              np.linalg.norm(q[:, 2]-q[:, 1], axis=1),
                              np.linalg.norm(q[:, 0]-q[:, 2], axis=1)])
    cross = np.linalg.norm(np.cross(q[:, 1]-q[:, 0], q[:, 2]-q[:, 0]), axis=1)
    return np.flatnonzero(cross <= eps*np.maximum(side, eps)).astype(int).tolist()


def _coplanar_segment_triangle(edge, tri, eps):
    """Resolve IPC's conservative coplanar branch in a dominant 2-D plane."""
    normal = np.cross(tri[1]-tri[0], tri[2]-tri[0])
    drop = int(np.argmax(np.abs(normal)))
    t = np.delete(tri, drop, axis=1)
    e = np.delete(edge, drop, axis=1)
    def orient(a, b, c):
        u, v = b-a, c-a
        return float(u[0]*v[1]-u[1]*v[0])
    scale = max(float(np.linalg.norm(t[1]-t[0])), float(np.linalg.norm(t[2]-t[0])), eps)
    tol = eps*scale
    sign = 1.0 if orient(t[0], t[1], t[2]) >= 0 else -1.0
    inside = False
    for p in e:
        d = [sign*orient(t[j], t[(j+1) % 3], p) for j in range(3)]
        if min(d) >= -tol:
            if min(d) > tol:
                return True, True
            inside = True
    for j in range(3):
        a, b = t[j], t[(j+1) % 3]
        p, q = orient(e[0], e[1], a), orient(e[0], e[1], b)
        r, s = orient(a, b, e[0]), orient(a, b, e[1])
        if p*q < -tol*tol and r*s < -tol*tol:
            return True, True
        if p*q <= tol*tol and r*s <= tol*tol:
            if np.all(np.maximum(np.minimum(e[0], e[1]), np.minimum(a, b)) <=
                      np.minimum(np.maximum(e[0], e[1]), np.maximum(a, b))+eps):
                inside = True
    return inside, False


def audit(x, f, body, bf, *, ccd=True, clearance=0.0, links=()):
    """Return a JSON-only report of sampled intersections and linear CCD.

    ``x`` is [F,n,3], ``body`` is [F,k,3] or [1,k,3]; triangle indices
    always refer to the supplied original meshes. ``clearance`` is metres.
    ``links`` adds the axial edges of cords and tapes, including free vertices
    that do not belong to triangles. No radius is implied by drawing a line.
    ``passed`` requires no crossings, near-contact warnings, invalid geometry,
    or unaudited intervals. Evidence is bounded; counts are not truncated.
    Exceptions become explicit errors so a failed audit cannot look like pass.
    """
    start = time.perf_counter()
    result = dict(schema="garment-contact-audit/1", passed=False, units="metres",
                  backend="ipctk", frames=[], intervals=[], invalid_frames=[],
                  errors=[], warnings=[
                      "CCD assumes linear vertex motion between supplied frames; curved or unsampled motion is not certified.",
                      "Surface intersections only: a closed cloth fully inside a closed body without crossing its surface is not a containment test.",
                      "Nonincident boundary contacts and numerical near contacts are conservative warnings; duplicate seam vertices are not welded."],
                  evidence_limit_per_category=_MAX_EVIDENCE)
    try:
        import ipctk
        result["backend_version"] = str(ipctk.__version__)
        x = np.asarray(x, dtype=np.float64)
        body = np.asarray(body, dtype=np.float64)
        if body.ndim == 2:
            body = body[None]
        if x.ndim != 3 or x.shape[2] != 3 or not len(x):
            raise ValueError("x must have nonempty shape [frames,vertices,3]")
        if body.ndim != 3 or body.shape[2] != 3 or len(body) not in (1, len(x)):
            raise ValueError("body must have shape [1 or frames,vertices,3]")
        if not np.isfinite(x).all() or not np.isfinite(body).all():
            raise ValueError("positions must be finite")
        clearance = float(clearance)
        if not math.isfinite(clearance) or clearance < 0:
            raise ValueError("clearance must be finite and nonnegative")
        f, bf = _faces(f, x.shape[1], "f"), _faces(bf, body.shape[1], "bf")
        if not len(f):
            raise ValueError("f must contain at least one clothing triangle")
        wires = np.asarray(links)
        if not wires.size:
            wires = np.empty((0, 2), np.int32)
        elif (wires.ndim != 2 or wires.shape[1] != 2 or wires.dtype.kind not in "iu"
              or wires.min() < 0 or wires.max() >= x.shape[1]
              or np.any(wires[:, 0] == wires[:, 1])):
            raise ValueError("Invalid link endpoints")
        # Compact only vertices unused by both the surface and one-dimensional pieces.
        ci, bi = np.union1d(f, wires.astype(np.int32)), np.unique(bf)
        nf, nc = len(f), len(ci)
        faces = np.vstack((np.searchsorted(ci, f), np.searchsorted(bi, bf)+nc)).astype(np.int32)
        edges = _edges(faces)
        if len(wires):
            extra = np.sort(np.searchsorted(ci, wires), axis=1).astype(np.int32)
            edges = np.unique(np.vstack((edges, extra)), axis=0)
        original_vertices = [("cloth", int(i)) for i in ci] + [("body", int(i)) for i in bi]
        packed = [np.asfortranarray(np.vstack((x[i, ci], body[0 if len(body)==1 else i, bi])))
                  for i in range(len(x))]
        scale = max(float(np.linalg.norm(np.ptp(packed[0], axis=0))), 1e-3)
        eps = max(1e-12*scale, 1e-13)
        threshold = clearance + eps
        result.update(frame_count=len(x), clearance_m=clearance, numerical_distance_tolerance_m=eps,
                      input=dict(cloth_vertices=x.shape[1], body_vertices=body.shape[1],
                                 cloth_faces=len(f), body_faces=len(bf), links=len(wires),
                                 used_cloth_vertices=nc, used_body_vertices=len(bi),
                                 duplicate_cloth_faces=_duplicate_faces(f),
                                 duplicate_body_faces=_duplicate_faces(bf)),
                      ccd_enabled=bool(ccd), body_body_queries_enabled=False)
        result["count_units"] = dict(crossings="unique triangle pairs or isolated link vs triangle",
                                      contact_warnings="contact stencils plus edge/face boundary pairs; may overlap",
                                      continuous_warnings="CCD stencils, not unique collision events")
        mesh = ipctk.CollisionMesh(packed[0], edges, faces)
        cpp_filter = ipctk.make_static_obstacle_filter(nc)
        mesh.can_collide = cpp_filter
        broad = ipctk.LBVH()
        broad.can_vertices_collide = cpp_filter
        # Tight Inclusion's tolerance is a spatial stopping tolerance, not a
        # licence to miss thin collisions. Smaller tolerances can be extremely
        # expensive for parallel edge pairs. Alerts remain conservative.
        ccd_tolerance = max(eps, 1e-6)
        result["ccd_spatial_tolerance_m"] = ccd_tolerance
        narrow = ipctk.TightInclusionCCD(tolerance=ccd_tolerance, conservative_rescaling=0.99)
        owners = [[] for _ in range(len(edges))]
        edge_lookup = {tuple(map(int, e)): i for i, e in enumerate(edges)}
        for i, face in enumerate(faces):
            for a, b in ((0, 1), (1, 2), (2, 0)):
                owners[edge_lookup[tuple(sorted((int(face[a]), int(face[b]))))]].append(i)

        def category(ids):
            return "cloth_body" if any(int(i) >= nc for i in ids) else "cloth_self"

        def geometry(ids, v):
            return [dict(surface=original_vertices[int(i)][0], vertex=original_vertices[int(i)][1],
                         position_m=v[int(i)].tolist()) for i in ids]

        def buckets():
            return {k: dict(count=0, evidence=[]) for k in ("cloth_self", "cloth_body")}

        vertex_orders = dict(vertex_vertex="vertex A, vertex B",
                             edge_vertex="point, edge start, edge end",
                             face_vertex="point, triangle vertex 0, triangle vertex 1, triangle vertex 2",
                             edge_edge="edge A start, edge A end, edge B start, edge B end")

        def add(bucket, cat, item):
            bucket[cat]["count"] += 1
            if len(bucket[cat]["evidence"]) < _MAX_EVIDENCE:
                bucket[cat]["evidence"].append(item)

        for frame, v in enumerate(packed):
            tic = time.perf_counter()
            row = dict(frame=frame, crossings=buckets(), contact_warnings=buckets(), errors=[])
            cd = _degenerate(x[frame], f, eps)
            bd = _degenerate(body[0 if len(body)==1 else frame], bf, eps)
            row["degenerate_faces"] = dict(cloth=cd, body=bd)
            if len(wires):
                line = x[frame, wires]
                collapsed = np.flatnonzero(np.linalg.norm(line[:, 1] - line[:, 0], axis=1) <= eps)
                if len(collapsed):
                    row["degenerate_links"] = collapsed.tolist()
                    row["errors"].append("Collapsed link in trajectory")
            if cd or bd or result["input"]["duplicate_cloth_faces"]:
                row["errors"].append("Degenerate surface triangles or duplicate cloth faces: certificate invalid; geometry was not silently removed.")
            # C++ performs the full filtered edge/face check. Only suspicious
            # frames pay Python witness extraction; body/body is never queried.
            if ipctk.has_intersections(mesh, v, broad):
                broad.build(v, edges, faces, 0.0)
                found = {}
                for candidate in broad.detect_edge_face_candidates():
                    ei, fi = int(candidate.edge_id), int(candidate.face_id)
                    ids = np.r_[edges[ei], faces[fi]]
                    hit, u, w, t = ipctk.edge_triangle_intersection(*v[edges[ei]], *v[faces[fi]])
                    if not hit:
                        continue
                    regular = all(math.isfinite(float(z)) for z in (u, w, t))
                    if regular:
                        strict = min(float(u), float(w), 1-float(u)-float(w), float(t), 1-float(t)) > 1e-10
                        kind = "proper_edge_face_crossing" if strict else "boundary_contact"
                    else:
                        if np.linalg.norm(np.cross(v[faces[fi, 1]]-v[faces[fi, 0]], v[faces[fi, 2]]-v[faces[fi, 0]])) <= eps*eps:
                            strict, kind = False, "degenerate_conservative_contact"
                        else:
                            hit, strict = _coplanar_segment_triangle(v[edges[ei]], v[faces[fi]], eps)
                            if not hit:
                                continue
                            kind = "coplanar_overlap" if strict else "coplanar_boundary_contact"
                    if not owners[ei]:
                        item = dict(kind=kind, conservative=not strict,
                                    edge_vertex_ids=geometry(edges[ei], v),
                                    triangle_vertex_ids=geometry(faces[fi], v),
                                    face_id=dict(surface="cloth" if fi<nf else "body", face=int(fi if fi<nf else fi-nf)))
                        found[("link", ei, fi)] = (strict, category(ids), item)
                    for owner in owners[ei]:
                        if owner == fi:
                            continue
                        key = tuple(sorted((owner, fi)))
                        if key in found and (found[key][0] or not strict):
                            continue
                        cat = "cloth_body" if max(key) >= nf else "cloth_self"
                        item = dict(kind=kind, conservative=not strict,
                                    face_ids=[dict(surface="cloth" if z<nf else "body", face=int(z if z<nf else z-nf)) for z in key],
                                    edge_vertex_ids=geometry(edges[ei], v),
                                    triangle_vertex_ids=geometry(faces[fi], v),
                                    triangles_m=[v[faces[z]].tolist() for z in key])
                        if regular:
                            item["edge_parameter"] = float(t)
                            item["triangle_barycentric"] = [1-float(u)-float(w), float(u), float(w)]
                        found[key] = (strict, cat, item)
                for strict, cat, item in found.values():
                    add(row["crossings"] if strict else row["contact_warnings"], cat, item)
            # Point/face and edge/edge distances also catch adjacent coplanar
            # folds that an incident edge/face intersection query omits.
            contacts = ipctk.NormalCollisions()
            contacts.build(mesh, v, threshold, 0.0, broad)
            for group, stencils in (("vertex_vertex", contacts.vv_collisions),
                                    ("edge_vertex", contacts.ev_collisions),
                                    ("edge_edge", contacts.ee_collisions),
                                    ("face_vertex", contacts.fv_collisions)):
                for c in stencils:
                    ids = c.vertex_ids(edges, faces)
                    d2 = float(c.compute_distance(v, edges, faces))
                    if not math.isfinite(d2):
                        row["errors"].append("Nonfinite primitive distance")
                        continue
                    if d2 <= threshold*threshold:
                        add(row["contact_warnings"], category(ids),
                            dict(kind=group, conservative=True, distance_m=math.sqrt(max(0.0, d2)),
                                 vertex_order=vertex_orders[group],
                                 geometry=geometry(ids, v)))
            row["status"] = "error" if row["errors"] else ("crossing" if any(z["count"] for z in row["crossings"].values()) else
                              "conservative_warning" if any(z["count"] for z in row["contact_warnings"].values()) else "clear")
            row["elapsed_s"] = time.perf_counter()-tic
            result["frames"].append(row)

        if ccd:
            for i, (a, b) in enumerate(zip(packed[:-1], packed[1:])):
                tic = time.perf_counter()
                row = dict(start_frame=i, end_frame=i+1, trajectory="linear_vertices", warnings=buckets())
                if result["frames"][i]["status"] != "clear":
                    row.update(status="unverified_initial_contact_or_invalid_geometry", conservative=True,
                               reason="CCD requires a separated initial state; this interval is not certified.")
                elif result["frames"][i+1]["errors"]:
                    row.update(status="unverified_invalid_endpoint_geometry", conservative=True)
                else:
                    candidates = ipctk.Candidates()
                    candidates.build(mesh, a, b, clearance/2+eps, broad)
                    alpha = float(candidates.compute_collision_free_stepsize(mesh, a, b, clearance, narrow))
                    if not math.isfinite(alpha) or not 0 <= alpha <= 1:
                        raise RuntimeError("CCD returned an invalid safe step")
                    row.update(status="clear" if alpha == 1.0 else "conservative_collision_warning",
                               conservative=alpha < 1.0, collision_free_fraction=alpha,
                               candidate_counts=dict(face_vertex=len(candidates.fv_candidates), edge_edge=len(candidates.ee_candidates)))
                    if alpha < 1.0:
                        # Enumeration is for witnesses only; C++ already checked
                        # every candidate. A returned TOI is a conservative bound.
                        for kind, group in (("edge_edge", candidates.ee_candidates), ("face_vertex", candidates.fv_candidates)):
                            for c in group:
                                ids = c.vertex_ids(edges, faces)
                                hit, toi = c.ccd(c.dof(a, edges, faces), c.dof(b, edges, faces), clearance, 1.0, narrow)
                                if hit:
                                    add(row["warnings"], category(ids),
                                        dict(kind=kind, conservative=True,
                                             vertex_order=vertex_orders[kind],
                                             toi_lower_bound=float(toi) if math.isfinite(float(toi)) else None,
                                             start_geometry=geometry(ids, a), end_geometry=geometry(ids, b)))
                        if not any(z["count"] for z in row["warnings"].values()):
                            row["reason"] = "C++ aggregate CCD reported a warning without a reproducible narrow-phase witness; fail closed."
                row["elapsed_s"] = time.perf_counter()-tic
                result["intervals"].append(row)
        result["invalid_frames"] = [r["frame"] for r in result["frames"] if r["status"] != "clear"]
        result["invalid_intervals"] = [[r["start_frame"], r["end_frame"]] for r in result["intervals"] if r["status"] != "clear"]
        result["passed"] = not result["invalid_frames"] and not result["invalid_intervals"]
        result["complete"] = True
    except Exception as exc:
        result["errors"].append(dict(type=type(exc).__name__, message=str(exc)))
        result["passed"] = False
        result["complete"] = False
    result["audited_frame_count"] = len(result["frames"])
    result["elapsed_s"] = time.perf_counter()-start
    return result
