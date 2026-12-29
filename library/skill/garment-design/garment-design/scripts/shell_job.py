# /// script
# requires-python = ">=3.11,<3.15"
# dependencies = ["numpy>=2", "scipy>=1.14", "pybind11>=3", "cmeel-eigen==3.4.1", "ipctk==1.6.2"]
# ///
"""Portable free-garment driver. All simulation vertices are mobile.

Supply sewn triangles, *separate* 2-D reference coordinates per triangle,
a collision-free initial assembly, and prescribed collision surface samples.
Does not read any product, commercial sizing chart, or particular skeleton.
"""
from pathlib import Path
import argparse,inspect,json
import numpy as np
from shell_fem import Sheet,Fabric
from shell_contact import Interface
from shell_step import Settings,advance
from shell_sections import sections,seam_clearance,seam_proximity
from shell_loads import resolve
from shell_verify import audit
from stock_fit import digest

FIELDS={'x','faces','uv','regions','body','bf','time_s','velocity','seam','rest_angles','extra_mass','links','axial','memory'}
REQUIRED={'x','faces','uv','regions','body','bf','time_s'}


def check_data(a,conf):
    if REQUIRED-set(a):raise ValueError('Missing required mesh arrays: '+str(sorted(REQUIRED-set(a))))
    if set(a)-FIELDS:raise ValueError('Unsupported input or external pin fields: '+str(sorted(set(a)-FIELDS)))
    allowed={'materials','provenance','contact','settings','max_step_s','section_z_m','max_splits','cycles','initial_history'}
    if set(conf)-allowed:raise ValueError('Unknown settings: '+str(sorted(set(conf)-allowed)))
    if not conf.get('provenance'):raise ValueError('Identify experimental and assumed properties')
    if conf.get('cycles'):
        if conf.get('initial_history')!=('supplied' if 'memory'in a else 'virgin_ramp'):
            raise ValueError('Declare initial_history as supplied or virgin_ramp')
    elif 'memory'in a or 'initial_history'in conf:raise ValueError('No matching history law')
    time=np.asarray(a['time_s'])
    if time.ndim!=1 or len(time)<2 or time[0]!=0 or np.any(np.diff(time)<=0) or not np.isfinite(time).all():
        raise ValueError('Provide increasing sample times in seconds, starting at zero')
    body=np.asarray(a['body'])
    if body.ndim==2:body=body[None]
    if body.ndim!=3 or len(body)not in (1,len(time)) or body.shape[2]!=3 or not np.isfinite(body).all():
        raise ValueError('Expected a fixed or sampled prescribed triangle surface')
    x=np.asarray(a['x'],float)
    if x.ndim!=2 or x.shape[1]!=3 or not np.isfinite(x).all():raise ValueError('Invalid free material vertices')
    h=conf.get('max_step_s',1./120.)
    if not np.isfinite(h) or h<=0:raise ValueError('Expected a positive max_step_s')
    depth=conf.get('max_splits',7)
    if type(depth) is not int or depth<0:raise ValueError('max_splits must be a nonnegative integer')
    if 'section_z_m' in conf and not np.isfinite(conf['section_z_m']):raise ValueError('Invalid inspection height')
    if 'velocity' in a:
        if a['velocity'].shape!=x.shape or not np.isfinite(a['velocity']).all():raise ValueError('Invalid initial velocity')
    if 'seam'in a:
        ids=a['seam']
        if (ids.ndim!=1 or len(ids)<3 or ids.dtype.kind not in 'iu' or min(ids)<0 or max(ids)>=len(x)
            or len(np.unique(ids))!=len(ids)):raise ValueError('Expected an ordered non-repeating ring of sewn material IDs')
    return time,body,x,h


