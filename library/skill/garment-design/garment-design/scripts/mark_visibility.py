"""Count visible known texture markings on fully dressed geometry.

Requires NumPy and ModernGL. Coordinates use a right-handed system. This
module never returns or saves an image. Supply known print colours or design
marks from the particular asset. It cannot determine whether a character is
suitable, nor identify a body or its skin tone.
"""
import numpy as np

_VERTEX = """#version 410 core
in vec3 x;
in vec2 uv;
in vec2 region;
uniform mat4 camera;
out vec2 tex;
out vec2 local;
void main(){ gl_Position=camera*vec4(x,1.); tex=uv; local=region; }
"""
_FRAGMENT = """#version 410 core
in vec2 tex;
in vec2 local;
out vec4 label;
uniform int mode;
uniform sampler2D surface;
uniform vec4 planes[24];
void main(){
    label=vec4(0.,0.,0.,1.);
    if(mode==0 || local.x<0. || local.y<0.)return;
    vec4 sampleColor=texture(surface,tex);
    if(sampleColor.a<.5)discard;
    for(int c=0;c<3;++c) {
        bool matchColor=true;
        for(int j=0;j<8;++j)
            if(dot(vec4(sampleColor.rgb,1.),planes[c*8+j])<=0.) matchColor=false;
        if(matchColor)label[c]=1.;
    }
}
"""


def _conditions(values):
    """Up to three named marks; each is an intersection of RGB half-spaces."""
    if not 1 <= len(values) <= 3:
        raise ValueError('Supply one to three known print colours')
    tests = np.zeros((3,8,4),dtype='f4')
    tests[:,:,3] = -1.
    for channel,part in enumerate(values):
        a = np.asarray(part,dtype='f4')
        if (a.ndim != 2 or not 1 <= len(a) <= 8 or a.shape[1] != 4
                or not np.isfinite(a).all() or np.any(np.linalg.norm(a[:,:3],axis=1)==0)):
            raise ValueError('Expected one to eight finite RGB tests per known marking')
        tests[channel,:,3]=1.
        tests[channel,:len(a)] = a
    return tests


def rgb_box(minimum, maximum):
    """Return tests for an open RGB box. Use bounds just outside [0,1] for endpoints."""
    lo,hi=np.asarray(minimum,float),np.asarray(maximum,float)
    if (lo.shape!=(3,) or hi.shape!=(3,) or not np.isfinite([lo,hi]).all() or
            not np.all(lo<hi) or np.any(hi<=0) or np.any(lo>=1)):
        raise ValueError('Use nonempty RGB intervals that overlap [0,1]')
    return np.concatenate([np.c_[np.eye(3),-lo],np.c_[-np.eye(3),hi]])


def _validate_mesh(mesh, frames):
    x=np.asarray(mesh['xyz'])
    f=np.asarray(mesh['faces'])
    if (x.ndim!=3 or x.shape[0]not in (1,frames) or x.shape[-1]!=3 or x.shape[1]<3 or
            x.dtype.kind not in 'iuf' or not np.isfinite(x).all()):
        raise ValueError('Positions must have shape [frames,vertices,3] with finite coordinates')
    if (f.ndim!=2 or f.shape[1]!=3 or not len(f) or f.dtype.kind not in 'iu'
            or f.min()<0 or f.max()>=x.shape[1]):
        raise ValueError('Expected indexed triangles')


