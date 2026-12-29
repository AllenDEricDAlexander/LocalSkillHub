"""Bridge fitted CAD-style panel charts to the free-shell driver.

Only NumPy is required here. A pre-positioned, explicitly sewn assembly is
needed. Reference data come from the cut, never the draped or displayed shape.
"""
import numpy as np


def orientation(faces):
    """Orient each connected component consistently. Preserve open boundaries."""
    edges={};adj=[[]for _ in faces]
    for i,t in enumerate(faces.tolist()):
        for a,b in zip(t,t[1:]+t[:1]):
            if a==b:raise ValueError('Collapsed stitched edge')
            key=min(a,b),max(a,b)
            if key not in edges:edges[key]=(i,a<b)
            else:
                if edges[key] is None:raise ValueError('More than two incident panels on an edge')
                j,forward=edges[key];flip=(a<b)==forward
                adj[i].append((j,flip));adj[j].append((i,flip));edges[key]=None
    assigned=np.zeros(len(faces),bool);reversed_face=np.zeros(len(faces),bool)
    for i in range(len(faces)):
        if assigned[i]:continue
        assigned[i]=True
        stack=[i]
        while stack:
            a=stack.pop()
            for b,toggle in adj[a]:
                required=reversed_face[a]^toggle
                if assigned[b]:
                    if reversed_face[b]!=required:raise ValueError('Inconsistent seam orientation')
                else:
                    assigned[b]=True;reversed_face[b]=required;stack.append(b)
    return reversed_face


def from_cut(cut,placed,*,warp_xy,material_ids,max_gap_m=.0015):
    """Return a dictionary of free-shell arrays and the old-to-sewn point map.

    placed is a V x 3 *metre* array in cut-point order, e.g., a short trial sew.
    warp_xy is one nonzero in-plane grain vector per panel (not per material).
    material_ids maps names from Cut.mat to integer indices of constitutive laws.
    A measured seam tolerance must be supplied if the operation needs one other
    than the default 1.5 mm. No display UV seam or old fixture pin is inherited.
    """
    x=np.asarray(placed,float)
    if x.shape!=np.shape(cut.pts) or not np.isfinite(x).all():raise ValueError('Check the positioned cut')
    if not np.isfinite(max_gap_m) or max_gap_m<0.:raise ValueError('Bad seam tolerance')
    if cut.gaps(x).max()>max_gap_m*1000:raise ValueError('Close the open seams before releasing the assembly')
    v=np.asarray(cut.weld_map()).reshape(-1)
    y,_=cut.stitch(x,v)
    quads=np.asarray(cut.faces,dtype=np.int32)
    if quads.ndim!=2 or quads.shape[1]!=4:raise ValueError('Expected Cut quads')
    grain=np.asarray(warp_xy,float)
    if (grain.shape!=(int(max(cut.group))+1,2)or not np.isfinite(grain).all()
        or np.any(np.linalg.norm(grain,axis=1)<1.e-12)):raise ValueError('Give the grain in every flat panel')
    grain=grain/np.linalg.norm(grain,axis=1)[:,None]
    grain=grain[np.repeat(cut.group,2)]
    transform=np.stack([grain,np.c_[-grain[:,1],grain[:,0]]],axis=2)
    # Maintain the cut's original 2-D IDs until all flips have been applied.
    src=quads[:,[[0,1,2],[2,3,0]]].reshape(-1,3)
    flip=orientation(v[src])
    src[flip]=src[flip][:,::-1]
    uv=np.asarray(cut.flat,float)[src]@transform
    mids=np.asarray([material_ids[a]for a in cut.mat])
    if mids.dtype.kind not in 'iu' or min(mids)<0.:raise ValueError('Map every panel to a valid material')
    return dict(x=y,faces=v[src],uv=uv,regions=np.repeat(mids,2)),v



