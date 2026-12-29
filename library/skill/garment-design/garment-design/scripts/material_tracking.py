"""Track actual garment vertices and hinges in a moving anatomical frame.

Inputs use column-vector transforms and metre units. There is deliberately
no best-fit transform, warp, change of scale, or nearest-point reassignment.
"""
import numpy as np


def local_points(points, frame_to_world, origin=(0., 0., 0.), *, tolerance=1.e-6):
    """Remove the transform of a measured landmark. Origin is in frame space.

    points may contain a fixed extra grid dimension such as [F,H,W,3].
    frame_to_world must be a proper SE(3) matrix on each sample.
    """
    xyz = np.asarray(points, dtype=float)
    frame = np.asarray(frame_to_world, dtype=float)
    origin = np.asarray(origin, dtype=float)
    if (xyz.ndim < 3 or xyz.shape[-1] != 3 or not xyz.size or frame.shape != (len(xyz), 4, 4)
            or origin.shape != (3,) or not all(np.isfinite(v).all() for v in (xyz, frame, origin))
            or not 0 < tolerance <= .0001):
        raise ValueError("Provide finite curves, local origin and one 4x4 matrix per frame")
    rot = frame[:, :3, :3]
    if (not np.allclose(frame[:, 3], [0., 0., 0., 1.], atol=tolerance, rtol=0.)
            or not np.allclose(rot.transpose(0, 2, 1) @ rot, np.eye(3), atol=tolerance, rtol=0.)
            or not np.allclose(np.linalg.det(rot), 1., atol=tolerance, rtol=0.)):
        raise ValueError("The anatomical reference must have no scaling, shear or reflection")
    local = (xyz.reshape(len(xyz), -1, 3) - frame[:, None, :3, 3]) @ rot
    return (local - origin).reshape(xyz.shape)


def hinge_indices(faces, material_edges):
    """Indices into stock_fit.measure's angle matrix, in a requested edge order.

    Supply vertex index pairs from the continuous simulation surface. Each
    selected edge must be shared by two faces and must occur once. Reversing
    the two vertices of a pair is allowed for unsigned angles.
    """
    from bending import neighbors
    f, edges = np.asarray(faces), np.asarray(material_edges)
    if (f.ndim != 2 or f.shape[1] not in (3, 4) or edges.ndim != 2 or edges.shape[1] != 2
            or any(not a.size or a.dtype.kind not in 'iu' or a.min() < 0
                   or a.max() > np.iinfo(np.int32).max for a in (f, edges))):
        raise ValueError("Expected triangular or quadrangular material faces and index pairs")
    if np.any(np.diff(np.sort(f, axis=1), axis=1) == 0):
        raise ValueError("A face repeats a vertex")
    _, _, u, v = neighbors(f)
    where = {tuple(sorted((int(i), int(j)))): k for k, (i, j) in enumerate(zip(u, v))}
    result = []
    for i, j in np.sort(edges, axis=1).tolist():
        if (i, j) not in where:
            raise ValueError(f"Material edge {(i, j)} is not an internal hinge")
        result.append(where[i, j])
    if len(set(result)) != len(result):
        raise ValueError("Duplicate material edge")
    return np.asarray(result, dtype=np.intp)


def paired_distances(a, b, rest_a, rest_b, faces_a, faces_b):
    """Distances between homologous material points of the same stock cut.

    a and b must already be in measured local frames. Rest arrays must be
    stored in garment space, prior to initial positioning and prestretch.
    """
    a, b = np.asarray(a, dtype=float), np.asarray(b, dtype=float)
    ra, rb = np.asarray(rest_a), np.asarray(rest_b)
    fa, fb = np.asarray(faces_a), np.asarray(faces_b)
    if (a.ndim != 3 or not a.size or a.shape[-1] != 3 or a.shape != b.shape
            or ra.shape != a.shape[1:] or not np.array_equal(ra, rb)
            or any(x.dtype.kind not in 'fiu' or not np.all(np.isfinite(x)) for x in (a, b, ra, rb))):
        raise ValueError("The time grid, vertex ordering and unstrained garment must match")
    if (fa.ndim != 2 or not fa.size or fa.shape[1] not in (3, 4) or not np.array_equal(fa, fb)
            or any(f.dtype.kind not in 'iu' for f in (fa, fb)) or fa.min() < 0 or fa.max() >= len(ra)
            or np.any(np.diff(np.sort(fa, axis=1), axis=1) == 0)):
        raise ValueError("The original face connectivity must match")
    return np.linalg.norm(a - b, axis=2)

