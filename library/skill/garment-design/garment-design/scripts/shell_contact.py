"""Barrier contact for shell surfaces and prescribed triangle skins.

A single exclusion distance applies to all interacting pairs. This simplifying
assumption is explicit, especially for multi-fabric garments. External checks
are required for initial placement, topology and interpolated frame trajectories.
"""
import numpy as np
import ipctk as ipc


def triangles_to_edges(f,links=()):
    e=np.vstack((f[:,[0,1]],f[:,[1,2]],f[:,[2,0]],np.asarray(links,np.int32).reshape(-1,2)))
    return np.asfortranarray(np.unique(np.sort(e,axis=1),axis=0),np.int32)


class InfeasibleTrial(ValueError):
    """A proposed Newton iterate touched the exclusion core."""


class Interface:
    invalid_trial=InfeasibleTrial
    def __init__(self,sheet,x,body=None,bf=(),*,dmin=.00035,dhat=.0012,stiffness=None,mu=.32,
                 slip_velocity=.0015,wire_edges=(),workers=2,scheme="area",wire_width=.007,guard_fraction=0.):
        if not np.isfinite(guard_fraction) or not 0.<=guard_fraction<1.:
            raise ValueError('Invalid interior step fraction')
        self.guard_fraction=guard_fraction
        if scheme not in ('area','point'):raise ValueError('Choose area or point quadrature')
        self.weighted=scheme=='area'
        stiffness=(150. if self.weighted else 1.e6) if stiffness is None else stiffness
        self.stiffness=stiffness
        if min(dmin,mu)<0. or min(dhat,stiffness,slip_velocity)<=0. or not np.isfinite(
                [dmin,dhat,stiffness,mu,slip_velocity]).all():raise ValueError('Contact parameters must be finite and physical')
        if workers is not None:
            if isinstance(workers,bool) or int(workers)!=workers or workers<1:
                raise ValueError('workers must be a positive integer or None')
            ipc.set_num_threads(int(workers))
        self.mu=mu;self.dmin=dmin;self.dhat=dhat;self.slip_velocity=slip_velocity
        self.n=sheet.n
        self.nb=0 if body is None else len(body)
        X=self.join(x,body)
        bf=np.asarray(bf)
        if (self.nb>0)!=bool(bf.size):raise ValueError('Each prescribed mesh requires triangles and vertices')
        if bf.size and (bf.dtype.kind not in 'iu' or bf.ndim!=2 or bf.shape[1]!=3 or bf.min()<0 or bf.max()>=self.nb):
            raise ValueError('Invalid prescribed surface')
        f=np.asfortranarray(np.vstack((sheet.faces,self.n+bf.reshape(-1,3))),np.int32)
        w=np.asarray(wire_edges)
        if w.size and (w.dtype.kind not in 'iu' or w.ndim!=2 or w.shape[1]!=2 or w.min()<0 or w.max()>=self.n):
            raise ValueError('Invalid wires')
        e=triangles_to_edges(f,w)
        self.mesh=ipc.CollisionMesh(X,e,f)
        if self.nb:self.mesh.can_collide=ipc.make_static_obstacle_filter(self.n)
        if self.weighted:
            # Use cold material areas even when the initial dressing placement is
            # strained. The prescribed obstacle keeps its original area measure.
            a=np.asarray(self.mesh.vertex_areas).copy()
            b=np.asarray(self.mesh.edge_areas).copy()
            a[:self.n]=np.bincount(sheet.faces.ravel(),np.repeat(sheet.area/3,3),minlength=self.n)
            ef=np.vstack((sheet.faces[:,:2],sheet.faces[:,1:],sheet.faces[:,[2,0]]))
            sortkey=lambda ids:np.min(ids,axis=1).astype(np.int64)*len(X)+np.max(ids,axis=1)
            keys=sortkey(e)
            b[e[:,1]<self.n]=0.
            np.add.at(b,np.searchsorted(keys,sortkey(ef)),np.tile(sheet.area/3,3))
            if w.size:
                if not np.isfinite(wire_width) or wire_width<=0.:raise ValueError('Positive rest tape width required')
                slot=np.searchsorted(keys,sortkey(w))
                if not np.array_equal(w,sheet.links):
                    raise ValueError('Weighted wire contacts require the complete list of cold links')
                area=sheet.axial[:,0]*wire_width
                np.add.at(b,slot,area)
                np.add.at(a,w.ravel(),np.repeat(.5*area,2))
            if np.any(a[:self.n]<=0.):raise ValueError('Missing area for dynamic contact vertices')
            self.mesh.vertex_areas=a
            self.mesh.edge_areas=b
        self.barrier=ipc.BarrierPotential(dhat,stiffness,self.weighted)
        self.narrow=ipc.AdditiveCCD()
        self.clamp=ipc.PSDProjectionMethod.CLAMP
        if not np.isfinite(X).all()or ipc.has_intersections(self.mesh,X):
            raise ValueError('Initial surfaces intersect. Reposition the stock pieces without changing the reference chart.')
        self.active(X)
    def join(self,x,body):
        y=np.empty((self.n+self.nb,3),order='F')
        if np.shape(x)!=(self.n,3):raise ValueError('Wrong cloth dimensions')
        y[:self.n]=x
        if self.nb:
            if np.shape(body)!=(self.nb,3):raise ValueError('Expected a prescribed skin')
            y[self.n:]=body
        return y

    def active(self,X,box=None):
        c=ipc.NormalCollisions()
        c.use_area_weighting=self.weighted
        if box is None:c.build(self.mesh,X,self.dhat,self.dmin)
        else:c.build(box,self.mesh,X,self.dhat,self.dmin)
        if len(c):
            d2=c.compute_minimum_distance(self.mesh,X)
            if d2<=self.dmin**2:raise InfeasibleTrial(f'Barrier core violated ({np.sqrt(d2):.9g} m <= {self.dmin:.9g} m)')
        return c

    def start(self,x0,b0,h):
        self.prev=X=self.join(x0,b0)
        self.lagged=c=self.active(X)
        self.tangent=ipc.TangentialCollisions()
        if len(c) and self.mu:
            self.tangent.build(self.mesh,X,c,self.barrier,self.mu)
        # Potential takes increments in metres. Scale smoothing speed into metres.
        self.dry=ipc.FrictionPotential(self.slip_velocity*h)
        return X

    def refresh(self,x,c):
        # Update sliding bases and normal magnitudes at this trial end state,
        # while continuing to measure slip from the actual previous state.
        self.tangent=ipc.TangentialCollisions()
        if len(c) and self.mu:
            self.tangent.build(self.mesh,x,c,self.barrier,self.mu)
        if len(self.tangent):
            return self.dry.gradient(self.tangent,self.mesh,x-self.prev).reshape(-1,3)
        return np.zeros_like(x,order='C')

    def bound(self,x,y):
        box=ipc.Candidates()
        box.build(self.mesh,x,y,.5*(self.dmin+self.dhat))
        safe=box.compute_collision_free_stepsize(self.mesh,x,y,self.dmin,self.narrow)
        return safe,box

    def margin(self,X,contacts):
        """Clearance *outside* the barrier core, capped by the active width."""
        if not len(contacts):return self.dhat
        return float(np.sqrt(contacts.compute_minimum_distance(self.mesh,X)))-self.dmin

    def sufficient_margin(self,X,c,Y,t):
        # Near the log singularity even an energy-decreasing trial may produce
        # a numerically singular next Hessian. Limit one search step, never
        # offset a contact, alter a force or impose a new equilibrium distance.
        if not self.guard_fraction or not len(t):return True
        trial=self.margin(Y,t)
        return trial>=.001*self.dhat or trial>=self.guard_fraction*self.margin(X,c)

    def path_fraction(self,x):
        # A Newton search polyline and the subsequently exported straight
        # interpolation need not have the same collision status.
        narrow=ipc.TightInclusionCCD(tolerance=1.e-6,conservative_rescaling=.99)
        return float(ipc.compute_collision_free_stepsize(
            self.mesh,self.prev,x,min_distance=min(self.dmin*.2,5.e-5),narrow_phase_ccd=narrow))

    def energy(self,x,c):
        a=self.barrier(c,self.mesh,x) if len(c) else 0.
        if len(self.tangent):a+=self.dry(self.tangent,self.mesh,x-self.prev)
        return a

    def force(self,x,c):
        g=t=np.zeros_like(x,order='C')
        m,b=self.mesh,self.barrier
        e=0.;H=None
        if len(c):
            e+=b(c,m,x)
            g=b.gradient(c,m,x).reshape(-1,3)
            H=b.hessian(c,m,x,self.clamp)
        if len(self.tangent):
            y=x-self.prev;f=self.dry
            e+=f(self.tangent,m,y)
            t=f.gradient(self.tangent,m,y).reshape(-1,3)
            K=f.hessian(self.tangent,m,y,self.clamp)
            H=K if H is None else H+K
        return e,g,t,H

