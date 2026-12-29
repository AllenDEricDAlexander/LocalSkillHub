"""Implicit thin-shell integration by incremental potential minimization.

All quantities use m, kg, N, s, rad. A fixed mask is only for fixtures in
bench tests. A garment is held up through resolved contacts. An initial guess
may accelerate Newton's method, but does not change the load or rest chart.
"""
from dataclasses import dataclass
import numpy as np

def max_norm(q):
    return float(np.sqrt(np.einsum('ij,ij->i',q,q).max(initial=0.)))

@dataclass
class Step:
    x:np.ndarray
    v:np.ndarray
    record:dict
    gradient:np.ndarray
    normal:np.ndarray | None
    friction:np.ndarray | None
    memory:np.ndarray | None=None

@dataclass(frozen=True)
class Settings:
    gravity:tuple=(0.,0.,-9.80665)
    drag:float=1.5
    strain_time:float=.001
    bending_time:float=.002
    max_iter:int=75
    tolerance:float=1.e-6
    armijo:float=1.e-4
    force_tolerance:float=5.e-5
    friction_updates:int=8
    def __post_init__(self):
        q=[self.drag,self.strain_time,self.bending_time]
        if (not np.isfinite([*q,*self.gravity,self.tolerance]).all() or min(q)<0. or len(self.gravity)!=3 or
            self.max_iter<1 or self.friction_updates<0 or not np.isfinite(self.force_tolerance) or self.force_tolerance<=0. or self.tolerance<=0. or not 0.<self.armijo<1.):
            raise ValueError('Invalid physical or solver settings')


