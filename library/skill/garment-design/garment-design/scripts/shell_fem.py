"""Thin textile elements. Rest measurements live in 2-D material coordinates (m).

Each triangle may have different material coordinates at a shared seam vertex.
The two axes are warp, weft. The displayed texture map is a separate quantity.
The native implementation needs pybind11, C++17 and Eigen. Compiled files stay
in a local per-user cache, outside the Skill and the product inputs.
"""
from pathlib import Path
from dataclasses import dataclass
from functools import lru_cache
import importlib.util, sys, sysconfig, os, hashlib, platform, subprocess, tempfile
import numpy as np


@lru_cache(None)
def library():
    import pybind11
    candidates=[Path(s)for s in [
        os.environ.get('EIGEN3_INCLUDE_DIR',''),os.environ.get('EIGEN',''),
        *[str(Path(q)/'cmeel.prefix/include/eigen3')for q in sys.path if q],
        '/opt/homebrew/include/eigen3','/usr/include/eigen3','/usr/local/include/eigen3']if s]
    eigen=next((s for s in candidates if (s/'Eigen/Core').is_file()),None)
    if eigen is None:raise RuntimeError('Provide cmeel-eigen or set EIGEN3_INCLUDE_DIR')
    source=Path(__file__).with_name('shell_kernel.cpp')
    apple=platform.system()=='Darwin' and os.environ.get('SHELL_FACTOR','auto')!='eigen'
    flags=['-O3','-DNDEBUG','-DEIGEN_DONT_PARALLELIZE','-fvisibility=hidden','-std=c++17','-shared','-fPIC',
           '-I'+str(eigen),'-I'+pybind11.get_include(),'-I'+sysconfig.get_path('include')]
    if platform.system()=='Darwin':flags.extend(['-undefined','dynamic_lookup'])
    if apple:flags.extend(['-DUSE_ACCELERATE','-framework','Accelerate'])
    key=hashlib.sha256(source.read_bytes()+repr((sys.version,platform.machine(),flags,pybind11.__version__)).encode()).hexdigest()[:22]
    root=Path(os.environ.get('SHELL_BUILD_ROOT',Path.home()/'.cache'/'garment-design'))/key
    target=root/('_woven'+sysconfig.get_config_var('EXT_SUFFIX'))
    if not target.is_file():
        root.mkdir(mode=0o700,exist_ok=True,parents=True)
        with tempfile.TemporaryDirectory(dir=root)as temp:
            out=Path(temp)/target.name
            subprocess.run([os.environ.get('CXX','c++'),*flags,str(source),'-o',str(out)],check=True)
            out.replace(target)
    spec=importlib.util.spec_from_file_location('_woven',target)
    module=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def curve(data):
    a=np.asarray(data,dtype=float)
    if a.ndim==0:a=np.array([[0.,0.],[1.,float(a)]])
    if (a.ndim!=2 or a.shape[1]!=2 or a.shape[0]<2 or np.any(a[0]!=0) or
        np.any(np.diff(a[:,0])<=0.) or np.any(np.diff(a[:,1])<0.) or
        a[1,1]<=0 or not np.isfinite(a).all()):
        raise ValueError('Expected a monotone strain to membrane-force curve starting at (0,0)')
    return a


@dataclass(frozen=True)
class Fabric:
    name:str
    density:float        # kg per square metre
    warp:object          # N/m or table of (engineering strain, N/m)
    weft:object
    shear:object         # N/m per radian or table of (radians, N/m)
    warp_bending:float   # N m per unit-width plate
    weft_bending:float
    thickness:float      # m

    # If supplied, these define the *entire* elastic membrane, replacing
    # warp/weft/shear curves. Their first slopes remain damping scales only.
    # [tension floor, warp q/c1/c2/sat, weft q/c1/c2/sat, delta,
    #  sum-of-strain k1/k3, shear k1/k3, weft tension floor], SI. See references/mechanics.md.
    coupled:tuple=()

    def __post_init__(self):
        if len(self.coupled):
            z=np.asarray(self.coupled,float)
            if (z.shape!=(15,) or not np.isfinite(z).all() or np.any(np.delete(z,[4,8])<0.) or
                np.any(z[[0,2,6,9,12,14]]<=0.) or z[2]+z[4]/z[9]<=0. or z[6]+z[8]/z[9]<=0.):
                raise ValueError('Invalid orthotropic coupling parameters')
        v=[self.density,self.warp_bending,self.weft_bending,self.thickness]
        if not self.name or not np.isfinite(v).all() or min(v)<=0.:raise ValueError('Positive finite sheet properties required')
        for key in ('warp','weft','shear'):curve(getattr(self,key))


def coordinates(uv):
    uv=np.asarray(uv,float)
    if uv.ndim!=3 or uv.shape[1:]!=(3,2)or not np.isfinite(uv).all():raise ValueError('Expected per-triangle flat material coordinates in metres')
    basis=uv[:,1:]-uv[:,0,None]
    area=.5*abs(np.linalg.det(basis))
    if np.any(area<1.e-12):raise ValueError('Degenerate rest pattern')
    inverse=np.linalg.inv(basis)
    coeff=np.concatenate([-inverse.sum(axis=2,keepdims=True),inverse],axis=2)
    return area,coeff


