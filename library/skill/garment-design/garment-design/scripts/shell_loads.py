"""Recover *external* loads on cloth from the evaluated collision stencils.

The sign is the force exerted on a dynamic point. Internal contact can change
the local shape but must not be counted as support from the wearer. Supply the
same active set and friction history used in the accepted solve. The arrays of
gradients are recomputed one stencil at a time and checked against the sum.
"""
import numpy as np


def resolve(interface,positions,contacts,*,normal=None,friction=None,atol=2.e-8):
    if not 0.<atol<1.:raise ValueError('Use a positive small absolute tolerance in N')
    n=interface.n
    mesh=interface.mesh
    edges,faces=mesh.edges,mesh.faces
    x=np.asfortranarray(positions,float)
    if x.shape!=(n+interface.nb,3) or not np.isfinite(x).all():
        raise ValueError('Use the colliding vertices at this time step')
    if getattr(interface,'prev',None)is None:raise ValueError('Start the friction history first')
    sets=[(contacts,interface.barrier,x,normal),
          (interface.tangent,interface.dry,x-interface.prev,friction)]
    counts={};out={}
    for k,(active,potential,dx,reference)in zip(('normal','friction'),sets):
        # The barrier and friction gradients have the opposite sign to a
        # force applied to dynamic nodes. Include mollifier contributions.
        external=np.zeros_like(x);internal=np.zeros_like(x)
        counts[k]={'external':0,'self':0}
        for kind in ['vv_collisions','ev_collisions','ee_collisions','fv_collisions']:
            for pair in getattr(active,kind):
                ids=np.array(pair.vertex_ids(edges,faces),int)
                ids=ids[ids>=0]
                if len(ids)<2 or not np.any(ids<n) or max(ids)>=len(x):
                    raise ValueError('Unexpected prescribed-only interaction or invalid indices')
                g=potential.gradient(pair,dx[ids].ravel()).reshape(-1,3)
                if not np.isfinite(g).all():raise ArithmeticError('Nonfinite stencil')
                if np.any(ids>=n):
                    counts[k]['external']+=1
                    np.add.at(external,ids,g)
                else:
                    counts[k]['self']+=1
                    np.add.at(internal,ids,g)
        if sum(counts[k].values())!=len(active):
            raise ValueError('Unsupported collision primitive')
        if reference is None:
            reference=(potential.gradient(active,mesh,np.asfortranarray(dx)).reshape(-1,3)
                       if len(active)else np.zeros_like(x))
        if (np.shape(reference)!=x.shape or not np.isfinite(reference).all()
             or np.max(abs(reference-external-internal))>atol):
            raise ValueError('Contact gradients disagree. Check the accepted lagged state or active set')
        if max(np.linalg.norm(g.sum(0))for g in [external,internal])>atol:
            raise ArithmeticError('Force on the two sides did not cancel')
        out[k]=-external[:n]
        out[k+'_self']=-internal[:n]
        out[k+'_opposite']=-external[n:]
    out['counts']=counts
    return out


def zones(loads,labels,names):
    """Allocate the nodal external forces to disjoint material point groups."""
    a=np.asarray(labels)
    n=len(loads['normal'])
    if (a.shape!=(n,) or a.dtype.kind not in 'iu' or min(a)<0 or max(a)>=len(names)
            or len(set(names))!=len(names)):
        raise ValueError('Assign exactly one valid zone to each free vertex')
    z=loads['normal']+loads['friction']
    out={}
    for k,key in enumerate(names):
        m=a==k
        out[key]=dict(points=int(m.sum()),normal_N=loads['normal'][m].sum(0).tolist(),
          friction_N=loads['friction'][m].sum(0).tolist(),support_N=z[m].sum(0).tolist(),
          loaded_points=int(np.count_nonzero(np.linalg.norm(z[m],axis=1)>1.e-8)))
    return out
