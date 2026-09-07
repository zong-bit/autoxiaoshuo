import struct, json, numpy as np

p = r'W:\data\generated\trellis_rig\磨刀人A_rig.glb'
with open(p, 'rb') as f:
    f.read(12); cl, ct = struct.unpack('<II', f.read(8)); jj = json.loads(f.read(cl))
    bl, bt = struct.unpack('<II', f.read(8)); binf = f.read(bl)

COMP_ITEMS={'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4}
def dtype_of(comp,szlen):
    return {5126:('<f4',4),5123:('<u2',2),5125:('<u4',4)}[comp]
def acc(a):
    bv=jj['bufferViews'][a['bufferView']]; off=a.get('byteOffset',0)+bv.get('byteOffset',0)
    e=COMP_ITEMS[a['type']]; dt,sz=dtype_of(a['componentType'],0)
    n=e*a['count']
    arr=np.frombuffer(binf[off:off+n*sz],dt).reshape(a['count'],-1)
    return arr

for mi,m in enumerate(jj.get('meshes',[])):
    for pi,pr in enumerate(m.get('primitives',[])):
        pos=pr.get('attributes',{}).get('POSITION')
        P=acc(jj['accessors'][pos]) if pos is not None else None
        if P is not None:
            sz=(P.max(0)-P.min(0)).round(3)
            print(f'mesh{mi}/prim{pi}: 顶点{len(P)} 包围盒尺寸 XYZ={list(sz)}  min={list(P.min(0).round(3))} max={list(P.max(0).round(3))}')

print('\nnodes (含 scale/translation):')
def walk(nid,depth=0,parent_scale=1.0):
    n=jj['nodes'][nid]
    s=parent_scale*(n.get('scale',[1,1,1])[0])
    tag=[]
    if n.get('mesh') is not None: tag.append(f"mesh#{n['mesh']}")
    if n.get('name'): tag.append(n.get('name'))
    print('  '*depth + f"node#{nid}" + (' '+','.join(tag) if tag else '') + (f' [scale={n.get("scale")}]' if n.get('scale') else ''))
    for ch in n.get('children',[]): walk(ch,depth+1,s)
if 'scenes' in jj and jj['scenes']:
    for rn in jj['scenes'][0].get('nodes',[]): walk(rn)
else:
    for rn in jj.get('nodes',[]): walk(rn)