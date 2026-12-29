"""Geometric measurements on the supplied triangle surfaces, in metres.

Slice the posed surface itself. Neither the contours nor the unsigned closest
distances determine whether a garment is supported or under contact pressure.
"""
from collections import Counter, defaultdict
from itertools import product

import numpy as np
from scipy.spatial import cKDTree


def _points(x, name):
    x = np.asarray(x, dtype=np.float64)
    if x.ndim != 2 or x.shape[1] != 3 or not np.isfinite(x).all():
        raise ValueError(f'{name} must contain finite [vertices, 3] positions')
    return x


def _faces(f, n, name):
    f = np.asarray(f)
    if f.ndim != 2 or f.shape[1] != 3 or not np.issubdtype(f.dtype, np.integer):
        raise ValueError(f'{name} must contain [triangles, 3] integer indices')
    if f.size and (f.min() < 0 or f.max() >= n):
        raise ValueError(f'{name} index out of range')
    return f.astype(np.intp, copy=False)


def _tolerance(x):
    # Weld coincident UV splits and repeated intersection points, but retain
    # separate geometric features at any meaningful apparel modelling scale.
    return max(1e-9, 64 * np.finfo(np.float64).eps * np.max(np.abs(x), initial=0.))


def sections(x, f, z):
    """Return continuous XY polylines at the world-space horizontal plane z.

    Each array is [n, 2] in metres; a closed path repeats its first vertex at
    the end. The result traces every nonzero-length section edge exactly once.
    Different components are never joined by a convex hull or angular sort.
    Open ends remain open. At a saddle or non-manifold junction (degree > 2),
    maximal paths end at that junction instead of arbitrarily pairing branches.

    Coplanar patches of a conforming triangulation contribute their boundary,
    omitting internal diagonals. Coincident edges and duplicate faces are
    deduplicated geometrically, including split UV vertices. Isolated point
    tangencies and triangles with zero area at numerical tolerance are omitted.
    This is a section of the supplied mesh, not a polygon Boolean operation
    for intersecting coplanar triangles or a test of enclosed volume.
    """
    x = _points(x, 'x')
    f = _faces(f, len(x), 'f')
    z = float(z)
    if not np.isfinite(z):
        raise ValueError('z must be finite')
    if not len(f):
        return []

    tol = _tolerance(x)
    dz = x[:, 2] - z
    dz[np.abs(dz) <= tol] = 0.
    heights = dz[f]
    candidates = f[(heights.min(axis=1) <= 0.) & (heights.max(axis=1) >= 0.)]
    points = []
    grid = defaultdict(list)
    offsets = tuple(product((-1, 0, 1), repeat=2))

    def weld(p):
        key = tuple(np.floor(p / tol).astype(np.int64))
        for dx, dy in offsets:
            for i in grid.get((key[0] + dx, key[1] + dy), ()):
                if np.linalg.norm(points[i] - p) <= tol:
                    return i
        i = len(points)
        points.append(p.copy())
        grid[key].append(i)
        return i

    segments = set()
    coplanar_faces = set()
    for face in candidates:
        tri = x[face]
        edges = tri - np.roll(tri, 1, axis=0)
        longest = np.linalg.norm(edges, axis=1).max()
        area2 = np.linalg.norm(np.cross(tri[1] - tri[0], tri[2] - tri[0]))
        if area2 <= tol * longest:
            continue
        height = dz[face]
        if np.all(height == 0.):
            ids = tuple(sorted(weld(p[:2]) for p in tri))
            if len(set(ids)) == 3:
                coplanar_faces.add(ids)
            continue

        hits = {weld(tri[i, :2]) for i in np.flatnonzero(height == 0.)}
        for i, j in ((0, 1), (1, 2), (2, 0)):
            if height[i] * height[j] < 0.:
                t = height[i] / (height[i] - height[j])
                p = tri[i, :2] + t * (tri[j, :2] - tri[i, :2])
                hits.add(weld(p))
        if len(hits) == 2:
            segments.add(tuple(sorted(hits)))

    incidence = Counter()
    for a, b, c in coplanar_faces:
        incidence.update(((a, b), (b, c), (a, c)))
    for edge, count in incidence.items():
        if count == 1:
            segments.add(edge)
        else:
            segments.discard(edge)

    neighbors = defaultdict(set)
    for a, b in segments:
        neighbors[a].add(b)
        neighbors[b].add(a)
    remaining = set(segments)

    def path(a, b):
        ids = [a, b]
        remaining.remove(tuple(sorted((a, b))))
        while b != ids[0] and len(neighbors[b]) == 2:
            c = next(iter(neighbors[b] - {a}))
            edge = tuple(sorted((b, c)))
            if edge not in remaining:
                break
            remaining.remove(edge)
            ids.append(c)
            a, b = b, c
        return np.asarray([points[i] for i in ids])

    result = []
    # Open contours and branches are traced before the purely cyclic pieces.
    for a in sorted(neighbors):
        if len(neighbors[a]) != 2:
            for b in sorted(neighbors[a]):
                if tuple(sorted((a, b))) in remaining:
                    result.append(path(a, b))
    while remaining:
        result.append(path(*min(remaining)))
    return result


