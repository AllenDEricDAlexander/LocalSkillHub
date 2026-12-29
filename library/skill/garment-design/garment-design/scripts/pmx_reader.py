"""Read PMX 2.0/2.1 geometry, materials and original rig without applying a pose.

No code or archive paths are executed. ``positions_raw`` are unmodified MMD
coordinates. ``positions`` defaults to metres, (-x, z, y) * unit_scale.
Pass the asset's metres per source unit explicitly. Preserve original indices,
bind poses, texture bytes and object provenance for stock-size comparisons.
"""
from pathlib import Path, PurePosixPath
import hashlib
import struct
import numpy as np


class PMXError(ValueError):
    pass


class Reader:
    def __init__(self, data):
        self.data = memoryview(data)
        self.offset = 0
        self.encoding = 'utf-16-le'

    def take(self, size):
        if size < 0 or self.offset + size > len(self.data):
            raise PMXError(f'Truncated PMX at byte {self.offset}, need {size}')
        view = self.data[self.offset:self.offset + size]
        self.offset += size
        return view

    def value(self, pattern):
        fmt = '<' + pattern
        return struct.unpack(fmt, self.take(struct.calcsize(fmt)))

    def one(self, pattern):
        return self.value(pattern)[0]

    def array(self, count):
        return np.frombuffer(self.take(count * 4), dtype='<f4').copy()

    def text(self):
        size = self.one('i')
        if not 0 <= size <= 32_000_000:
            raise PMXError(f'Invalid text length at byte {self.offset - 4}')
        try:
            return self.take(size).tobytes().decode(self.encoding)
        except UnicodeDecodeError as exc:
            raise PMXError(f'Invalid PMX text at byte {self.offset - size}') from exc

    def count(self, label, maximum=10_000_000):
        value = self.one('i')
        if not 0 <= value <= maximum:
            raise PMXError(f'Invalid {label} count {value} at byte {self.offset - 4}')
        return value

    def index(self, size, vertex=False):
        formats = {1: 'B' if vertex else 'b', 2: 'H' if vertex else 'h', 4: 'i'}
        return self.one(formats[size])


def safe_texture_path(value, base):
    """Normalize PMX Windows texture names within the selected model directory."""
    rel = value.replace('\\', '/')
    parts = PurePosixPath(rel).parts
    if not parts or '\x00' in rel or rel.startswith('/') or ':' in rel or '..' in parts:
        return None
    if base is None:
        return '/'.join(p for p in parts if p != '.')
    target = (Path(base) / '/'.join(parts)).resolve()
    if not target.is_relative_to(Path(base).resolve()):
        return None
    return str(target)


