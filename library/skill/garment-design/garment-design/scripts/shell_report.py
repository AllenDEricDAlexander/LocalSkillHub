"""Small, self-contained SVG inspection page for a shell_job result."""
from html import escape
from pathlib import Path
import numpy as np


def plot(t,y,title,color):
    l,r=float(np.min(y)),float(np.max(y))
    if r-l<1e-9:l-=.001;r+=.001
    a,b=float(t[0]),float(t[-1])
    if a==b:a=0.
    u=73+468*(np.asarray(t)-a)/(b-a)
    v=224-172*(np.asarray(y)-l)/(r-l)
    ticks=''.join(f'<path d="M73 {i}h468"/><text x="67" y="{i+4}" text-anchor="end">{q:.4g}</text>'
        for i,q in zip([52,138,224],[r,(l+r)/2,l]))
    coords=' '.join(f'{x:.2f},{w:.2f}'for x,w in zip(u,v))
    return f"""<figure><figcaption>{escape(title)}</figcaption><svg viewBox="0 0 568 274" role="img">
    {ticks}<text x="73" y="250">{a:.4g} s</text><text x="541" text-anchor="end" y="250">{b:.4g} s</text>
    <polyline points="{coords}" fill="none" stroke="{color}" stroke-width="2"/></svg></figure>"""


def section_svg(s):
    paths=s['body']+s['cloth']
    if not paths:return '<p>设定的剖面没有切到任何三角形。</p>'
    q=np.vstack(paths)
    center=q.max(0)*.5+q.min(0)*.5
    span=max(np.ptp(q,axis=0))
    if span<1e-12:return '<p>剖面退化。</p>'
    k=390./span
    out=[]
    for name,color in [('body','#677f91'),('cloth','#b56220')]:
        for p in s[name]:
            coord=' '.join(f'{x:.3f},{y:.3f}'for x,y in (np.asarray(p)-center)*[k,-k]+[280,220])
            out.append(f'<polyline points="{coord}" fill="none" stroke="{color}" stroke-width="2.1"/>')
    return f"""<figure><figcaption>末帧同高切片 · Z = {s['plane_z_m']:.5g} m</figcaption>
    <svg viewBox="0 0 560 460"><text x="12" y="447">蓝灰为支撑面，橙色为衣料。实际最大跨度 {span*1000:.3g} mm</text>
    {''.join(out)}</svg></figure>"""


def write(target,report):
    log=report['history']
    t=[q['time_s']for q in log]
    last=log[-1]
    tests=report['external_audit']
    verdict='所采区间未检出表面交叉' if tests['passed'] else '请复核几何，部分区间未通过'
    mode='摩擦复核通过'if report['all_contact_updates_consistent']else'部分时间步未通过摩擦一致性复核'
    labels=[('总质量',f'{report["mass_kg"]*1000:.3f} g'),('固定点',str(report['pin_count'])),
            ('末帧质量加权速度',f'{last["rms_speed_m_s"]*1000:.3g} mm/s'),
            ('末帧最大点力残差',f'{last["residual_max_N"]:.3g} N')]
    labels.extend([('重量竖直分量',f'{report["mass_kg"]*report["settings_used"]["gravity"][2]:+.4g} N'),
                   ('末帧接触竖直力',f'{last["reaction_N"][2]:+.4g} N'),
                   ('含惯性的合力残差',f'{np.linalg.norm(last["linear_defect_N"]):.3g} N'),
                   ('含惯性的矩残差',f'{np.linalg.norm(last["angular_defect_Nm"]):.3g} N·m')])
    panels=[plot(t,[q['reaction_N'][2]for q in log],'作用于衣料的外部接触竖向力 · N','#19847d'),
            plot(t,[q['rms_speed_m_s']*1000 for q in log],'质量加权速度 · mm/s','#356799')]
    if 'seam'in report:
        s=report['seam'];gap=np.asarray(s['distance_samples_m'])*1000
        change=1000*s['shift_m'][2]
        panels.append(plot([0.]+t,[0.]+[1000*(q['seam_mean_m'][2]-last['seam_mean_m'][2])+change for q in log],
            '所选缝线相对初始平均高度 · mm','#b56220'))
        labels.extend([('缝线平均升降',f'{change:+.2f} mm'),('末帧缝线高低差',f'{1000*s["span_z_m"]:.2f} mm')])
        if gap.size:
            labels.extend([('最小采样距离',f'{gap.min():.3g} mm'),('最大采样距离',f'{gap.max():.3g} mm')])
        if 'proximity'in s:
            near=s['proximity']
            labels.extend([('距碰撞面 2 mm 内的缝长',f'{near["near_m"]*1000.:.1f} mm'),
                 ('占受力后缝长',f'{near["fraction"]*100.:.1f}%'),
                 ('连续离面最长段',f'{near["longest_far_m"]*1000.:.1f} mm'),
                 ('分配给缝线节点的竖直接触力',f'{s["external_on_nodes_N"][2]:+.4g} N')])
    if 'section'in report:panels.append(section_svg(report['section']))
    cards=''.join(f'<div>{escape(k)}<b>{escape(v)}</b></div>'for k,v in labels)
    cells=[]
    for mat in report['terminal_by_material']:
        body='<td>'+escape(mat['name'])+'</td>'
        for key in ['warp','weft','shear']:
            k=mat[key]
            scale=100 if key!='shear'else 180./np.pi
            body+=f'<td>{scale*k["minimum"]:.2f} ～ {scale*k["maximum"]:.2f}</td>'
        cells.append('<tr>'+body+'</tr>')
    note=escape(str(report['parameters']['provenance']))
    page=f"""<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
    <title>自由穿着试验</title><style>
    body{{background:#f1f5f7;color:#1e374a;font:15px/1.7 system-ui,sans-serif;margin:0 auto;max-width:1080px;padding:3%}}
    h1{{margin:0}} h2{{font-size:20px}} main,section{{display:grid;grid-template-columns:repeat(2,1fr);gap:14px;margin:22px 0}}
    section{{grid-template-columns:repeat(4,1fr)}}div,figure,article{{background:white;border-radius:11px;margin:0;padding:16px;min-width:0}}
    b{{font-size:1.25em;display:block}}svg{{width:100%}}path{{stroke:#dce4eb}}svg text{{font:13px system-ui;fill:#537184}}
    table{{width:100%;border-collapse:collapse}}td,th{{text-align:left;padding:7px;border-bottom:1px solid #dce4eb}}
    article{{overflow:auto}}p,code{{overflow-wrap:anywhere}}@media(max-width:680px){{main{{display:block}}section{{grid-template-columns:1fr 1fr}}figure{{margin:12px 0}}}}
    </style><h1>自由穿着试验</h1><p>{verdict}　·　{mode}　·　共 {len(t)} 个接受步</p>
    <section>{cards}</section><main>{''.join(panels)}</main>
    <article><h2>末帧材料变形范围</h2><table><tr><th>材料</th><th>经向 %</th><th>纬向 %</th><th>剪切角 °</th></tr>{''.join(cells)}</table>
    <p>{note}</p><p>竖向力向上为正。几何接近不代表承重。速度、力矩、外部载荷与材料范围要结合试验用途判断，表面检查不能判定舒适度或穿脱可行性。</p>
    <p>纸样与材料指纹　<code>{report['stock_sha256']}</code></p></article></html>"""
    Path(target).write_text(page,encoding='utf8')

