"""Headless Blender Cloth with time-varying body meshes and pin targets.

Use only for an explicit fixture, grip or one-way local patch. Prescribing
an entire movable seam transfers arbitrary reactions through that seam.
See shell_job.py for unpinned body support, slip and quantitative loading.
Call in an isolated, *new* background process. Scene reset is deliberately left to
the caller. All coordinates are in world metres; the returned array excludes
preroll and contains original topology, before thickness and render subdivision.
"""

from dataclasses import dataclass

import numpy as np


@dataclass
class Collider:
    name: str
    xyz: np.ndarray
    faces: np.ndarray
    thickness: float = 0.003
    friction: float = 4.0


def animated_keys(obj, frames, start=1):
    """Use absolute keys for a baked trajectory, no mesh handlers or drivers."""
    seq = np.asarray(frames, dtype=np.float32)
    if seq.ndim != 3 or seq.shape[1:] != (len(obj.data.vertices), 3) or not np.isfinite(seq).all():
        raise ValueError(f"Bad animation cache for {obj.name}")
    basis = obj.shape_key_add(name="Start", from_mix=False)
    basis.data.foreach_set("co", seq[0].ravel())
    basis.interpolation = "KEY_LINEAR"
    keys = obj.data.shape_keys
    keys.use_relative = False
    end_time = 0.0
    for index, coords in enumerate(seq[1:], start=1):
        key = obj.shape_key_add(name=f"F{index + 1:04d}", from_mix=False)
        key.interpolation = "KEY_LINEAR"
        key.data.foreach_set("co", coords.ravel())
        end_time = key.frame
    if len(seq) > 1:
        keys.eval_time = 0.0
        keys.keyframe_insert(data_path="eval_time", frame=start)
        keys.eval_time = end_time
        keys.keyframe_insert(data_path="eval_time", frame=start + len(seq) - 1)
        for fcu in (
            keys.animation_data.action.fcurves
            if hasattr(keys.animation_data.action, "fcurves")
            else keys.animation_data.action.layers[0].strips[0].channelbags[0].fcurves
        ):
            for pt in fcu.keyframe_points:
                pt.interpolation = "LINEAR"
    return keys


def panel_mass(xyz, faces, density_g_m2):
    """Uniform vertex mass (kg) at the specified mean surface density."""
    xyz = np.asarray(xyz, dtype=float)
    faces = np.asarray(faces, dtype=int)
    a = xyz[faces[:, 0]]
    area = 0.0
    for i in range(1, faces.shape[1] - 1):
        vec = np.cross(xyz[faces[:, i]] - a, xyz[faces[:, i + 1]] - a)
        area += np.linalg.norm(vec, axis=1).sum() * 0.5
    if not np.isfinite(area) or area <= 0 or not 0 < density_g_m2 < 1.0e5:
        raise ValueError("Positive area and density required")
    return float(density_g_m2 * area / (1000 * len(xyz)))


def cloth_gravity(fps, gravity=9.81):
    """Calibrate the Blender 5.2 cloth time base for cache playback.

    Blender's mass-spring solver multiplies the gravity in the scene by
    0.001 and steps in frame units at time_scale = 1. Validate against a
    free falling cloth in every new runtime. This is a cloth-only scene.
    """
    if not 1 <= fps <= 240 or not np.isfinite(gravity) or gravity < 0:
        raise ValueError("Invalid frame rate or gravity")
    return 1000.0 * gravity / fps**2


def measure_gravity(fps=24, calibrated=True):
    """Measure acceleration from an unpinned, drag-free patch in a fresh process."""
    import bpy
    from construction import objmesh

    scene = bpy.context.scene
    if not bpy.app.background or len(scene.objects):
        raise ValueError("Use an empty background scene for the drop test")
    scene.render.fps = fps
    scale = cloth_gravity(fps) if calibrated else 9.81
    scene.gravity = (0.0, 0.0, -scale)
    surface = objmesh(
        "Test patch",
        [(0.0, 0.0, 2.0), (0.2, 0.0, 2.0), (0.2, 0.2, 2.0), (0.0, 0.2, 2.0)],
        [(0, 1, 2, 3)],
    )
    cloth = surface.modifiers.new("Zero drag", "CLOTH")
    cloth.settings.mass = 0.002
    cloth.settings.quality = 10
    cloth.settings.air_damping = 0.0
    z = []
    for f in range(1, 8):
        scene.frame_set(f)
        obj = surface.evaluated_get(bpy.context.evaluated_depsgraph_get())
        z.append(obj.data.vertices[0].co.z)
    return {
        "fps": fps,
        "gravity_field": -scale,
        "z_m": z,
        "measured_m_s2": float(-np.diff(z, 2).mean() * fps**2),
    }