def simulate(a,conf,*,on_accept=None):
    time,body,x,hmax=check_data(a,conf)
    v=np.array(a.get('velocity',np.zeros_like(x)),float)
    mats=[Fabric(**item)for item in conf['materials']]
    def curvature(m):
        if 'rest_angles'in a:
            angles=a['rest_angles']
            if angles.shape!=(len(m.hinges),) or not np.isfinite(angles).all() or np.max(np.abs(angles),initial=0)>np.pi:
                raise ValueError('Provide one signed rest angle per oriented interior hinge')
            m.bending[:,1]=angles
    sheet=Sheet(len(x),a['faces'],a['uv'],mats,a['regions'],cycles=conf.get('cycles',()),
                links=a.get('links',()),axial=a.get('axial',()),
                extra_mass=a.get('extra_mass'),edge_rule=curvature)
    memory=a['memory'] if 'memory' in a else sheet.virgin_memory(x)
    traces=[memory] if sheet.cycles else []
    C=Interface(sheet,x,body[0],a['bf'],wire_edges=sheet.links,**conf.get('contact',{}))
    st=Settings(**conf.get('settings',{}))
    last=None
    retries=[];log=[];frames=[x];clock=[0.];surface=[body[0]];out_ids=[0]
    def step(dt,b1,depth):
        nonlocal x,v,last,memory
        try:
            r=advance(sheet,x,v,dt,st,contact=C,body0=surface[-1],body1=b1,memory=memory)
            trial=r.record
        except (C.invalid_trial,RuntimeError) as exc:
            # A proposed prescribed motion can touch the barrier before the
            # requested pose is reached. Restart at the last accepted state.
            trial=dict(converged=False,dt_s=dt,error=str(exc))
        if not trial['converged']:
            retries.append(dict(after_step=len(log),depth=depth,trial=trial))
            if depth>=conf.get('max_splits',7):
                cause=trial.get('error', f"residual={trial.get('residual_max_N')}, trajectory={trial.get('trajectory_fraction')}")
                raise RuntimeError(f'Unresolved contact or Newton step after {len(log)} accepted steps, no fit conclusion. {cause}')
            step(dt/2,(surface[-1]+b1)/2,depth+1)
            step(dt/2,b1,depth+1)
            return
        # Verify force and moment on the raw, prescribed side of contact.
        # Cloth-side gradients alone also contain internal self-contact.
        last=r
        body_load=(r.normal[sheet.n:]+r.friction[sheet.n:])
        com=sheet.mass@r.x/sheet.mass.sum()
        inertia=sheet.mass[:,None]*((r.v-v)/dt+st.drag*r.v-np.asarray(st.gravity))
        x,v=r.x,r.v;frames.append(x);clock.append(clock[-1]+dt);surface.append(b1)
        q=r.record
        q['time_s']=clock[-1]
        q['reaction_N']=body_load.sum(0).tolist()
        q['support_moment_about_com_Nm']=np.cross(b1-com,body_load).sum(0).tolist()
        q['linear_defect_N']=(inertia.sum(0)-body_load.sum(0)).tolist()
        q['angular_defect_Nm']=(np.cross(x-com,inertia).sum(0)-np.cross(b1-com,body_load).sum(0)).tolist()
        both=np.vstack((x,b1))-com
        # The raw physical balance includes artificial moments of tangential
        # forces applied to two offset collision surfaces. Report, never hide,
        # this term even when the nonlinear equations themselves have converged.
        q['friction_pair_couple_Nm']=np.cross(both,r.friction).sum(0).tolist()
        q['normal_pair_couple_Nm']=np.cross(both,r.normal).sum(0).tolist()
        q['numerical_angular_residual_Nm']=np.sum([q['angular_defect_Nm'],q['normal_pair_couple_Nm'],
                                                 q['friction_pair_couple_Nm']],axis=0).tolist()
        q['com_m']=com.tolist()
        if 'seam' in a:q['seam_mean_m']=x[a['seam']].mean(0).tolist()
        q['rms_speed_m_s']=float(np.sqrt(2*q['kinetic_J']/sheet.mass.sum()))
        if sheet.cycles:
            memory=r.memory
            traces.append(memory)
            strains=sheet.eval(x,0,fields=True)[2]
            q['cyclic_test_exceeded']=any(bool(np.any(strains[sheet.regions==mid,axis]>law.end+1.e-10))
                                        for (mid,axis),law in sheet.cycles.items())
        log.append(q)
        if on_accept is not None:on_accept(len(log),clock[-1],x,v,b1,q)
    for i,t in enumerate(time[1:],start=1):
        dt=t-time[i-1]
        count=max(1,int(np.ceil(dt/hmax-1.e-10)))
        b0=surface[-1]
        for j in range(1,count+1):
            b1=b0 if len(body)==1 else (body[i] if j==count else b0+(body[i]-b0)*(j/count))
            step(dt/count,b1,0)
        out_ids.append(len(frames)-1)
    frames=np.asarray(frames)
    body_out=np.asarray(surface) if len(body)>1 else body
    proof=audit(frames,sheet.faces,body_out,a['bf'],links=sheet.links,ccd=True)
    # No colour, texture coordinates, frame coordinates, or placement in this ID.
    cold={key:a[key] for key in ['faces','uv','regions','rest_angles','links','axial','extra_mass']
          if key in a and a[key].size}
    cold['materials']=conf['materials']
    if sheet.cycles:cold['cycles']=conf['cycles']
    pose_id=(digest(body=body,bf=a['bf'],time=time) if body.size
             else digest(prescribed_surface='none',time=time))
    r=dict(status='computed' if proof['passed'] else 'geometry_review_required',
        mass_kg=float(sheet.mass.sum()),area_m2=float(sheet.area.sum()),pin_count=0,
        stock_sha256=digest(**cold),pose_sha256=pose_id,
        placement_sha256=digest(initial=a['x']),output_sha256=digest(frames=frames),
        parameters=conf,history=log,rejected_trials=retries,external_audit=proof,
        all_contact_updates_consistent=all(v['friction_consistent']for v in log),
        note='Surface and link CCD checks every accepted interval including splits. No containment, physical calibration or fit certification implied.')
    r['settings_used']={k:getattr(st,k)for k in st.__dataclass_fields__}
    r['contact_used']={k:p.default for k,p in inspect.signature(Interface).parameters.items()
                       if p.kind==inspect.Parameter.KEYWORD_ONLY and k!='wire_edges'}
    r['contact_used'].update(conf.get('contact',{}),stiffness=C.stiffness)
    r['max_step_s']=hmax
    if sheet.cycles:
        r['memory_sha256']=digest(memory=np.asarray(traces))
        r['cyclic_steps_above_measured_range']=sum(x['cyclic_test_exceeded'] for x in log)
        r['history_scope']='Uncoupled axial trial, loading and release. No measured biaxial or minor-loop validation.'
    strain,angles,lengths=sheet.eval(x,1,fields=True)[2:]
    r['terminal_by_material']=[]
    for mid,mat in enumerate(mats):
        keep=sheet.regions==mid
        if not keep.any():continue
        z=strain[keep]
        properties={'name':mat.name,'reference_area_m2':float(sheet.area[keep].sum())}
        for j,key in enumerate(['warp','weft','shear']):
            low,high=float(z[:,j].min()),float(z[:,j].max())
            observed=(abs(z[:,j])if j==2 else z[:,j])
            curve=np.asarray(getattr(mat,key))
            measured_limit=None if len(mat.coupled) or curve.ndim==0 else float(curve[-1,0])
            if (mid,j) in sheet.cycles:measured_limit=sheet.cycles[mid,j].end
            props=dict(minimum=low,maximum=high,unit='rad' if j==2 else '1',
                       last_curve_abscissa=measured_limit)
            if measured_limit is not None:
                w=sheet.area[keep]
                props['area_fraction_above_table']=float(w[observed>measured_limit].sum()/w.sum())
            properties[key]=props
        r['terminal_by_material'].append(properties)
    # Reconstruct the actual contact basis at the accepted endpoint. A
    # one-lag solve and a refreshed solve do not share the same friction law.
    C.start(frames[-2],surface[-2],log[-1]['dt_s'])
    env=C.join(x,surface[-1]);active=C.active(env)
    if log[-1]['friction_mode']=='updated':C.refresh(env,active)
    ledger=resolve(C,env,active,normal=last.normal,friction=last.friction)
    direct=ledger['normal']+ledger['friction']
    r['external_contact']=dict(stencils=ledger['counts'],direct_on_cloth_N=direct.sum(0).tolist(),
        self_net_N=(ledger['normal_self']+ledger['friction_self']).sum(0).tolist(),
        action_reaction_error_N=float(np.linalg.norm(direct.sum(0)-log[-1]['reaction_N'])))
    if 'seam'in a:
        p=x[a['seam']]
        gap=seam_clearance(p,surface[-1],a['bf'])['distance_m'].tolist() if len(a['bf']) else []
        r['seam']=dict(shift_m=(p-frames[0,a['seam']]).mean(0).tolist(),span_z_m=float(np.ptp(p[:,2])),
               distance_samples_m=gap,external_on_nodes_N=direct[a['seam']].sum(0).tolist())
        if len(a['bf']):r['seam']['proximity']=seam_proximity(p,surface[-1],a['bf'])
    if 'section_z_m'in conf:
        z=float(conf['section_z_m'])
        r['section']=dict(plane_z_m=z,body=[w.tolist()for w in sections(surface[-1],a['bf'],z)],
                          cloth=[w.tolist()for w in sections(x,sheet.faces,z)])
    state=dict(frames=frames,time_s=clock,requested_indices=out_ids,body=body_out,
                faces=sheet.faces,bf=a['bf'],links=sheet.links,terminal_velocity=v,mass=sheet.mass,regions=sheet.regions,
                terminal_external_normal_N=ledger['normal'],terminal_external_friction_N=ledger['friction'],
                terminal_normal_on_prescribed_N=-last.normal[sheet.n:],terminal_friction_on_prescribed_N=-last.friction[sheet.n:],
                terminal_strain=strain,terminal_hinge_angles_rad=angles,terminal_link_lengths_m=lengths)
    if sheet.cycles:state['memory']=np.asarray(traces)
    return state,r


