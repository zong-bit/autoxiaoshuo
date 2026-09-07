import struct, json, numpy as np
import os

SRC = r'W:\data\generated\trellis_scene\75e39d3d-6bbf-4e4d-bbb3-4e14bd744f37_tex.glb'
OUT = r'W:\data\generated\trellis_scene\75e39d3d-6bbf-4e4d-bbb3-4e14bd744f37_tex_norm.glb'

with open(SRC,'rb') as f:
    f.read(12); cl,ct=struct.unpack('<II',f.read(8)); jj=json.loads(f.read(cl))
    bl,bt=struct.unpack('<II',f.read(8)); binf=f.read(bl)

COMP_ITEMS={'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4}
COMP_SIZE={5126:4,5123:2,5125:4}
def acc(jj,a):
    bv=jj['bufferViews'][a['bufferView']]; off=a.get('byteOffset',0)+bv.get('byteOffset',0)
    e=COMP_ITEMS[a['type']]; n=a['count']*e; sz=COMP_SIZE[a['componentType']]
    dt={5126:'<f4',5123:'<u2',5125:'<u4'}[a['componentType']]
    return np.frombuffer(binf[off:off+n*sz],dt).reshape(a['count'],-1).astype('<f8')

prim=jj['meshes'][0]['primitives'][0]
pos=acc(jj,jj['accessors'][prim['attributes']['POSITION']])
idx=acc(jj,jj['accessors'][prim['indices']]).astype('<i8').ravel()
t=len(idx)//3
P=pos[idx].reshape(t,3,3)
fn=np.cross(P[:,1]-P[:,0],P[:,2]-P[:,0])
fnl=np.linalg.norm(fn,axis=1); fnl=np.maximum(fnl,1e-9)
fn_u=fn/fnl[:,None]

# 焊接：坐标按 1mm 容差合并，累加面法线 -> 平滑顶点法线（等价于 weld 后 computeVertexNormals）
rc=np.round(pos,3)
uni,inv=np.unique(rc,axis=0,return_inverse=True)
slot=inv[idx.ravel()]
accum=np.zeros((len(uni),3))
np.add.at(accum,slot,np.repeat(fn_u,3,axis=0))
nrm=accum/np.maximum(np.linalg.norm(accum,axis=1,keepdims=True),1e-9)
nrm[~np.isfinite(nrm).all(1)]=0
vnorm=nrm[inv].astype('<f4')

# 追加 NORMAL 到 buffer 尾
normbytes=vnorm.tobytes()
newbin=binf+normbytes
newjson=dict(jj)
buf=dict(jj['buffers'][0]); buf['byteLength']=len(newbin); newjson['buffers']=[buf]
bvs=list(jj['bufferViews'])+[{'buffer':0,'byteOffset':len(binf),'byteLength':len(normbytes)}]
newjson['bufferViews']=bvs
newaccessors=list(jj['accessors'])+[{'bufferView':len(jj['bufferViews']),'componentType':5126,'count':len(vnorm),'type':'VEC3'}]
newjson['accessors']=newaccessors
newjson['meshes']=[{'primitives':[dict(prim, attributes={**prim['attributes'],'NORMAL':len(jj['accessors'])})]}]
# 保留 material 等其它顶层字段

# 写 GLB
def pad4(b): return b+b' '*( (4-len(b)%4)%4 )
rawjson=json.dumps(newjson,separators=(',',':')).encode('utf-8')
rawjson=pad4(rawjson)
newbin_pad=newbin+b'\0'*((4-len(newbin)%4)%4)
total=12+8+len(rawjson)+8+len(newbin_pad)
hdr=struct.pack('<III',0x46546C67,2,total)
out=hdr+struct.pack('<II',len(rawjson),0x4E4F534A)+rawjson
out+=struct.pack('<II',len(newbin_pad),0x004E4942)+newbin_pad
with open(OUT,'wb') as f: f.write(out)
print('WROTE',OUT,'new total',total,'normal N=',len(vnorm),'appended',len(normbytes),'bytes')
print('sharing verts (f3-shared weld):',len(uni),'unique /',len(pos))

# 校验重读
with open(OUT,'rb') as f:
    f.read(12); cl,_=struct.unpack('<II',f.read(8)); j2=json.loads(f.read(cl))
p2=j2['meshes'][0]['primitives'][0]
print('re-read OK. NORMAL acc#',p2['attributes'].get('NORMAL'),'| buffer byteLength',j2['buffers'][0]['byteLength'],'| has NORMAL flag:', 'NORMAL' in p2['attributes'])