def _nearest_on_triangles(p, tri):
    """Closest point to one query on each supplied closed triangle.

    Test the plane projection against all three half-planes; if outside, the
    closest point is on one of the three edges. A degenerate triangle contributes
    its line segments or point, so no division by its zero area is required.
    """
    a = tri
    edge = np.roll(tri, -1, axis=1) - a
    relative = p - a
    length2 = np.einsum('ijk,ijk->ij', edge, edge)
    t = np.divide(np.einsum('ijk,ijk->ij', relative, edge), length2,
                  out=np.zeros_like(length2), where=length2 > 0.)
    edge_points = a + np.clip(t, 0., 1.)[..., None] * edge
    edge_distance2 = np.sum((edge_points - p)**2, axis=2)
    i = np.arange(len(tri))
    which = np.argmin(edge_distance2, axis=1)
    nearest = edge_points[i, which]

    normal = np.cross(edge[:, 0], tri[:, 2] - tri[:, 0])
    normal2 = np.einsum('ij,ij->i', normal, normal)
    half_planes = np.einsum('ijk,ik->ij', np.cross(edge, relative), normal)
    inside = (normal2 > 0.) & np.all(half_planes >= 0., axis=1)
    use = np.flatnonzero(inside)
    height = np.sum(relative[use, 0] * normal[use], axis=1) / normal2[use]
    nearest[use] = p - height[:, None] * normal[use]
    return nearest


