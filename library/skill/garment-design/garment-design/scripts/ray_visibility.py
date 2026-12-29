"""Recheck candidate mark locations against the actual posed triangle geometry.

Only small candidate boxes should be passed here. Use the unedited surface,
camera matrices and opaque pieces supplied to mark_visibility.count_visible.
The GPU results are retained. A ray at a pixel centre cannot clear subpixels.
"""
from collections.abc import Mapping
import numpy as np
from mark_visibility import _validate_mesh, _conditions
from surface_check import _image, _sample


def _tree_type():
    try:
        from mathutils.bvhtree import BVHTree
    except ImportError:
        import bpy  # Register mathutils outside a running Blender session.
        from mathutils.bvhtree import BVHTree
    return BVHTree


def _line(inv, x, y, res):
    # Both endpoints matter for perspective cameras as well as orthographic views.
    a = 2 * (x + .5) / res - 1
    b = 2 * (y + .5) / res - 1
    pair = np.array([[a, b, -1., 1.], [a, b, 1., 1.]]) @ inv.T
    if np.any(abs(pair[:, 3]) < 1.e-12) or pair[0, 3]*pair[1, 3] < 0:
        raise ValueError("Expected a finite near and far camera range")
    near, far = pair[:, :3] / pair[:, 3:]
    length = float(np.linalg.norm(far-near))
    if not np.isfinite(length) or length < 1.e-12:
        raise ValueError("Invalid view ray")
    return near, (far-near)/length, length


def _boxes(report, frames, views, limit):
    pixels = 0
    res = report['resolution']
    if (type(res) is not int or res < 1 or report['views'] != views
            or report['hit_frames'] != len(report['hits']) or not 0 < report['frames'] <= frames
            or type(limit) is not int or limit < 1):
        raise ValueError('Report dimensions do not match the supplied inputs')
    visited = set()
    for item in report['hits']:
        f = item['frame']
        boxes = item['bounds_xyxy_lower_left']
        if (type(f) is not int or not 1 <= f <= frames or f in visited or len(boxes) != views
                or not any(boxes)):
            raise ValueError('Missing view, invalid frame or duplicate candidate')
        visited.add(f)
        for box in boxes:
            if not box:
                continue
            if (len(box) != 4 or any(type(x) is not int for x in box)
                    or not 0 <= box[0] <= box[2] < res or not 0 <= box[1] <= box[3] < res):
                raise ValueError('Invalid candidate bounds')
            pixels += (1+box[2]-box[0])*(1+box[3]-box[1])
            if pixels > limit:
                raise ValueError('Candidate area exceeds max_pixels. Review the broad exposure first.')
    return res


def check_centres(report, surface, opaque, texture, marks, cameras, *, region=None,
                  uv_origin='bottom-left', max_pixels=50000, tolerance=1.e-6):
    """Test each centre in the reported rectangles, including unmarked neighbours.

    Marks maps channel names to the same ordered RGB conditions. Distances and
    tolerance are in metres. The first opaque hit must be closer than the marked
    surface by more than tolerance to count as occlusion. If the first target
    triangle has an alpha hole, a deeper triangle may show. Leave it unresolved.
    The result is a new dictionary that also contains the original report.
    """
    if not isinstance(marks, Mapping) or any(not isinstance(k, str) for k in marks):
        raise ValueError('Name each tested mark')
    planes = _conditions(list(marks.values()))
    names = list(marks)
    if uv_origin not in ('top-left', 'bottom-left') or not opaque:
        raise ValueError('Supply the UV convention and the actual opaque pieces')
    if not np.isfinite(tolerance) or tolerance < 0:
        raise ValueError('Invalid depth tolerance')
    frames = len(surface['xyz'])
    for mesh in (surface, *opaque):
        _validate_mesh(mesh, frames)
    surface_points = np.asarray(surface['xyz'])
    verts = surface_points.shape[1]
    uv = np.asarray(surface['uv'])
    band = np.ones((verts, 2)) if region is None else np.asarray(region)
    if uv.shape != (verts, 2) or band.shape != uv.shape or not np.isfinite([uv, band]).all():
        raise ValueError('Surface UV or region does not match geometry')
    pixels = _image(texture)
    if pixels.dtype != np.uint8:
        raise ValueError('Use the same 8-bit RGB(A) image as the GPU check')
    cameras = np.asarray(cameras, dtype='f4').astype(float)
    if (cameras.ndim != 3 or cameras.shape[1:] != (4, 4) or not len(cameras)
            or not np.isfinite(cameras).all() or np.any(np.linalg.det(cameras) == 0)):
        raise ValueError('Expected invertible cameras')
    res = _boxes(report, frames, len(cameras), max_pixels)
    answer = dict(report, centre_rays=[], confirmed_visible_pixels=0, inconclusive_centres=0)
    if not report['hits']:
        return answer
    inv = np.linalg.inv(cameras)
    tree = _tree_type()
    start_at = np.cumsum([0] + [np.shape(m['xyz'])[1] for m in opaque[:-1]])
    ends = np.cumsum([len(m['faces']) for m in opaque])
    triangles = np.concatenate([np.asarray(m['faces']) + n for m, n in zip(opaque, start_at)]).tolist()
    target = np.asarray(surface['faces'])

    def trace(source, blockers, points, view, x, y):
        ray = _line(inv[view], x, y, res)
        point, _, fid, depth = source.ray_cast(*ray)
        if point is None:
            return dict(result='no_body_at_centre')
        hit, _, gid, distance = blockers.ray_cast(*ray)
        if hit is not None and depth-distance > tolerance:
            idx = int(np.searchsorted(ends, gid, side='right'))
            return dict(result='occluded', blocker=opaque[idx].get('name', str(idx)),
                        blocker_index=idx, gap_mm=(depth-distance)*1000.)
        ids = target[fid]
        tri = points[ids]
        weights, _, rank, _ = np.linalg.lstsq((tri[1:]-tri[0]).T, np.asarray(point)-tri[0], rcond=None)
        if rank < 2:
            return dict(result='degenerate')
        bary = np.r_[1.-weights.sum(), weights]
        rgba = _sample(pixels, (bary @ uv[ids])[None], uv_origin, 'repeat')[0]
        valid = bool(np.all(bary @ band[ids] >= 0))
        if valid and rgba[3] < .5:
            return dict(result='alpha_uncertain')
        rgb1 = np.r_[rgba[:3], 1.]
        matched = [k for k, test in zip(names, planes) if np.all(test @ rgb1 > 0)]
        return dict(result='visible_mark' if matched and valid else 'unmarked_at_centre',
                    matches=matched, reference_band=valid, triangle=int(fid))

    for item in report['hits']:
        i = item['frame']-1
        points = surface_points[i]
        src = tree.FromPolygons(points.tolist(), target.tolist(), all_triangles=True)
        blockers = np.concatenate([m['xyz'][i if len(m['xyz']) > 1 else 0] for m in opaque])
        obs = tree.FromPolygons(blockers.tolist(), triangles, all_triangles=True)
        for view, box in enumerate(item['bounds_xyxy_lower_left']):
            if not box:
                continue
            for y in range(box[1], box[3]+1):
                for x in range(box[0], box[2]+1):
                    r = trace(src, obs, points, view, x, y)
                    answer['centre_rays'].append(dict(frame=i+1, view=view, x=x, y=y, **r))
                    answer['confirmed_visible_pixels'] += int(r['result'] == 'visible_mark')
                    answer['inconclusive_centres'] += int(r['result'] in ('alpha_uncertain', 'no_body_at_centre', 'degenerate'))
    return answer

