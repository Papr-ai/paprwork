"""Perspective pinhole rays. Exact intersections in object space, per-pixel visibility."""
from math import radians, sin, cos, tan
import numpy as np
from .drawing import _color


def dot(a,b):
    return np.einsum('...i,...i->...',a,b)


def unit(v):
    return v/np.maximum(1.e-7,np.sqrt(dot(v,v)))[...,None]


def rgb(hex_code):
    return (np.array(_color(hex_code),np.float32)/255)**2.2


def pose(o,t):
    a,b=o['time']; u=max(0,min(1,(t-a)/(b-a)))
    f=u if o['arc'] else u*u*(3-2*u)
    pos=np.array(o['start'],np.float32)*(1-f)+np.array(o['end'],np.float32)*f
    pos[1]+=4*o['arc']*u*(1-u)
    angle=radians((1-f)*o['yaw'][0]+f*o['yaw'][1]); c,s=cos(angle),sin(angle)
    rot=np.array([[c,0,s],[0,1,0],[-s,0,c]],np.float32)
    return pos, np.array(o['size'],np.float32)*.5,rot,o['shape']=='ball',rgb(o['color'])


def hit(p,v,item):
    center,r,rot,ball,_=item
    q=p-center
    if ball:
        b=dot(q,v); disc=b*b-dot(q,q)+r[0]*r[0]
        dist=-b-np.sqrt(np.maximum(disc,0))
        return np.where((disc>=0)&(dist>.0001),dist,np.inf)
    o=q@rot; d=v@rot
    inv=1/np.where(abs(d)<1e-8,1e-8,d)
    lo=(-r-o)*inv; hi=(r-o)*inv
    near=np.minimum(lo,hi).max(axis=-1); far=np.maximum(lo,hi).min(axis=-1)
    return np.where((near<=far)&(near>.0001),near,np.inf)


def image(p,w,h,t,plate=None):
    f=t*t*(3-2*t)
    eye=np.array(p['eye'],np.float32)*(1-f)+np.array(p['eyeEnd'],np.float32)*f
    front=unit(np.array(p['target'],np.float32)-eye)
    right=unit(np.cross(front,np.array([0,1,0],np.float32))); up=np.cross(right,front)
    y,x=np.indices((h,w),dtype=np.float32).reshape(2,-1)
    rays=unit(front+((x+.5-w/2)[:,None]*right+(h/2-y-.5)[:,None]*up)*(2*tan(radians(21))/h))
    light=unit(np.array(p['sun'],np.float32)); objects=[pose(o,t) for o in p['solids']]
    z=-eye[1]/np.minimum(rays[:,1],-1e-6); z[z>100]=np.inf
    ids=np.full(len(z),-1,np.int16)
    for i,item in enumerate(objects):
        d=hit(eye,rays,item); visible=d<z; ids[visible]=i; z[visible]=d[visible]
    valid=np.isfinite(z); points=eye+rays[valid]*z[valid,None]; view=-rays[valid]
    normals=np.zeros_like(points); normals[:,1]=1
    base=np.broadcast_to(rgb(p['floor']),points.shape).copy()
    for i,(center,r,rot,ball,albedo) in enumerate(objects):
        mask=ids[valid]==i; local=points[mask]-center; base[mask]=albedo
        if ball: normals[mask]=unit(local)
        else:
            q=(local@rot)/r; axis=np.abs(q).argmax(axis=1)
            normals[mask]=(np.eye(3,dtype=np.float32)[axis]*np.sign(q))@rot.T
    # Project actual silhouettes onto the floor and other surfaces. Offset avoids self hits.
    shade=np.ones(len(points),np.float32); origin=points+normals*.0005
    for item in objects:
        shade[np.isfinite(hit(origin,light,item))]=.10
    diffuse=np.maximum(0,dot(normals,light))*shade
    spec=np.maximum(0,dot(normals,unit(light+view)))**55*shade
    rim=(1-np.maximum(0,dot(normals,view)))**4
    shaded=base*(.2+.12*normals[:,1]+.84*diffuse)[:,None]+(.36*spec+.09*rim)[:,None]
    if plate is not None:
        # Keep the real sky and floor. Ray hits, not a chroma key, mask the
        # synthetic foreground. The virtual ground is a shadow catcher only.
        pixels=np.asarray(plate,dtype=np.uint8).reshape(h*w,3).copy()
        floor=(ids[valid]==-1) & (shade<1)
        shadow=np.flatnonzero(valid)[floor]
        pixels[shadow]=(pixels[shadow]*.66+.5).astype('uint8')
        foreground=ids>=0
        pixels[foreground]=(np.clip(shaded[foreground[valid]],0,1)**(1/2.2)*255+.5).astype('uint8')
        return pixels.reshape(h,w,3)
    sky=rgb(p['sky']); background=sky*(1-.55*rays[:,1:2])
    mist=np.clip((z[valid,None]-10)/40,0,1)
    background[valid]=shaded*(1-mist)+sky*mist
    return (np.clip(background,0,1)**(1/2.2)*255+.5).astype('uint8').reshape(h,w,3)
