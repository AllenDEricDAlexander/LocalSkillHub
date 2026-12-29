"""Suspended rigid forms joined by pull-only tapes.

Optional companion to motion_cloth, for a prescribed moving mount and
a stack of freely moving hoops. Uses metres, kg, N, radians and seconds.
This stage does not apply reaction forces from a subsequent cloth solve.
"""

import numpy as np
from scipy.interpolate import CubicSpline
from scipy.spatial.transform import Rotation, RotationSpline


def _point(matrix, position):
    return np.asarray(position) @ matrix[:3, :3].T + matrix[:3, 3]


def q4(m):
    return np.roll(Rotation.from_matrix(m).as_quat(), 1, axis=-1)


def pack(v):
    return " ".join(f"{x:.11f}" for x in v)


def _xml_model(spec, fr, fps, substeps, gravity, stiffness, damping):
    xml = [
        '<mujoco model="suspended cage"><compiler angle="radian"/>',
        f'<option timestep="{1 / (fps * substeps):.13g}" gravity="0 0 -{gravity}" integrator="RK4"/>',
        "<worldbody>",
    ]
    for k, (center, R) in enumerate(spec["poses"]):
        pt = _point(fr, center)
        rot = fr[:3, :3] @ R
        # Belt is a prescribed boundary; all hoops have 6 free DOF each.
        mass = spec["masses"][k - 1] if k else 1.0e4
        I = spec["moments"][k - 1] if k else np.ones(3) * 100
        xml.extend(
            [
                f'<body name="ring{k}" pos="{pack(pt)}" quat="{pack(q4(rot))}" gravcomp="{0 if k else 1}">',
                "<freejoint/>",
                f'<inertial pos="0 0 0" mass="{mass}" diaginertia="{pack(I)}"/>',
            ]
        )
        for j, p in enumerate(spec["mounts"][k]):
            xml.append(f'<site name="a{k}_{j}" pos="{pack(p)}" size=".001"/>')
        xml.append("</body>")
    xml.append("</worldbody><tendon>")
    for k, row in enumerate(spec["rest"]):
        for j, L in enumerate(row):
            # The [0, L] slack interval prevents tapes from pushing.
            xml.extend(
                [
                    f'<spatial name="t{k}_{j}" springlength="0 {L:.12g}" stiffness="{stiffness}" damping="{damping}">',
                    f'<site site="a{k}_{j}"/><site site="a{k + 1}_{j}"/></spatial>',
                ]
            )
    xml.append("</tendon></mujoco>")
    return "\n".join(xml)


def _passive_tensions(mj, probe, state, tapes):
    """Isolate each cable in a duplicate dynamic state.

    On a free body the first three generalized forces are the physical
    translation force in world axes. Each two-site cable contributes a
    single pull on its lower end. Reading that contribution from MuJoCo
    avoids both a redundant Jacobian inversion and a linearized estimate
    of the solver's nonlinear damping near slack.
    """
    model, data, k, c = probe
    data.qpos[:] = state.qpos
    data.qvel[:] = state.qvel
    mj.mj_forward(model, data)
    result = np.empty(model.ntendon)
    summed = np.zeros(model.nv)
    for i in range(model.ntendon):
        model.tendon_stiffness[i] = k[i]
        model.tendon_damping[i] = c[i]
        mj.mj_passive(model, data)
        force = data.qfrc_spring + data.qfrc_damper
        summed += force
        level = i // tapes
        j = 6 * (level + 1)
        arm = data.site_xpos[i] - data.site_xpos[i + tapes]
        projected = float(np.dot(force[j : j + 3], arm) / max(np.linalg.norm(arm), 1.0e-14))
        if projected < -1.0e-8:
            raise ArithmeticError("Suspension tape produced a compressive reaction")
        result[i] = max(0.0, projected)
        model.tendon_stiffness[i] = 0.0
        model.tendon_damping[i] = 0.0
    error = np.max(np.abs(summed - state.qfrc_spring - state.qfrc_damper))
    if error > 1.0e-7:
        raise ArithmeticError(f"Inconsistent reconstructed passive forces ({error:g})")
    return result.reshape(-1, tapes), float(error)