def seam_clearance(seam, b, bf):
    """Unsigned distance from each seam segment's start and midpoint to skin.

    ``seam`` is an ordered closed 3-D material seam, without a duplicate last
    vertex. ``b``, ``bf`` are the posed original body vertices and triangle
    indices. Returns a dict with ``fraction`` [0., .5], ``sample_m`` and
    ``nearest_m`` [segments, 2, 3], ``distance_m`` and ``triangle_id``
    [segments, 2]. Triangle indices refer to the input bf, including duplicates.

    This is point sampling, not a continuous seam/surface clearance or a
    signed penetration test. Small distances alone do not establish contact,
    pressure or load transfer. Even a body vertex is a valid closest point.
    """
    seam = _points(seam, 'seam')
    b = _points(b, 'b')
    bf = _faces(bf, len(b), 'bf')
    if len(seam) < 3 or not len(bf):
        raise ValueError('Expected at least three seam vertices and a body triangle')
    delta = np.roll(seam, -1, axis=0) - seam
    if np.any(np.linalg.norm(delta, axis=1) <= _tolerance(seam)):
        raise ValueError('Seam has duplicate endpoints or a zero-length segment')

    fraction = np.array([0., .5])
    sample = seam[:, None] + fraction[None, :, None] * delta[:, None]
    query = sample.reshape(-1, 3)
    tri = b[bf]
    centers = tri.mean(axis=1)
    radius = np.linalg.norm(tri - centers[:, None], axis=2).max(axis=1)
    tree = cKDTree(centers)
    # A nearest referenced vertex provides a valid distance upper bound. A
    # triangle's bounding sphere and AABB safely exclude further candidates;
    # the final distances are evaluated on the actual closed triangles.
    vertex_tree = cKDTree(b[np.unique(bf)])
    upper, _ = vertex_tree.query(query)
    tol = max(_tolerance(b), _tolerance(seam))
    candidates = tree.query_ball_point(query, upper + radius.max() + tol,
                                       return_sorted=True)
    lo, hi = tri.min(axis=1), tri.max(axis=1)
    nearest = np.empty_like(query)
    distance = np.empty(len(query))
    triangle_id = np.empty(len(query), dtype=np.intp)
    for k, (p, ids) in enumerate(zip(query, candidates)):
        ids = np.asarray(ids, dtype=np.intp)
        outside = np.maximum(np.maximum(lo[ids] - p, p - hi[ids]), 0.)
        ids = ids[np.linalg.norm(outside, axis=1) <= upper[k] + tol]
        if not len(ids):
            raise ArithmeticError('No triangle remains within the vertex distance bound')
        q = _nearest_on_triangles(p, tri[ids])
        d2 = np.sum((q - p)**2, axis=1)
        j = int(np.argmin(d2))
        nearest[k] = q[j]
        distance[k] = np.sqrt(d2[j])
        triangle_id[k] = ids[j]
    return dict(fraction=fraction, sample_m=sample,
                distance_m=distance.reshape(sample.shape[:2]),
                nearest_m=nearest.reshape(sample.shape),
                triangle_id=triangle_id.reshape(sample.shape[:2]))


def _inside_linear(lo,hi,a,b,strict=False):
    """Clip an interval by a + u*b >= 0. Strict removes constant equality."""
    zero=b==0.
    hi[zero & ((a<=0.) if strict else (a<0.))]=-1.
    bound=np.divide(-a,b,out=np.zeros_like(a),where=~zero)
    np.maximum(lo,bound,out=lo,where=b>0.)
    np.minimum(hi,bound,out=hi,where=b<0.)


def _inside_ball(lo,hi,p,d,r):
    """Clip an interval by squared Euclidean norm |p + u*d|^2 < r^2."""
    speed=np.einsum('ij,ij->i',d,d)
    move=speed>1.e-32
    t=np.divide(-np.einsum('ij,ij->i',p,d),speed,out=np.zeros_like(speed),where=move)
    near=p+t[:,None]*d
    q=r*r-np.einsum('ij,ij->i',near,near)
    hi[q<=0.]=-1.
    w=np.sqrt(np.divide(np.maximum(0.,q),speed,out=np.zeros_like(speed),where=move))
    np.maximum(lo,t-w,out=lo,where=move)
    np.minimum(hi,t+w,out=hi,where=move)


def _triangle_intervals(first,step,tri,r):
    """Segment intersects a triangle swept by a sphere of radius r.

    The Minkowski sum is the union of a triangular prism, three edge
    cylinders and three balls. The union is convex. Work on the original
    triangles, without convexifying the skin or joining components.
    """
    n=len(tri)
    dot=lambda a,b:np.einsum('ij,ij->i',a,b)
    def unit(v):
        length=np.linalg.norm(v,axis=1)
        return np.divide(v,length[:,None],out=np.zeros_like(v),where=length[:,None]>0.),length
    E=np.roll(tri,-1,axis=1)-tri
    U,l=unit(np.cross(E[:,0],E[:,1]))
    left=np.zeros(n);right=np.ones(n)
    right[l==0.]=-1.
    height=dot(first-tri[:,0],U);velocity=dot(step,U)
    _inside_linear(left,right,r-height,-velocity,True)
    _inside_linear(left,right,r+height, velocity,True)
    for i in range(3):
        normal=np.cross(U,E[:,i])
        _inside_linear(left,right,dot(normal,first-tri[:,i]),dot(normal,step))
    a=np.where(left<right,left,1.)
    b=np.where(left<right,right,0.)
    def include(low,high):
        good=low<high
        np.minimum(a,low,out=a,where=good)
        np.maximum(b,high,out=b,where=good)
    for i in range(3):
        base=first-tri[:,i]
        low=np.zeros(n);high=np.ones(n)
        _inside_ball(low,high,base,step,r)
        include(low,high)
        L,length=unit(E[:,i])
        t=dot(base,L);s=dot(step,L)
        low=np.zeros(n);high=np.ones(n)
        high[length==0.]=-1.
        _inside_linear(low,high,t,s)
        _inside_linear(low,high,length-t,-s)
        _inside_ball(low,high,base-t[:,None]*L,step-s[:,None]*L,r)
        include(low,high)
    return a,b