def load_pmx(source, *, unit_scale, texture_base=None):
    """Load from PMX bytes, a file path, or an already-open binary stream.

    Returns an attribute dictionary. Four-slot bone weights preserve SDEF and
    QDEF data and original indices. SDEF/QDEF are labelled so consumers cannot
    unknowingly approximate their skinning as BDEF4. The raw file, all vertex
    properties, face order, UVs, material ranges, bone axes and IK remain intact.
    ``bones[i]['position']`` is an absolute rest centre, no FK/IK is applied.
    Faces use (-x,z,y), a proper axis conversion with determinant +1. The
    original normals and winding are retained relative to this conversion.
    """
    if isinstance(source, (str, Path)):
        path = Path(source)
        data = path.read_bytes()
        if texture_base is None:
            texture_base = path.parent
        name = str(path)
    elif hasattr(source, 'read'):
        data = source.read()
        name = str(getattr(source, 'name', 'stream'))
    else:
        data = bytes(source)
        name = 'bytes'
    if (isinstance(unit_scale,(bool,np.bool_)) or not isinstance(unit_scale,(float,int,np.floating,np.integer))
            or not np.isfinite(unit_scale) or unit_scale <= 0):
        raise PMXError('Unit scale must be finite and positive')
    r = Reader(data)
    if r.take(4).tobytes() != b'PMX ':
        raise PMXError('Expected PMX signature')
    version = r.one('f')
    if not (np.isclose(version, 2.0) or np.isclose(version, 2.1)):
        raise PMXError(f'Unsupported PMX version {version}')
    length = r.one('B')
    header = list(r.take(length))
    if length < 8 or header[0] not in (0, 1) or not 0 <= header[1] <= 4:
        raise PMXError('Unsupported PMX header')
    r.encoding = ['utf-16-le', 'utf-8'][header[0]]
    extra_uv = header[1]
    sizes = dict(zip(['vertex', 'texture', 'material', 'bone', 'morph', 'rigid'], header[2:8]))
    if any(value not in (1, 2, 4) for value in sizes.values()):
        raise PMXError('Invalid index widths')
    title, english, comment, comment_english = [r.text() for _ in range(4)]
    n = r.count('vertex')
    if n * (37 + sizes['bone'] + 16 * extra_uv) > len(data) - r.offset:
        raise PMXError('Vertex table exceeds the supplied input')
    raw = np.empty((n, 3), dtype=np.float32)
    normals_raw = np.empty((n, 3), dtype=np.float32)
    uv_raw = np.empty((n, 2), dtype=np.float32)
    uv_more = np.empty((n, extra_uv, 4), dtype=np.float32)
    indices = np.full((n, 4), -1, dtype=np.int32)
    weights = np.zeros((n, 4), dtype=np.float32)
    deform = np.empty(n, dtype=np.uint8)
    edge = np.empty(n, dtype=np.float32)
    sdef = {}
    vertex_data_start = r.offset
    for i in range(n):
        raw[i] = r.array(3)
        normals_raw[i] = r.array(3)
        uv_raw[i] = r.array(2)
        if extra_uv:
            uv_more[i] = r.array(extra_uv * 4).reshape(extra_uv, 4)
        kind = r.one('B')
        deform[i] = kind
        if kind == 0:
            indices[i, 0] = r.index(sizes['bone'])
            weights[i, 0] = 1
        elif kind in (1, 3):
            indices[i, :2] = [r.index(sizes['bone']) for _ in range(2)]
            weights[i, 0] = r.one('f')
            weights[i, 1] = 1 - weights[i, 0]
            if kind == 3:
                sdef[i] = r.array(9).reshape(3, 3)
        elif kind in (2, 4):
            indices[i] = [r.index(sizes['bone']) for _ in range(4)]
            weights[i] = r.array(4)
        else:
            raise PMXError(f'Invalid vertex deformation {kind} at vertex {i}')
        edge[i] = r.one('f')
    vertex_data_end = r.offset
    nf = r.count('face index')
    if nf % 3:
        raise PMXError('Triangle index count must be divisible by three')
    idt = {1: 'u1', 2: '<u2', 4: '<i4'}[sizes['vertex']]
    faces = np.frombuffer(r.take(nf * sizes['vertex']), dtype=idt).copy().reshape(-1, 3)
    if nf and (faces.min() < 0 or faces.max() >= n):
        raise PMXError('Face refers outside vertex array')
    nt = r.count('texture', 1_000_000)
    texture_names = [r.text() for _ in range(nt)]
    textures = [safe_texture_path(t, texture_base) for t in texture_names]
    nm = r.count('material', 1_000_000)
    materials = []
    offset = 0
    face_material = np.empty(nf // 3, dtype=np.int32)
    for i in range(nm):
        m = dict(name=r.text(), name_en=r.text(), diffuse=r.array(4), specular=r.array(3), specular_power=r.one('f'), ambient=r.array(3), flags=r.one('B'), edge_color=r.array(4), edge_size=r.one('f'))
        m['texture_index'] = r.index(sizes['texture'])
        m['sphere_texture_index'] = r.index(sizes['texture'])
        m['sphere_mode'] = r.one('B')
        shared = r.one('B')
        if shared not in (0, 1):
            raise PMXError('Invalid shared toon flag')
        m['toon_shared'] = bool(shared)
        m['toon_texture_index'] = r.one('B') if shared else r.index(sizes['texture'])
        m['comment'] = r.text()
        count = r.count('material face index')
        if count % 3 or offset + count > nf:
            raise PMXError('Material triangle range is inconsistent')
        m['face_start'] = offset // 3
        m['face_count'] = count // 3
        face_material[offset // 3:(offset + count) // 3] = i
        tid = m['texture_index']
        if tid < -1 or tid >= nt:
            raise PMXError('Invalid material texture index')
        sphere_tid = m['sphere_texture_index']
        toon_tid = m['toon_texture_index']
        if sphere_tid < -1 or sphere_tid >= nt:
            raise PMXError('Invalid sphere texture index')
        if (shared and not 0 <= toon_tid <= 9) or (not shared and (toon_tid < -1 or toon_tid >= nt)):
            raise PMXError('Invalid toon texture index')
        m['texture'] = textures[tid] if tid >= 0 else None
        materials.append(m)
        offset += count
    if offset != nf:
        raise PMXError('Material face ranges do not cover the triangles')
    nb = r.count('bone', 1_000_000)
    bones = []
    conv = lambda p: np.asarray(p)[..., [0, 2, 1]] * np.array([-1, 1, 1])
    for i in range(nb):
        bone = dict(name=r.text(), name_en=r.text(), position_raw=r.array(3), parent=r.index(sizes['bone']), transform_layer=r.one('i'), flags=r.one('H'))
        flag = bone['flags']
        if flag & 0x0001:
            bone['tail_index'] = r.index(sizes['bone'])
        else:
            bone['tail_offset_raw'] = r.array(3)
        if flag & 0x0300:
            bone['inherit_parent'] = r.index(sizes['bone'])
            bone['inherit_weight'] = r.one('f')
        if flag & 0x0400:
            bone['fixed_axis_raw'] = r.array(3)
        if flag & 0x0800:
            bone['local_x_raw'] = r.array(3)
            bone['local_z_raw'] = r.array(3)
        if flag & 0x2000:
            bone['external_key'] = r.one('i')
        if flag & 0x0020:
            ik = dict(target=r.index(sizes['bone']), loops=r.one('i'), angle_limit=r.one('f'))
            links = []
            for _ in range(r.count('IK link', 100_000)):
                link = dict(bone=r.index(sizes['bone']), limited=bool(r.one('B')))
                if link['limited']:
                    link['minimum_raw'] = r.array(3)
                    link['maximum_raw'] = r.array(3)
                links.append(link)
            ik['links'] = links
            bone['ik'] = ik
        bone['position'] = conv(bone['position_raw']) * unit_scale
        if 'tail_offset_raw' in bone:
            bone['tail_offset'] = conv(bone['tail_offset_raw']) * unit_scale
        bones.append(bone)
    if (np.any(indices[weights > 0] < 0) or np.any(indices[weights > 0] >= nb)):
        raise PMXError('Active skin weight refers outside the original skeleton')
    for i, bone in enumerate(bones):
        if bone['parent'] < -1 or bone['parent'] >= nb or bone['parent'] == i:
            raise PMXError(f'Invalid parent for bone {i}')
    for i in range(nb):
        visited = set()
        cursor = i
        while cursor != -1:
            if cursor in visited:
                raise PMXError(f'Cycle in bone hierarchy at {i}')
            visited.add(cursor)
            cursor = bones[cursor]['parent']
    if not np.isfinite(raw).all() or not np.isfinite(normals_raw).all() or not np.isfinite(uv_raw).all() or not np.isfinite(weights).all() or np.any(weights < -0.00001) or np.any(weights > 1.00001) or np.max(abs(weights.sum(1) - 1), initial=0) > .002:
        raise PMXError('Non-finite vertices or inconsistent skin weights')
    uv = uv_raw.copy()
    uv[:, 1] = 1 - uv[:, 1]
    if not all(np.isfinite(v).all() for v in (uv_more,edge)) or np.any(weights < -1e-6):
        raise PMXError('Invalid additional UVs, edge scale or weights')
    return dict(name=title, name_en=english, comment=comment, comment_en=comment_english, version=version, source=name, sha256=hashlib.sha256(data).hexdigest(), raw_bytes=data, positions_raw=raw, normals_raw=normals_raw, positions=conv(raw) * unit_scale, normals=conv(normals_raw), uv_raw=uv_raw, uv=uv, additional_uv=uv_more, faces=faces, face_material=face_material, textures=textures, texture_names=texture_names, materials=materials, bones=bones, bone_indices=indices, weights=weights, deformation_types=deform, sdef_raw=sdef, edge_scale=edge, index_sizes=sizes, encoding=r.encoding, unit_scale=unit_scale, vertex_data_range=(vertex_data_start, vertex_data_end), tail_offset=r.offset, tail_bytes=data[r.offset:])


def read_morphs(model):
    """Parse the original PMX morph records from the untouched remainder."""
    r = Reader(model['raw_bytes'])
    r.offset = model['tail_offset']
    r.encoding = model['encoding']
    sizes = model['index_sizes']
    result = []
    for _ in range(r.count('morph', 1000000)):
        morph = dict(name=r.text(), name_en=r.text(), panel=r.one('B'), kind=r.one('B'))
        entries = []
        for _ in range(r.count('morph offset', 10000000)):
            kind = morph['kind']
            if kind in (0, 9):
                entries.append((r.index(sizes['morph']), r.one('f')))
            elif kind == 1:
                entries.append((r.index(sizes['vertex'], vertex=True), r.array(3)))
            elif kind == 2:
                entries.append((r.index(sizes['bone']), r.array(3), r.array(4)))
            elif 3 <= kind <= 7:
                entries.append((r.index(sizes['vertex'], vertex=True), r.array(4)))
            elif kind == 8:
                entries.append((r.index(sizes['material']), r.one('B'), r.array(28)))
            elif kind == 10:
                entries.append((r.index(sizes['rigid']), r.one('B'), r.array(3), r.array(3)))
            else:
                raise PMXError(f'Unsupported PMX morph type {kind}')
        morph['entries'] = entries
        result.append(morph)
    return result