def solve(
    xyz,
    faces,
    pins,
    goals,
    colliders,
    *,
    preroll=24,
    fps=24,
    quality=7,
    density_g_m2=None,
    gravity=9.81,
    bend_damping=0.5,
    edge_damping=5.0,
    mass=0.075,
    bending=0.25,
    tension=52.0,
    compression=42.0,
    shear=20.0,
    air=3.0,
    self_distance=0.004,
    gap=0.003,
    collision_quality=4,
    log=None,
    rest_xyz=None,
    reinforcement=None,
    bending_factor=1.,
    shear_factor=1.,
):
    """Solve world-space motion. Optional rest_xyz stores the unstrained stock cut.

    Use a separate rest state when a closure is under load at dressing. The
    initial positions must meet the first pins and clear obstacles. Material
    lengths and masses then come from rest_xyz, never from a stretched pose.
    """
    import bpy
    from construction import objmesh

    scene = bpy.context.scene
    if not bpy.app.background or len(scene.objects):
        raise ValueError("Use a fresh, empty bpy background scene for solve()")
    xyz = np.asarray(xyz, dtype=np.float32)
    faces = np.asarray(faces, dtype=np.int32)
    pins = np.asarray(pins, dtype=np.int32)
    goals = np.asarray(goals, dtype=np.float32)
    if (
        xyz.ndim != 2
        or xyz.shape[1] != 3
        or faces.ndim != 2
        or faces.shape[1] not in (3, 4)
        or len(pins) == 0
        or goals.shape[1:] != (len(pins), 3)
        or len(goals) < 2
        or pins.min() < 0
        or pins.max() >= len(xyz)
        or len(np.unique(pins)) != len(pins)
        or faces.min() < 0
        or faces.max() >= len(xyz)
        or preroll < 0
        or not np.isfinite(xyz).all()
        or not np.isfinite(goals).all()
    ):
        raise ValueError("Invalid panel topology, motion targets or pins")
    if np.max(abs(xyz[pins] - goals[0])) > 0.0001:
        raise ValueError("First pin targets must start on the cloth")
    if rest_xyz is not None:
        rest_xyz = np.ascontiguousarray(rest_xyz, dtype=np.float32)
        if rest_xyz.shape != xyz.shape or not np.isfinite(rest_xyz).all():
            raise ValueError("Rest state must correspond to all material vertices")
    n = len(goals)
    start = preroll + 1
    scene.frame_start = 1
    scene.frame_end = n + preroll
    scene.render.fps = fps
    scene.gravity = (0, 0, -cloth_gravity(fps, gravity))
    bodies = []
    for item in colliders:
        raw = np.asarray(item.xyz, dtype=np.float32)
        if raw.ndim == 2:
            raw = raw[None]
        if len(raw) not in (1, n):
            raise ValueError(f"Frame count mismatch for {item.name}")
        surface = np.asarray(item.faces)
        if (raw.ndim != 3 or raw.shape[-1] != 3 or not np.isfinite(raw).all()
                or surface.ndim != 2 or not len(surface) or surface.shape[1] < 3
                or surface.dtype.kind not in "iu" or surface.min() < 0
                or surface.max() >= raw.shape[1]):
            raise ValueError(f"Bad collision topology for {item.name}")
        mesh = objmesh(item.name, raw[0].tolist(), surface.tolist())
        if len(raw) > 1:
            animated_keys(mesh, raw, start)
        mesh.modifiers.new("Moving obstacle", "COLLISION")
        mesh.collision.thickness_outer = item.thickness
        mesh.collision.cloth_friction = item.friction
        bodies.append((mesh, raw))

    sheet = objmesh("Dynamic panels", xyz.tolist(), faces.tolist())
    group = sheet.vertex_groups.new(name="Anchors")
    group.add(pins.tolist(), 1.0, "REPLACE")
    # The stock key is never keyed into the pose. Only the spring rest state
    # and reference mass refer to it. The other keys move the pinned boundary.
    sheet.shape_key_add(name="Initial", from_mix=False)
    if rest_xyz is not None:
        stock_key = sheet.shape_key_add(name="Unstrained pattern", from_mix=False)
        stock_key.data.foreach_set("co", rest_xyz.ravel())
        stock_key.value = 0.0
    tmp = xyz.copy()
    for i in range(1, n):
        target = sheet.shape_key_add(name=f"Anchor {i + 1}", from_mix=False)
        tmp[pins] = goals[i]
        target.data.foreach_set("co", tmp.ravel())
        for delta, value in [(-1, 0.0), (0, 1.0), (1, 0.0)]:
            target.value = value
            target.keyframe_insert(data_path="value", frame=start + i + delta)
    if rest_xyz is not None:
        # Blender 5.2.3: a leading deform-only stack reads the RNA pointer
        # but omits CD_CLOTH_ORCO. A topology-preserving constructive pass
        # requests that custom data. Neither edge-selection mode is enabled.
        rest_bridge = sheet.modifiers.new("Rest coordinates", "EDGE_SPLIT")
        rest_bridge.use_edge_angle = False
        rest_bridge.use_edge_sharp = False
    cloth = sheet.modifiers.new("Drape", "CLOTH")
    cloth.point_cache.frame_start = 1
    cloth.point_cache.frame_end = scene.frame_end
    cs = cloth.settings
    if rest_xyz is not None:
        cs.rest_shape_key = stock_key
        if cs.rest_shape_key != stock_key:
            raise ValueError("The cloth solver did not accept the unstrained pattern")
    cs.vertex_group_mass = group.name
    cs.quality = quality
    # Mass is per vertex, not kg per square metre. If a density is supplied,
    # scale every linear force along with the mass to keep preset ratios.
    if not mass > 0:
        raise ValueError("Expected positive reference mass")
    reference = xyz if rest_xyz is None else rest_xyz
    actual = mass if density_g_m2 is None else panel_mass(reference, faces, density_g_m2)
    ratio = actual / mass
    cs.mass = actual
    cs.bending_stiffness = bending * ratio
    cs.tension_stiffness = tension * ratio
    cs.compression_stiffness = compression * ratio
    cs.shear_stiffness = shear * ratio
    if reinforcement is not None:
        weights = np.asarray(reinforcement, dtype=float)
        if (weights.shape != (len(xyz),) or not np.isfinite(weights).all()
                or weights.min() < 0 or weights.max() > 1
                or not np.isfinite([bending_factor, shear_factor]).all()
                or min(bending_factor, shear_factor) < 1):
            raise ValueError("Invalid reinforcement map or stiffness multiplier")
        backing = sheet.vertex_groups.new(name="Reinforcement")
        for weight in np.unique(weights):
            if weight > 0:
                backing.add(np.flatnonzero(weights == weight).tolist(), float(weight), "REPLACE")
        cs.vertex_group_bending = backing.name
        cs.bending_stiffness_max = bending * bending_factor * ratio
        cs.vertex_group_shear_stiffness = backing.name
        cs.shear_stiffness_max = shear * shear_factor * ratio
        if (not np.isclose(cs.bending_stiffness_max, bending * bending_factor * ratio, rtol=2e-5)
                or not np.isclose(cs.shear_stiffness_max, shear * shear_factor * ratio, rtol=2e-5)):
            raise ValueError("Reinforcement was clamped by Blender")
    cs.air_damping = air * ratio
    cs.bending_damping = bend_damping * ratio
    cs.tension_damping = cs.compression_damping = cs.shear_damping = edge_damping * ratio
    for key, value in [
        ("mass", actual),
        ("bending_stiffness", bending * ratio),
        ("air_damping", air * ratio),
    ]:
        if not np.isclose(getattr(cs, key), value, rtol=2.0e-5, atol=1.0e-10):
            raise ValueError(f"{key} was clamped by Blender")
    cc = cloth.collision_settings
    cc.use_self_collision = self_distance > 0.0
    if self_distance > 0:
        cc.self_distance_min = self_distance
    cc.use_collision = bool(bodies)
    cc.distance_min = gap
    cc.self_friction = 3.0
    cc.collision_quality = collision_quality
    result = []
    for f in range(1, scene.frame_end + 1):
        scene.frame_set(f)
        graph = bpy.context.evaluated_depsgraph_get()
        i = max(0, f - start)
        if f in (1, start, start + n // 3, start + n - 1):
            for mesh, positions in bodies:
                if len(positions) == 1:
                    continue
                observed = np.empty_like(positions[0])
                mesh.evaluated_get(graph).data.vertices.foreach_get("co", observed.ravel())
                err = float(np.max(np.abs(observed - positions[i])))
                if err > 1e-4:
                    raise ValueError(f"{mesh.name} key mismatch at frame {f}, {err:.5f} m")
        p = np.empty_like(xyz)
        evaluated = sheet.evaluated_get(graph).data
        if len(evaluated.vertices) != len(xyz) or len(evaluated.polygons) != len(faces):
            raise ValueError("Modifier stack changed the material topology")
        evaluated.vertices.foreach_get("co", p.ravel())
        slip = np.max(np.linalg.norm(p[pins] - goals[i], axis=1))
        if not np.isfinite(p).all() or np.max(np.linalg.norm(p - p[pins].mean(0), axis=1)) > 4.0:
            raise ValueError(f"Unstable cloth at frame {f}")
        if slip > 0.0015:
            raise ValueError(f"Detached pin at frame {f}, {slip * 1000:.3f} mm")
        if f >= start:
            result.append(p)
        if log is not None:
            log(f, i, p)
    return np.stack(result)