def advance(sheet,x0,v0,h,settings=Settings(),*,fixed=None,contact=None,
            body0=None,body1=None,guess=None,external=None,trace=None,memory=None):
    """One implicit Euler step. Viscous force = -m*drag*v, with additional
    objective Kelvin terms on strain and on changes of dihedral. Lag dry
    friction in a convex tangential subproblem. By default check the current
    basis and refresh until the residual criterion is satisfied. Setting zero
    updates explicitly selects one lagged solve; this may retain a tangential
    impulse during lift-off and is not an instantaneous friction estimate. Use a projected positive tangent for search only.
    Return diagnostics even on hitting the iteration cap. No silent projection.
    """
    n=sheet.n
    if h<=0 or not np.isfinite(h):raise ValueError('Positive finite timestep required')
    x0=np.ascontiguousarray(x0,float);v0=np.asarray(v0,float)
    if x0.shape!=(n,3) or v0.shape!=x0.shape or not np.isfinite([x0,v0]).all():raise ValueError('Invalid dynamic state')
    pin=np.zeros(n,np.int32) if fixed is None else np.asarray(fixed,np.int32)
    if pin.shape!=(n,)or np.any((pin!=0)&(pin!=1)):raise ValueError('Invalid fixture mask')
    constrained=pin.astype(bool)
    k=settings
    damp=1.+k.drag*h
    diag=sheet.mass*(damp/h**2)
    target=x0+(v0*h+np.asarray(k.gravity)*h*h)/damp
    if external is not None:target+=np.asarray(external,float)/diag[:,None]
    visc=k.strain_time/h;bvisc=k.bending_time/h
    if memory is None:sheet.prepare(x0)
    else:sheet.prepare(x0,memory)
    x=x0.copy()
    moving=False
    if contact is not None:
        env=contact.start(x0,body0,h)
        body=np.array(env[n:],order='C')
        dest=body if body1 is None else np.ascontiguousarray(body1,float)
        if dest.shape!=body.shape or not np.isfinite(dest).all():raise ValueError('Invalid prescribed skin pose')
        moving=not np.array_equal(body,dest)
        C=contact.lagged
    elif body0 is not None or body1 is not None:raise ValueError('Skin provided without contact physics')
    if guess is not None:
        y=np.array(guess,dtype=float,order='C')
        if y.shape!=x.shape or not np.isfinite(y).all():raise ValueError('Invalid initial guess')
        y[constrained]=x0[constrained]
        if contact is None:x=y
        else:
            other=contact.join(y,dest)
            safe,box=contact.bound(env,other)
            if safe>=1.:
                try:proposed=contact.active(other,box)
                except contact.invalid_trial:pass
                else:env=other;x=y;body=dest;moving=False;C=proposed
    it=backtracks=blocked=transport=0
    last=0.
    smallest=1.
    converged=False
    loss=0.
    updates=0;friction_error=0.;net_error=0.;consistent=contact is None or not contact.mu
    while True:
        ee,g,*_=sheet.eval(x,2,visc,bvisc)
        z=x-target
        g+=z*diag[:,None]
        e=sum(ee)+.5*np.einsum('ij,ij,i->',z,z,diag)
        H=normal=friction=None
        ec=0.
        if contact is not None:
            ec,normal,friction,H=contact.force(env,C)
            e+=ec
            g+=normal[:n]+friction[:n]
        resid=g.copy()
        resid[constrained]=0.
        if moving:
            db=dest-body
            if H is not None:
                # Eliminate prescribed body displacements, including tangential coupling.
                rhs=np.zeros(3*len(env));rhs[3*n:]=db.ravel()
                resid+=(H@rhs)[:3*n].reshape(n,3)
        dx=sheet.direction(-resid,diag,H,pin)
        update=max_norm(dx)
        if trace is not None:trace(it,e,update,max_norm(resid),last,0 if contact is None else len(C),moving)
        if not moving and update<=k.tolerance and max_norm(resid)<=k.force_tolerance:
            if contact is not None and contact.mu:
                fresh=contact.refresh(env,C)
                diff=fresh-friction
                friction_error=max_norm(diff)
                net_error=float(np.linalg.norm(diff[n:].sum(0)))
                limit=k.force_tolerance
                corrected=resid+diff[:n]
                corrected[constrained]=0.
                consistent=(friction_error<=limit and max_norm(corrected)<=limit
                            and net_error<=limit*max(1.,np.sqrt(n)/4.))
                if k.friction_updates:
                    if consistent:
                        friction=fresh;resid=corrected;g+=diff[:n]
                        updated=contact.energy(env,C)
                        e+=updated-ec;ec=updated
                    elif updates>=k.friction_updates or it>=k.max_iter:
                        break
                    else:
                        updates+=1
                        continue
            converged=True
            break
        if it>=k.max_iter:break
        it+=1
        descent=np.einsum('ij,ij->',g,dx)
        if not moving and descent>=0:raise RuntimeError('Non-descent elastic update')
        scale=1.
        if contact is not None:
            end=contact.join(x+dx,dest)
            scale,box=contact.bound(env,end)
            if not 0.<scale<=1.:raise RuntimeError('Zero CCD step: inspect initial clearance and degeneracies')
            blocked+=int(scale<1.)
            smallest=min(smallest,scale)
        if moving:
            # Homotopy only for prescribed Dirichlet data. Do not impose a skin
            # displacement on any garment point or accept a partial end pose.
            transport+=1
            body=dest if scale>=1. else body+db*scale
            moving=scale<1.
            x=x+scale*dx
            env=contact.join(x,body)
            C=contact.active(env,box)
        else:
            for _ in range(36):
                next_x=x+scale*dx
                r=next_x-target
                try:
                    trial=sum(sheet.eval(next_x,0,visc,bvisc)[0])+.5*np.einsum('ij,ij,i->',r,r,diag)
                except ValueError:trial=np.inf
                if contact is not None:
                    next_env=contact.join(next_x,body)
                    try:
                        next_C=contact.active(next_env,box)
                        if contact.sufficient_margin(env,C,next_env,next_C):
                            trial+=contact.energy(next_env,next_C)
                        else:trial=np.inf
                    except contact.invalid_trial:
                        # A CCD endpoint at roundoff distance from the exclusion
                        # core is infeasible. Never weaken the distance or clip it.
                        trial=np.inf
                if np.isfinite(trial) and trial<=e+k.armijo*scale*descent+2.e-15*max(1.,abs(e)):break
                scale*=.5;backtracks+=1
            else:break  # Reject this increment; the caller will reduce the timestep.
            x=next_x
            if contact is not None:env=next_env;C=next_C
            loss+=e-trial
        last=scale
    if moving:raise RuntimeError('Prescribed pose was not reached; reduce the time interval')
    fraction=1.
    if converged and contact is not None:
        fraction=contact.path_fraction(env)
        converged=bool(fraction==1.)
    v=(x-x0)/h
    record=dict(trajectory_fraction=fraction,dt_s=float(h),iterations=it,backtracks=backtracks,ccd_limited=blocked,transport=transport,
        min_ccd_fraction=float(smallest),converged=converged,dx_inf_m=update,residual_max_N=max_norm(resid),
        residual_vector_N=resid.sum(0).tolist(),residual_rms_N=float(np.sqrt(np.sum(resid**2)/n)),
        objective_J=float(e),descent_J=float(loss),elastic_J=[float(vv)for vv in ee[:5]],viscous_J=float(ee[5]),
        kinetic_J=float(.5*np.einsum('ij,ij,i->',v,v,sheet.mass)),max_speed_m_s=max_norm(v))
    if contact is not None:
        record.update(contacts=len(C),contact_potential_J=float(ec),friction_refreshes=updates,
            friction_consistent=bool(consistent),friction_mismatch_N=friction_error,friction_net_mismatch_N=net_error,
            friction_mode='updated' if k.friction_updates else 'one_lag',
            normal_N=normal[n:].sum(0).tolist(),friction_N=friction[n:].sum(0).tolist(),
            contact_min_m=float(np.sqrt(C.compute_minimum_distance(contact.mesh,env))) if len(C) else None)
    # The gradients on prescribed vertices are forces supplied by the wearer's body
    # to the cloth (Newton III). Cloth-side gradients include internal self-contact.
    carried=None
    if getattr(sheet,'cycles',None):
        # Cyclic integrals include an incremental contribution from history.
        # They cannot be reported as stored elastic energy.
        record['incremental_material_potential_J']=record.pop('elastic_J')
        if converged:carried=sheet.trial_memory()
    return Step(x,v,record,g,normal,friction,carried)

