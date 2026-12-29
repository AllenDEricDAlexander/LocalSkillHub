# /// script
# requires-python = ">=3.11,<3.15"
# dependencies = ["numpy>=2", "scipy>=1.14"]
# ///
"""Assess one measured tensile loading/release loop in SI units.

The diagnostic compares the best memoryless curve to a passive internal-variable
fit. It is not a 3-D constitutive law. Do not superpose it on a loading-only fit.
Use one monotone outward leg and one monotone return leg, tagged in time order.
"""
from dataclasses import dataclass,asdict
from pathlib import Path
import csv,json,hashlib,argparse
import numpy as np
from scipy.optimize import nnls,least_squares


@dataclass(frozen=True)
class Loop:
    """Nonlinear strain coordinate with a dimensionless Dahl state w in [-1,1].

    All membrane forces are N/m of original strip width. Energy and work below
    are per undeformed area in J/m². The input is nonnegative axial extension.
    """
    end:float
    p:float
    tau:float
    linear:float
    quadratic:float
    quartic:float
    friction:float

    def __post_init__(self):
        if (not np.isfinite(list(asdict(self).values())).all() or self.end<=0. or self.tau<=0. or self.p<2.
            or min(self.linear,self.quadratic,self.quartic,self.friction)<0.):
            raise ValueError('Invalid passive strip parameters')

    def traction(self,e,w):
        u=np.asarray(e)/self.end
        return (self.linear*u+self.quadratic*u**2+self.quartic*u**4+
                self.friction*self.p*u**(self.p-1)*(1.+w))

    def energy(self,e,w):
        u=np.asarray(e)/self.end
        return self.end*(.5*self.linear*u*u+self.quadratic*u**3/3.+self.quartic*u**5/5.+
                         self.friction*(u**self.p+.5*self.tau*w*w))

    def advance(self,e0,w0,e1):
        if (not np.isfinite([e0,w0,e1]).all() or abs(w0)>1.+1.e-12 or min(e0,e1)<0.
             or max(e0,e1)>self.end+1.e-12):
            raise ValueError('Outside the fitted tensile cycle')
        q0=(e0/self.end)**self.p;q1=(e1/self.end)**self.p
        d=abs(q1-q0);s=np.sign(q1-q0)
        a=-np.expm1(-d/self.tau)
        w=w0+(s-w0)*a
        # Exact integral of w² d|q| for a monotonic step, including reversals
        # at either end. Release may leave stored energy in the memory variable.
        b=w0-s
        loss=d+self.tau*(2*s*b*a+.5*b*b*(-np.expm1(-2*d/self.tau)))
        if loss < -1.e-11:raise ArithmeticError('Negative internal friction dissipation')
        return w,float(self.traction(e1,w)),self.end*self.friction*max(0.,loss)

    def pair(self,grid):
        u=np.asarray(grid)/self.end
        if u.min()<0 or u.max()>1.+1.e-12:raise ValueError('Outside measured interval')
        z=u**self.p
        plus=-np.expm1(-z/self.tau)
        tip=-np.expm1(-1./self.tau)
        minus=-1.+(tip+1.)*np.exp((z-1.)/self.tau)
        return np.stack((self.traction(grid,plus),self.traction(grid,minus)))


def cycle(path):
    with Path(path).open('r',newline='',encoding='utf-8-sig')as f:
        items=list(csv.DictReader(f))
    kinds=[r['tag'] for r in items]
    if kinds!=sorted(kinds) or set(kinds)!={'loading','unloading'}:
        raise ValueError('Expected exactly one ordered loading/unloading cycle')
    branches=[]
    for key in ['loading','unloading']:
        v=np.array([[float(q['elongation']),float(q['force'])]for q in items if q['tag']==key])
        if key=='unloading':v=v[::-1]
        if (len(v)<4 or not np.isfinite(v).all() or np.any(np.diff(v[:,0])<=0) or
            v[0,0]!=0. or np.max(v[:,1])<=0.):raise ValueError('Expected a monotone leg and a zero start/end extension')
        branches.append(v)
    if not np.isclose(branches[0][-1,0],branches[1][-1,0],rtol=0.,atol=1.e-10):
        raise ValueError('Measured legs must share the reversal point')
    return tuple(branches)