def _ids(a,width,n,name):
    a=np.asarray(a)
    if not a.size:return np.empty((0,width),np.int32)
    if a.ndim!=2 or a.shape[1]!=width or a.dtype.kind not in 'iu' or a.min()<0 or a.max()>=n:
        raise ValueError(name+' has a bad index')
    if np.any(np.diff(np.sort(a,axis=1),axis=1)==0):raise ValueError('Repeated vertex in '+name)
    return np.ascontiguousarray(a,np.int32)


def hinge_table(f,uv,area,warp_b,weft_b):
    """Integrate a curvature jump over its dual strip. Rest fold angle is zero.

    The strip height is the mean of the two rest altitudes. The normal-direction
    rigidity is a geometric-mean closure for the unmeasured mixed term. This
    convention reproduces cylindrical bending on an aligned rectangular lattice.
    """
    n=len(f)
    z=np.vstack([np.roll(f,-i,axis=1)for i in range(3)])
    key=np.sort(z[:,:2],axis=1)
    order=np.lexsort(key.T[::-1])
    adjacent=(np.diff(key[order],axis=0)==0).all(1)
    if np.any(adjacent[:-1]&adjacent[1:]):raise ValueError('Non-manifold sheet edge')
    a=order[:-1][adjacent];b=order[1:][adjacent]
    if np.any(z[a,0]!=z[b,1]):raise ValueError('Inconsistent orientation on shared edges')
    ids=np.c_[z[a],z[b,2]]
    direction=np.concatenate([uv[:,(j+1)%3]-uv[:,j]for j in range(3)])
    length=np.linalg.norm(direction,axis=1)
    normal=direction[:,::-1]/length[:,None]
    B=(np.square(normal)*np.tile(np.sqrt(np.c_[warp_b,weft_b]),(3,1))).sum(1)**2
    edge=(length[a]+length[b])*.5
    # Rest width on either side is half its altitude. Compliances add in series.
    rigidity=edge/(area[a%n]/length[a]/B[a]+area[b%n]/length[b]/B[b])
    return ids,np.c_[rigidity,np.zeros(len(ids))],np.c_[a%n,b%n]


def curvature_tensor(hinges,sides,f,uv,area,warp_b,weft_b):
    """Integrate the three components of curvature instead of separate springs.

    A signed turn theta through an interior edge of material length l contributes
    l*theta/(2*A) * n (x) n to each incident triangle. n is the unit in-plane
    normal to the edge in the face's own warp/weft coordinates. A free boundary
    contributes no prescribed moment. No measured B12: use zero coupling and
    torsion coefficient sqrt(Bu*Bv) in the symmetric-tensor norm.
    """
    from scipy.sparse import coo_matrix,tril
    nh=len(hinges)
    h=np.repeat(np.arange(nh),2)
    tri=sides.ravel()
    def point(v):
        pos=np.argmax(f[tri]==hinges[h,v,None],axis=1)
        return uv[tri,pos]
    tangent=point(1)-point(0)
    length=np.linalg.norm(tangent,axis=1)
    n=tangent[:,::-1]/length[:,None]
    n[:,1]*=-1.
    scale=length/(2.*np.sqrt(area[tri]))
    components=(scale*n[:,0]**2*np.sqrt(warp_b[tri]),
                scale*n[:,1]**2*np.sqrt(weft_b[tri]),
                scale*n[:,0]*n[:,1]*np.sqrt(2*np.sqrt(weft_b[tri]*warp_b[tri])))
    W=coo_matrix((np.hstack(components),(np.hstack([tri+i*len(f) for i in range(3)]),np.tile(h,3))),
                 shape=(3*len(f),nh)).tocsr()
    gram=W.T@W
    diagonal=gram.diagonal()
    off=tril(gram,k=-1,format='coo')
    keep=abs(off.data)>1.e-14*np.sqrt(diagonal[off.row]*diagonal[off.col])
    return diagonal,np.c_[off.col[keep],off.row[keep]].astype(np.int32),off.data[keep]