def suspend(
    spec,
    frames,
    *,
    fps=24,
    preroll=60,
    substeps=48,
    gravity=9.81,
    stiffness=2300.0,
    damping=5.6,
    linear_drag=5.5,
    angular_drag=5.8,
):
    """Solve a frame sequence. Only the top member follows the given 4x4 transforms.

    spec contains poses [(3-vector centre, 3x3 rotation), ...] in the garment
    reference frame. masses and moments (diagonal inertia about each local
    centre) omit the prescribed top member. mounts[k,j] is the local anchor
    on member k of tape j. rest[k,j] joins consecutive members k and k+1.
    Each design is responsible for collision and stretch checks after solving.
    """
    spec = dict(spec)
    frames = np.asarray(frames, dtype=float)
    if (
        frames.ndim != 3
        or frames.shape[1:] != (4, 4)
        or len(frames) < 2
        or not np.isfinite(frames).all()
    ):
        raise ValueError("Expected a finite sequence of rigid transforms")
    if not np.allclose(frames[:, 3], [0, 0, 0, 1]) or not np.allclose(
        np.linalg.det(frames[:, :3, :3]), 1.0, atol=1.0e-6
    ):
        raise ValueError("Expected rigid homogeneous transforms")
    if not np.allclose(
        frames[:, :3, :3] @ frames[:, :3, :3].transpose(0, 2, 1), np.eye(3), atol=2.0e-6
    ):
        raise ValueError("Scaling would invalidate the tape lengths")
    if (
        not all(isinstance(v, int) for v in [fps, preroll, substeps])
        or fps <= 0
        or substeps < 1
        or preroll < 0
    ):
        raise ValueError("Invalid time grid")
    values = np.array([gravity, stiffness, damping, linear_drag, angular_drag], dtype=float)
    if not np.isfinite(values).all() or values.min() < 0 or stiffness == 0:
        raise ValueError("Invalid constitutive settings")
    for key in ("masses", "moments", "mounts", "rest"):
        spec[key] = np.asarray(spec[key], dtype=float)
        if not np.isfinite(spec[key]).all():
            raise ValueError(f"Non-finite {key}")
    n = len(spec["masses"])
    if (
        n < 1
        or len(spec["poses"]) != n + 1
        or spec["masses"].shape != (n,)
        or spec["moments"].shape != (n, 3)
    ):
        raise ValueError("Inconsistent masses, inertias or poses")
    if spec["rest"].ndim != 2 or spec["rest"].shape[0] != n:
        raise ValueError("Expected a matrix of tape spans")
    tapes = spec["rest"].shape[1]
    if tapes < 1 or spec["mounts"].shape != (n + 1, tapes, 3):
        raise ValueError("Every tape needs an anchor per level")
    if any(np.min(spec[k]) <= 0 for k in ["masses", "moments", "rest"]):
        raise ValueError("Mass, inertia and span must be positive")
    spec["poses"] = [(np.asarray(c, dtype=float), np.asarray(r, dtype=float)) for c, r in spec["poses"]]
    for c, r in spec["poses"]:
        if (
            c.shape != (3,)
            or r.shape != (3, 3)
            or not np.isfinite(c).all()
            or not np.allclose(r @ r.T, np.eye(3), atol=1e-6)
            or np.linalg.det(r) < 0
        ):
            raise ValueError("Invalid body reference pose")
    if not np.allclose(spec["poses"][0][1], np.eye(3)):
        raise ValueError("Express the mount in the reference axes")
    spec["center"] = spec["poses"][0][0]
    import mujoco as mj

    xml = _xml_model(spec, frames[0], fps, substeps, gravity, stiffness, damping)
    m = mj.MjModel.from_xml_string(xml)
    d = mj.MjData(m)
    replica = mj.MjModel.from_xml_string(xml)
    probe = (
        replica,
        mj.MjData(replica),
        replica.tendon_stiffness.copy(),
        replica.tendon_damping.copy(),
    )
    replica.tendon_stiffness[:] = 0.0
    replica.tendon_damping[:] = 0.0
    verification = []
    assert m.nv == 6 * (1 + n) and m.ntendon == n * tapes
    P = np.stack([_point(f, spec["center"]) for f in frames])
    R = np.stack([f[:3, :3] for f in frames])
    ts = np.arange(len(frames)) / fps
    grid = np.arange(-preroll * substeps, (len(frames) - 1) * substeps + 1) / (fps * substeps)
    u = grid.clip(min=0)
    curve = CubicSpline(ts, P, bc_type="clamped")
    turn = RotationSpline(ts, Rotation.from_matrix(R))
    p = curve(u)
    v = curve(u, 1)
    w = turn(u, 1)
    q = np.roll(turn(u).as_quat(), 1, axis=1)
    v[grid <= 0] = 0
    w[grid <= 0] = 0
    omega = np.einsum("fij,fj->fi", turn(u).as_matrix(), w)
    pts = []
    rot = []
    tension = []
    anchor = []
    lengths = []
    speeds = []
    for i, time in enumerate(grid):
        d.qpos[:3] = p[i]
        d.qpos[3:7] = q[i]
        d.qvel[:3] = v[i]
        d.qvel[3:6] = w[i]
        # A low-order damper represents viscous drag from a co-moving lining.
        # No vertical component, no target towards the cut, no spring to a pose.
        # Only the tension of the tapes can support the static weight of a ring.
        pos = d.qpos[7:].reshape(-1, 7)
        vel = d.qvel[6:].reshape(-1, 6)
        delta = pos[:, :3] - p[i]
        rel = vel[:, :3] - v[i] - np.cross(omega[i], delta)
        load = d.qfrc_applied[6:].reshape(-1, 6)
        load[:, :2] = -linear_drag * spec["masses"][:, None] * rel[:, :2]
        mat = Rotation.from_quat(pos[:, [4, 5, 6, 3]]).as_matrix()
        spin = vel[:, 3:] - np.einsum("nji,j->ni", mat, omega[i])
        load[:, 3:] = -angular_drag * spec["moments"] * spin
        if i % substeps == 0 and time >= 0:
            mj.mj_forward(m, d)
            pts.append(d.xpos[2:].copy())
            rot.append(d.xmat[2:].copy().reshape(-1, 3, 3))
            anchors = d.site_xpos.copy().reshape(-1, tapes, 3)
            anchor.append(anchors)
            l = d.ten_length.reshape(-1, tapes)
            lengths.append(l.copy())
            velocity = d.ten_velocity.reshape(-1, tapes)
            speeds.append(velocity.copy())
            actual, discrepancy = _passive_tensions(mj, probe, d, tapes)
            tension.append(actual)
            verification.append(discrepancy)
        if i + 1 < len(grid):
            mj.mj_step(m, d)
    assert not any(t.number for t in d.warning)
    assert len(pts) == len(frames)
    return {
        "centers": np.asarray(pts),
        "rotation": np.asarray(rot),
        "anchors": np.asarray(anchor),
        "tensions": np.asarray(tension),
        "max_passive_force_residual": max(verification),
        "tape_lengths": np.asarray(lengths),
        "velocities": np.asarray(speeds),
        "xml": xml,
        "engine": mj.__version__,
    }