def count_visible(surface, opaque, texture, marks, cameras, *, region=None, frame_step=1,
                  pixel_width=512, uv_origin='bottom-left'):
    """Depth-test known material markings through actual garment openings.

    surface and each opaque blocker contain xyz [F,V,3], faces [T,3] and
    surface also has uv [V,2]. A blocker may have just one static frame.
    Only pass truly opaque materials. texture is the unedited RGB(A) uint8
    texture in top-row-first order. Each camera is a 4x4 world-to-clip matrix
    acting on column vectors. region is an optional pair of signed boundaries
    per vertex: a pixel is tested if both interpolated values are nonnegative.
    Each mark is a list of (r,g,b,bias) rows on sampled RGB in [0,1]. All
    dot products plus bias must be positive. UV wrap repeats.
    """
    xyz=np.asarray(surface['xyz'])
    if xyz.ndim!=3 or not len(xyz):raise ValueError('No surface frames')
    frames=len(xyz)
    if not opaque:raise ValueError('Supply the opaque areas of the garment')
    for mesh in (surface,*opaque):_validate_mesh(mesh,frames)
    uv=np.asarray(surface['uv'])
    if uv.shape!=(xyz.shape[1],2) or not np.isfinite(uv).all():
        raise ValueError('Original UVs must match the surface')
    pixels=np.asarray(texture)
    if (pixels.ndim!=3 or pixels.shape[2]not in (3,4)or pixels.dtype!=np.uint8
            or min(pixels.shape[:2])<1 or uv_origin not in ('top-left','bottom-left')):
        raise ValueError('Use uint8 RGB or RGBA pixels and declare the UV origin')
    bound=np.ones_like(uv) if region is None else np.asarray(region)
    if bound.shape!=uv.shape or not np.isfinite(bound).all():
        raise ValueError('The test region requires two signed bounds per vertex')
    matrices=np.asarray(cameras,dtype='f4')
    if (matrices.ndim!=3 or matrices.shape[1:]!=(4,4) or not len(matrices)
            or not np.isfinite(matrices).all() or np.any(np.linalg.det(matrices)==0)):
        raise ValueError('Use finite invertible camera matrices')
    if type(frame_step)is not int or frame_step<1 or type(pixel_width)is not int or pixel_width<1:
        raise ValueError('Invalid resolution or frame step')
    planes=_conditions(marks)
    import moderngl as gl
    ctx=gl.create_standalone_context(require=410)
    resources=[]
    def keep(obj):
        resources.append(obj)
        return obj
    def batch(items,subject=False):
        sizes=[m['xyz'].shape[1] for m in items]
        index=np.cumsum([0]+sizes[:-1])
        faces=np.concatenate([np.asarray(m['faces'],np.int64)+i for m,i in zip(items,index)]).astype('i4')
        attrib=np.zeros((sum(sizes),4),'f4')
        if subject:attrib[:,:2]=uv;attrib[:,2:]=bound
        positions=keep(ctx.buffer(reserve=sum(sizes)*3*4,dynamic=True))
        attributes=keep(ctx.buffer(attrib.tobytes()))
        indices=keep(ctx.buffer(faces.tobytes()))
        vao=keep(ctx.vertex_array(program,[(positions,'3f','x'),(attributes,'2f 2f','uv','region')],index_buffer=indices))
        def upload(i):
            p=np.concatenate([m['xyz'][0 if len(m['xyz'])==1 else i]for m in items])
            positions.write(np.ascontiguousarray(p,dtype='f4').tobytes())
        return upload,vao
    hits=[]
    tested=range(0,frames,frame_step)
    try:
        ctx.enable(gl.DEPTH_TEST)
        program=keep(ctx.program(vertex_shader=_VERTEX,fragment_shader=_FRAGMENT))
        program['planes'].write(planes.tobytes())
        if uv_origin=='bottom-left':pixels=pixels[::-1]
        tex=keep(ctx.texture((pixels.shape[1],pixels.shape[0]),pixels.shape[-1],
                             np.ascontiguousarray(pixels).tobytes()))
        tex.filter=(gl.LINEAR,gl.LINEAR)
        tex.use(0);program['surface'].value=0
        upload_skin,skin=batch([surface],True)
        upload_cloth,garment=batch(opaque)
        cols=min(2,len(matrices));rows=(len(matrices)+cols-1)//cols
        w=pixel_width
        fb=keep(ctx.simple_framebuffer((cols*w,rows*w),components=3))
        fb.use()
        for i in tested:
            upload_skin(i);upload_cloth(i)
            fb.clear(0.,0.,0.,depth=1.)
            for j,mat in enumerate(matrices):
                ctx.viewport=((j%cols)*w,(j//cols)*w,w,w)
                program['camera'].write(np.ascontiguousarray(mat.T).tobytes())
                program['mode'].value=0;garment.render()
                program['mode'].value=1;skin.render()
            mask=np.frombuffer(fb.read(components=3,alignment=1),np.uint8)
            if not np.any(mask):continue
            tiles=mask.reshape(rows,w,cols,w,3).transpose(0,2,1,3,4).reshape(-1,w,w,3)
            per_view=np.count_nonzero(tiles[:len(matrices),:,:,:len(marks)],axis=(1,2))
            boxes=[]
            for tile in tiles[:len(matrices)]:
                y,x=np.nonzero(tile.any(-1))
                boxes.append([int(x.min()),int(y.min()),int(x.max()),int(y.max())] if len(x) else [])
            hits.append(dict(frame=i+1,pixels=per_view.tolist(),bounds_xyxy_lower_left=boxes))
    finally:
        for obj in resources[::-1]:obj.release()
        ctx.release()
    return dict(frames=len(tested),views=len(matrices),resolution=w,hit_frames=len(hits),hits=hits,
                max_marked_pixels=max((int(np.max(x['pixels']))for x in hits),default=0))