def sew_band(assembly,rim,placed_rows,*,width_m,material_id,warp_along=True,
             length_ratio=1.):
    """Sew an untapered band to a closed free boundary, e.g. waist, cuff or neck.

    Supply an ordered boundary *without* a repeated last vertex and one or
    more placed rows *beyond* that boundary. The material reference is based
    only on each original unstrained sewn edge, never on the placed mesh.
    A length_ratio other than one changes the design (ease or draw-in).
    The band is one midsurface. Its material law/mass must represent the
    intended stock and number of plies. This step does not resolve contact.

    Returns a fresh raw panel assembly plus a row-major point-index array.
    Call before adding motion, memory, links, vertex masses or hinge data.
    """
    if set(assembly)!={'x','faces','uv','regions'}:
        raise ValueError('Use raw sewn panels before adding constraints, mass or motion arrays')
    shell=np.asarray(assembly['x'],float)
    f=np.asarray(assembly['faces']);uv=np.asarray(assembly['uv'],float);r=np.asarray(assembly['regions'])
    boundary=np.asarray(rim);placed=np.asarray(placed_rows,float)
    if (shell.ndim!=2 or shell.shape[1]!=3 or f.dtype.kind not in 'iu' or f.ndim!=2
        or f.shape[1]!=3 or not f.size or f.min()<0 or f.max()>=len(shell)
        or uv.shape!=(len(f),3,2) or r.shape!=(len(f),) or r.dtype.kind not in 'iu'
        or r.min()<0 or not np.isfinite(uv).all() or not np.isfinite(shell).all()):
        raise ValueError('Invalid raw sewn triangle assembly')
    if (boundary.ndim!=1 or boundary.dtype.kind not in 'iu' or len(boundary)<3
        or len(np.unique(boundary))!=len(boundary) or boundary.min()<0 or boundary.max()>=len(shell)):
        raise ValueError('Expected a simple ordered loop with no duplicate points')
    if (placed.ndim!=3 or not len(placed) or placed.shape[1:]!=(len(boundary),3)
        or not np.isfinite(placed).all()):
        raise ValueError('One or more placed rows beyond the join are required')
    if (not np.isfinite([width_m,length_ratio]).all() or width_m<=0 or length_ratio<=0
        or isinstance(material_id,(bool,np.bool_)) or not isinstance(material_id,(int,np.integer))
        or material_id<0 or not isinstance(warp_along,(bool,np.bool_))):
        raise ValueError('Invalid band dimensions, grain or material id')
    # Require a free boundary. A second panel sharing the same edge would
    # produce a non-manifold stack and ambiguous bending.
    target={tuple(sorted((a,b))):i for i,(a,b)in enumerate(zip(boundary,np.roll(boundary,-1)))}
    rest=np.zeros(len(boundary));seen=np.zeros(len(boundary),int)
    for edge in range(3):
        right=(edge+1)%3
        for face_id,(a,b)in enumerate(f[:,[edge,right]]):
            k=target.get((min(a,b),max(a,b)))
            if k is None:continue
            seen[k]+=1
            rest[k]=np.linalg.norm(uv[face_id,edge]-uv[face_id,right])
    if not (seen==1).all()or min(rest)<1.e-9:raise ValueError('Ring must trace a single free boundary')
    n=len(boundary);layers=len(placed)
    grid=np.vstack([boundary.astype(np.int64),len(shell)+np.arange(n*layers).reshape(layers,n)])
    flat=np.stack(np.meshgrid(np.r_[0.,np.cumsum(rest)]*length_ratio,
                  np.linspace(0.,width_m,layers+1)),axis=-1)
    if not warp_along:flat=flat[...,::-1]
    i,j=[v.ravel()for v in np.indices((layers,n))]
    tris=np.array([[[0,1,2],[2,3,0]],[[0,1,3],[3,1,2]]])[((i+j)&1)]
    row=i[:,None,None]+np.array([0,1,1,0])[tris]
    col=j[:,None,None]+np.array([0,0,1,1])[tris]
    extra=grid[row,col%n].reshape(-1,3)
    planar=flat[row,col].reshape(-1,3,2)
    F=np.vstack([f.astype(np.int64),extra]);U=np.vstack([uv,planar])
    flip=orientation(F)
    if flip[:len(f)].any():raise ValueError('Orient the original panels consistently first')
    F[flip]=F[flip,::-1];U[flip]=U[flip,::-1]
    X=np.vstack([shell,placed.reshape(-1,3)])
    p=X[F[len(f):]]
    if np.min(np.linalg.norm(np.cross(p[:,1]-p[:,0],p[:,2]-p[:,0]),axis=1))<1.e-12:
        raise ValueError('Collapsed starting band')
    out=dict(x=X,faces=F,uv=U,regions=np.r_[r.astype(np.int64),np.full(len(extra),int(material_id))])
    return out,grid