def fit(e,stress):
    # At a fixed p and tau, all four nonnegative amplitudes enter linearly.
    # Use the same weights on the two legs and equal spacing in elongation.
    x=e/e[-1]
    def estimate(z):
        p,t=z[0],np.exp(z[1])
        model=Loop(float(e[-1]),float(p),float(t),0.,0.,0.,1.)
        B=np.column_stack([np.tile(x**j,2)for j in (1,2,4)]+[model.pair(e).ravel()])
        coeff,_=nnls(B,stress.ravel())
        return Loop(model.end,model.p,model.tau,*map(float,coeff)),B@coeff-stress.ravel()
    opts=[]
    for z in [[2.3,-3.],[3.5,-1.],[5.,.2]]:
        ans=least_squares(lambda k:estimate(k)[1],z,bounds=([2.,-7.],[8.,1.61]),
                          gtol=1.e-9,ftol=1.e-12,xtol=1.e-11,max_nfev=150)
        if ans.success:opts.append(ans)
    if not opts:raise RuntimeError('The cyclic fit was not stationary')
    best=min(opts,key=lambda r:r.cost)
    return estimate(best.x)[0]


def assess(path,width_m,gauge_m):
    if min(width_m,gauge_m)<=0 or not np.isfinite([width_m,gauge_m]).all():
        raise ValueError('Both width and gauge length must be positive, in metres')
    up,down=cycle(path)
    grid=np.linspace(0.,up[-1,0],401)
    F=np.stack([np.interp(grid,*a.T) for a in [up,down]])
    work=np.array([gauge_m*np.trapezoid(a[:,1],a[:,0])for a in [up,down]])
    model=fit(grid,F/width_m)
    fitted=model.pair(grid)*width_m
    rmse=lambda z:float(np.sqrt(np.mean(z*z)))
    w=prev=loss=0.
    for e in np.r_[grid,grid[::-1]]:
        w,_,D=model.advance(prev,w,e)
        loss+=D;prev=e
    held=float(model.energy(0.,w)*width_m*gauge_m)
    dissipated=float(loss*width_m*gauge_m)
    close=gauge_m*np.trapezoid(fitted[0]-fitted[1],grid)-dissipated-held
    return dict(digest=hashlib.sha256(Path(path).read_bytes()).hexdigest(),width_m=width_m,gauge_m=gauge_m,
        raw_pairs_per_branch=[len(up),len(down)],peak_elongation=float(grid[-1]),
        loading_work_J=float(work[0]),recovered_work_J=float(work[1]),loop_work_J=float(work[0]-work[1]),
        unrecovered_fraction=float(1.-work[1]/work[0]) if work[0]>0 else None,
        memoryless_rmse_lower_bound_N=rmse(F-F.mean(axis=0)),
        cyclic_calibration_rmse_N=rmse(F-fitted),model=asdict(model),
        estimated_cycle=dict(dissipated_J=dissipated,remaining_internal_energy_J=held,
            net_work_J=dissipated+held,quadrature_defect_J=close,terminal_memory=w),
        sampling='401 equally spaced strain pairs, both legs interpolated. Bound is for scalar single-valued force curves on these pairs.',
        interpretation='One strip per file, not independent validation. No measurement of relaxation times, minor loops, multiaxial coupling or skin pressure.')


if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('csv',type=Path)
    p.add_argument('--width-m',type=float,required=True)
    p.add_argument('--gauge-m',type=float,required=True)
    p.add_argument('--out',type=Path,required=True)
    a=p.parse_args()
    result=assess(a.csv,a.width_m,a.gauge_m)
    a.out.parent.mkdir(parents=True,exist_ok=True)
    a.out.write_text(json.dumps(result,indent=2,allow_nan=False)+'\n')
    print(a.out)