def seam_proximity(seam,b,bf,radius_m=.002):
    """Length of the *continuous* 3-D polyline within radius_m of skin.

    Returns the union along each original edge as [index, from, to], where
    from/to are fractions of the deformed edge. The loop excludes a repeated
    last vertex. The measure uses strict distance < radius_m; isolated
    tangencies have zero length. Adjacent intervals with a common endpoint
    merge for arc lengths. No claim about signed inside/outside, friction,
    pressure or actual load is implied. Use a separate intersection audit.
    """
    s=_points(seam,'seam');skin=_points(b,'b');faces=_faces(bf,len(skin),'bf')
    r=float(radius_m)
    if not np.isfinite(r) or r<=0. or len(s)<3 or not len(faces):
        raise ValueError('Need a positive radius, a closed material seam and a triangle surface')
    dv=np.roll(s,-1,axis=0)-s
    length=np.linalg.norm(dv,axis=1)
    if min(length)<=_tolerance(s):raise ValueError('Degenerate seam')
    tri=skin[faces]
    lower,upper=tri.min(axis=1),tri.max(axis=1)
    mid=(lower+upper)*.5
    tree=cKDTree(mid)
    rho=np.linalg.norm((upper-lower)*.5,axis=1).max()
    tol=_tolerance(skin)
    groups=tree.query_ball_point(s+dv*.5,rho+r+tol+length*.5,return_sorted=True)
    j=np.repeat(np.arange(len(s)),[len(g)for g in groups])
    h=np.fromiter((i for g in groups for i in g),int,count=len(j))
    segments=[]
    if len(j):
        lo=np.minimum(s,s+dv)-r-tol
        hi=np.maximum(s,s+dv)+r+tol
        mask=np.all((hi[j]>=lower[h])&(lo[j]<=upper[h]),axis=1)
        j=j[mask];h=h[mask]
        x,y=_triangle_intervals(s[j],dv[j],tri[h],r)
        for k in np.lexsort((x,j)):
            if x[k]>=y[k]:continue
            if segments and segments[-1][0]==j[k] and x[k]<=segments[-1][2]+1.e-12:
                segments[-1][2]=max(segments[-1][2],float(y[k]))
            else:segments.append([int(j[k]),float(x[k]),float(y[k])])
    offsets=np.r_[0.,np.cumsum(length)]
    total=float(offsets[-1]);arcs=[]
    for i,start,end in segments:
        a=float(offsets[i]+start*length[i]);b=float(offsets[i]+end*length[i])
        if arcs and a<=arcs[-1][1]+1.e-13:arcs[-1][1]=max(b,arcs[-1][1])
        else:arcs.append([a,b])
    amount=sum(b-a for a,b in arcs)
    if len(arcs)>1 and arcs[0][0]<=1.e-13 and arcs[-1][1]>=total-1.e-13:
        arcs[-1][1]=total+arcs[0][1]
        del arcs[0]
    longest=max((b-a for a,b in arcs),default=0.)
    longest_out=max(0.,max(((arcs[(i+1)%len(arcs)][0]+(total if i+1==len(arcs) else 0.))-b
        for i,(_,b)in enumerate(arcs)),default=total))
    return dict(radius_m=r,length_m=total,near_m=amount,fraction=amount/total,
                longest_near_m=longest,longest_far_m=longest_out,arc_count=len(arcs),
                intervals=segments)