def main():
    p=argparse.ArgumentParser()
    p.add_argument('input',type=Path)
    p.add_argument('settings',type=Path)
    p.add_argument('--out',type=Path,required=True)
    args=p.parse_args()
    with np.load(args.input,allow_pickle=False)as source:arrays=dict(source)
    settings=json.loads(args.settings.read_text())
    check_data(arrays,settings)
    args.out.mkdir(parents=True,exist_ok=False)
    latest={}
    def record(i,t,x,v,b,q):
        latest.update(accepted=i,time_s=t,x=x,v=v,body=b,last=q)
        if i==1 or i%25==0:print(f'{i} steps, t={t:.5f} s, residual max {q["residual_max_N"]:.3g} N',flush=True)
    try:
        state,report=simulate(arrays,settings,on_accept=record)
    except (KeyboardInterrupt,Exception) as exc:
        if latest:
            np.savez_compressed(args.out/'last-accepted.npz',**{k:v for k,v in latest.items()if k!='last'})
        (args.out/'failure.json').write_text(json.dumps(dict(status='incomplete',error=str(exc),
            last=latest.get('last')),ensure_ascii=False,allow_nan=False))
        raise
    np.savez_compressed(args.out/'trajectory.npz',**state)
    (args.out/'mechanics.json').write_text(json.dumps(report,indent=2,allow_nan=False,ensure_ascii=False)+'\n')
    from shell_report import write
    write(args.out/'inspection.html',report)
    print(report['status'],report['stock_sha256'])
    if not report['external_audit']['passed']:raise SystemExit(2)

if __name__=='__main__':main()