class Sheet:
    """A connected collection of material charts, with optional cable links."""
    def __init__(self,n,faces,uv,fabrics,regions,*,links=(),axial=(),extra_mass=None,
                 edge_rule=None,bend_model="tensor",cycles=()):
        if not isinstance(n,(int,np.integer))or not 2<n<2000000:raise ValueError('Invalid number of vertices')
        self.n=n
        self.faces=f=_ids(faces,3,n,'faces')
        self.uv=np.asarray(uv,float)
        if len(f)!=len(self.uv) or not len(f):raise ValueError('Missing triangles or reference coordinates')
        self.area,coeff=coordinates(self.uv)
        self.fabrics=tuple(fabrics)
        ids=self.regions=np.asarray(regions)
        if ids.shape!=(len(f),)or ids.dtype.kind not in 'iu'or ids.min()<0 or ids.max()>=len(fabrics):
            raise ValueError('Each face needs a valid fabric')
        props=lambda name:np.array([getattr(m,name)for m in fabrics])[ids]
        m=self.area*props('density')
        self.mass=np.bincount(f.ravel(),np.repeat(m/3,3),minlength=n)
        if extra_mass is not None:
            extra_mass=np.asarray(extra_mass,float)
            if extra_mass.shape!=(n,)or np.any(extra_mass<0.):raise ValueError('Invalid added masses')
            self.mass+=extra_mass
        if not np.isfinite(self.mass).all()or np.any(self.mass<=0.):raise ValueError('Zero or invalid material mass')
        self.tri_data=np.c_[coeff.reshape(len(f),6),self.area,ids]
        self.hinges,self.bending,self.sides=hinge_table(f,self.uv,self.area,props('warp_bending'),props('weft_bending'))
        self.bend_model=bend_model
        if bend_model=="tensor":
            diagonal,self.mixed_hinges,self.mixed_stiffness=curvature_tensor(
                self.hinges,self.sides,f,self.uv,self.area,props('warp_bending'),props('weft_bending'))
            self.bending[:,0]=diagonal
        elif bend_model=="independent":
            self.mixed_hinges=np.empty((0,2),np.int32)
            self.mixed_stiffness=np.empty(0,float)
        else:raise ValueError('Unknown curvature discretization')
        before=self.bending[:,0].copy()
        if edge_rule is not None:edge_rule(self)
        if not np.array_equal(before,self.bending[:,0]) and len(self.mixed_hinges):
            # Scale a row and column together, preserving positive semi-definiteness.
            scale=np.sqrt(self.bending[:,0]/before)
            self.mixed_stiffness*=np.prod(scale[self.mixed_hinges],axis=1)
        if not np.isfinite(self.bending).all():raise ValueError('Invalid rest curvatures')
        self.links=_ids(links,2,n,'links')
        self.axial=np.asarray(axial,float).reshape(-1,3)
        if len(self.links)!=len(self.axial)or not np.isfinite(self.axial).all():raise ValueError('Missing link parameters')
        self._native=library().Model(n,f,self.tri_data,self.hinges,self.bending,self.links,self.axial,
            [curve(getattr(m,axis)) for m in fabrics for axis in ['warp','weft','shear']],
            np.array([m.coupled if len(m.coupled) else (0.,)*15 for m in fabrics],float),self.mixed_hinges,self.mixed_stiffness)
        self.cycles={}
        if cycles:
            from shell_cycle import Loop
            p=np.zeros((2*len(fabrics),7),float)
            for item in cycles:
                if set(item)!={'material','axis','model'}:raise ValueError('Each cyclic direction needs material, axis and model')
                region=item['material']
                if type(region) is not int or not 0<=region<len(fabrics):raise ValueError('Unknown cyclic material')
                if len(fabrics[region].coupled):raise ValueError('Cannot superpose a strip fit on a coupled law')
                if item['axis'] not in ('warp','weft'):raise ValueError('Cyclic fit requires a measured warp or weft, not shear')
                axis=int(item['axis']=='weft')
                if (region,axis) in self.cycles:raise ValueError('Repeated cyclic direction')
                law=Loop(**item['model'])
                p[2*region+axis]=[law.end,law.p,law.tau,law.linear,law.quadratic,law.quartic,law.friction]
                self.cycles[region,axis]=law
            self._native.enable_cycles(p)

    def eval(self,x,mode=1,visc=0.,bend_visc=0.,fields=False):
        return self._native.evaluate(x,mode,visc,bend_visc,fields)

    def virgin_memory(self,x):
        """Assume one monotone ramp from zero to this placement, only if specified."""
        if not self.cycles:return None
        self.eval(x,3)
        self._native.start_cycles(np.empty((0,2)))
        return self._native.trial_cycles()

    def trial_memory(self):
        return self._native.trial_cycles() if self.cycles else None

    def prepare(self,x,memory=None):
        self.eval(x,3)
        if self.cycles:
            previous=np.asarray(memory,float)
            if (previous.shape!=(len(self.faces),2)or not np.isfinite(previous).all()
                or np.max(np.abs(previous))>1.+1.e-12):
                raise ValueError('Provide accepted memory or initialize explicitly with virgin_memory(x)')
            self._native.start_cycles(previous)
            if not np.array_equal(self.trial_memory(),previous):raise ValueError('Unused memory components must be zero')
        elif memory is not None:raise ValueError('History data supplied to a memoryless sheet')

    def direction(self,rhs,diag,H=None,fixed=None):
        arrays=(np.empty(0,np.int32),np.empty(0,np.int32),np.empty(0,float)) if H is None else (H.indptr,H.indices,H.data)
        if H is not None and H.format!='csc':raise ValueError('Expected a compressed-column tangent')
        return self._native.solve(rhs,diag,*arrays,np.zeros(self.n,np.int32)if fixed is None else fixed)

