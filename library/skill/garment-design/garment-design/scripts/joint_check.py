"""Validate secondary motion without replacing or resculpting a source avatar."""
import numpy as np


def verify_turns(centers, parents, driven, transforms, anchors, *, protected=(),
                 pivot_tolerance=1.e-7, rotation_tolerance=1.e-7):
    """Check original pivot positions, protected influences and rigid transforms.

    Each transform acts on original coordinates (bind pose to current pose).
    transforms is F x len(driven) x 4 x 4 in the same order as driven. anchors
    maps an undriven parent ID to its F x 4 x 4 transforms from the base motion.
    Pass every bone with nonzero influence outside the allowed accessory in
    protected. The caller separately verifies the source mesh, weights, bind
    pose and final skinned coordinates. This function never moves a vertex.
    """
    x = np.asarray(centers, float)
    ids = np.asarray(driven)
    poses = np.asarray(transforms, float)
    if x.ndim != 2 or x.shape[1] != 3 or not np.isfinite(x).all():
        raise ValueError("Expected finite rest joint centres with 3 coordinates")
    if (ids.ndim != 1 or not len(ids) or ids.dtype.kind not in 'iu' or
            len(set(ids)) != len(ids) or ids.min() < 0 or ids.max() >= len(x)):
        raise ValueError("Invalid or duplicate joint indices")
    if set(ids).intersection(protected):
        raise ValueError("Secondary animation affects protected vertex weights")
    tol = np.array([pivot_tolerance, rotation_tolerance], float)
    if tol.shape != (2,) or not np.isfinite(tol).all() or tol.min() < 0:
        raise ValueError("Use finite nonnegative tolerances")
    if poses.ndim != 4 or poses.shape[1:] != (len(ids), 4, 4) or not len(poses):
        raise ValueError("Expected a nonempty frame-by-joint sequence")
    table = {int(node): n for n, node in enumerate(ids)}
    if set(table).intersection(anchors):
        raise ValueError("A base anchor cannot also be driven")
    def check(m):
        if m.shape[-2:] != (4,4) or not np.isfinite(m).all():
            raise ValueError("Invalid secondary transforms")
        rotations = m[..., :3, :3]
        if (np.max(np.abs(m[...,3,:] - [0,0,0,1])) > rotation_tolerance or
            np.max(np.abs(rotations @ rotations.swapaxes(-1,-2) - np.eye(3))) > rotation_tolerance or
            np.min(np.linalg.det(rotations)) <= 0):
            raise ValueError("Scaling, reflection or shear is not a joint turn")
    check(poses)
    parent_pose = np.empty_like(poses)
    for key, i in table.items():
        cursor = key
        seen = set()
        while cursor in table:
            if cursor in seen:
                raise ValueError("Cycle in secondary skeleton")
            seen.add(cursor)
            if cursor not in parents or not isinstance(parents[cursor],(int,np.integer)):
                raise ValueError("Missing original parent")
            cursor = parents[cursor]
        if cursor not in anchors or not 0 <= cursor < len(x):
            raise ValueError("Untracked parent anchor")
        parent = parents[key]
        if parent in table:
            parent_pose[:,i] = poses[:,table[parent]]
        else:
            m = np.asarray(anchors[parent],float)
            if m.shape != (len(poses),4,4):
                raise ValueError("Anchor and child timelines differ")
            check(m)
            parent_pose[:,i] = m
    def positions(m):
        return np.einsum('fkij,kj->fki',m[...,:3,:3],x[ids]) + m[...,:3,3]
    delta = np.linalg.norm(positions(poses) - positions(parent_pose), axis=-1)
    if np.max(delta) > pivot_tolerance:
        raise ValueError("Detached, translated or lengthened joint")
    relative = parent_pose[...,:3,:3].swapaxes(-1,-2) @ poses[...,:3,:3]
    cosine = (np.trace(relative,axis1=-2,axis2=-1)-1)*.5
    angle = np.arccos(np.clip(cosine,-1,1))
    return dict(frames=len(poses), original_joints=len(ids),
                max_pivot_error=float(delta.max()), max_relative_angle_deg=float(np.rad2deg(angle.max())))
