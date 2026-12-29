# /// script
# requires-python = ">=3.11,<3.15"
# dependencies = ["numpy>=2", "scipy>=1.14", "pybind11>=3", "cmeel-eigen==3.4.1", "ipctk==1.6.2"]
# ///
"""Small mechanics regressions, in SI. Run outside the generation process."""
import json,argparse
from pathlib import Path
import numpy as np
from shell_fem import Fabric,Sheet
from shell_step import Settings,advance
from shell_contact import Interface

TRIAL=Fabric('coupon',.1787,2001.,1662.,24.,5.7e-6,5.3e-6,.000539)

def strip(n,axis,mat=TRIAL,width=.012,length=.05,bend_model="tensor"):
    w=max(2,round(width/length*n))
    # The effective clamp is the midline between the two clamped rows.
    h=length/(n+.5)
    i,j=np.indices((n+2,w+1))
    x=np.c_[(i.ravel()-.5)*h,j.ravel()*width/w,np.zeros(i.size)]
    ids=np.arange(len(x)).reshape(i.shape)
    cells=np.stack([ids[:-1,:-1],ids[1:,:-1],ids[1:,1:],ids[:-1,1:]],-1).reshape(-1,4)
    # Alternating diagonals, as in the actual stock charts.
    flip=((i[:-1,:-1]+j[:-1,:-1])%2).ravel()==1
    cells[flip]=np.roll(cells[flip],-1,axis=1)
    f=cells[:,[[0,1,2],[2,3,0]]].reshape(-1,3)
    uv=x[f,:2]
    if axis=='weft':uv=uv[:,:,::-1]
    return Sheet(len(x),f,uv,[mat],np.zeros(len(f),np.int32),bend_model=bend_model),x,i.ravel()<2,ids[-1]


def cantilever(n,axis,mat=TRIAL,g=.01,L=.05,bend_model='tensor'):
    shell,x,pin,tip=strip(n,axis,mat,length=L,bend_model=bend_model)
    B=mat.warp_bending if axis=='warp' else mat.weft_bending
    exact=mat.density*g*L**4/(8.*B)
    setting=Settings(gravity=(0.,0.,-g),drag=0.,strain_time=0.,bending_time=0.,
                     max_iter=125,tolerance=1.e-10,force_tolerance=1.e-9)
    # Use a very large step for a quasi-static solve. The residual inertial
    # term is retained and reported via the reaction check.
    r=advance(shell,x,x*0.,100.,setting,fixed=pin)
    sag=float(-r.x[tip,2].mean())
    ratio=float(r.gradient[pin,2].sum()/(shell.mass.sum()*g))
    return dict(method=bend_model,segments=n,axis=axis,linear_limit_m=exact,computed_m=sag,
                signed_error_fraction=sag/exact-1.,reaction_over_weight=ratio,
                converged=r.record['converged'],residual_N=r.record['residual_max_N'])


def free_fall():
    shell,x,_,_=strip(6,'warp')
    initial=x.copy()
    h=.01;v=x*0.;z=[]
    for step in range(1,11):
        r=advance(shell,x,v,h,Settings(drag=0.,tolerance=1e-10,force_tolerance=1e-8))
        x,v=r.x,r.v
        exact=-9.80665*h*h*step*(step+1)/2.
        z.append(float(np.max(abs(x-initial-[0.,0.,exact]))))
    return dict(time_s=h*step,reference_backward_euler_m=exact,reference_continuous_m=-.5*9.80665*(h*step)**2,
        observed_m=float(x[:,2].mean()),max_error_vs_integrator_m=max(z),
        velocity_error_m_s=float(np.max(abs(v-[0.,0.,-9.80665*h*step]))))


def push():
    # Horizontal triangle on a level static surface, then disengage.
    x=np.array([[-.009,-.008,.002],[.012,-.009,.002],[.001,.012,.002]])
    f=np.array([[0,1,2]])
    ground=np.array([[-.4,-.4,0.],[.4,-.4,0.],[0.,.4,0.]])
    m=Sheet(3,f,x[f,:2],[TRIAL],[0])
    c=Interface(m,x,ground,f,mu=.3,workers=1)
    st=Settings(drag=3.,tolerance=1.e-9,force_tolerance=1.e-8)
    w=m.mass.sum()*9.80665
    v=x*0
    for _ in range(28):
        state=advance(m,x,v,.005,st,contact=c,body0=ground)
        x,v=state.x,state.v
        if not state.record['converged']:raise RuntimeError('Unresolved resting contact')
    slide=advance(m,x,v+[.25,0.,0.],.005,st,contact=c,body0=ground)
    lifted=advance(m,x,v+[.25,0.,.5],.005,st,contact=c,body0=ground)
    return dict(weight_N=w,normal_over_weight=state.record['normal_N'][2]/w,
       slide_fx_over_normal=slide.record['friction_N'][0]/slide.record['normal_N'][2],
       core_m=c.dmin,gap_m=float(x[:,2].min()),lift_normal_N=lifted.record['normal_N'][2],
       lift_friction_N=float(np.linalg.norm(lifted.record['friction_N'])),
       lift_updates=lifted.record['friction_refreshes'],converged=all(y.record['converged']for y in [state,slide,lifted]))


def suite():
    f=free_fall();p=push()
    cases=[cantilever(n,axis) for axis in ['warp','weft'] for n in [4,8,16,32]]
    ok=(f['max_error_vs_integrator_m']<1.e-8 and f['velocity_error_m_s']<1.e-7
        and p['converged'] and abs(p['normal_over_weight']-1.)<1.e-3 and abs(p['slide_fx_over_normal']+.3)<1.e-3
        and p['gap_m']>p['core_m'] and p['lift_normal_N']==0 and p['lift_friction_N']==0
        and all(s['converged'] and abs(s['reaction_over_weight']-1.)<1.e-4 for s in cases)
        and all(abs(s['signed_error_fraction'])<.02 for s in cases if s['segments']==32))
    return dict(free_fall=f,contact=p,cantilevers=cases,passed=bool(ok))


if __name__=='__main__':
    ap=argparse.ArgumentParser()
    ap.add_argument('--out',type=Path)
    d=ap.parse_args()
    s=suite()
    data=json.dumps(s,indent=2,allow_nan=False)+'\n'
    if d.out:d.out.write_text(data)
    else:print(data)
    if not s['passed']:raise SystemExit(1)

