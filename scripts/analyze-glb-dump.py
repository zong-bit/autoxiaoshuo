import struct, json, numpy as np

p = r'W:\data\generated\trellis_scene\75e39d3d-6bbf-4e4d-bbb3-4e14bd744f37_tex.glb'
with open(p, 'rb') as f:
    magic, ver, flen = struct.unpack('<III', f.read(12))
    cl, ct = struct.unpack('<II', f.read(8))
    jj = json.loads(f.read(cl))
    bl, bt = struct.unpack('<II', f.read(8))
    binf = f.read(bl)

print('GLB header: total_len=', flen, 'buffers len', len(jj['buffers']))
print('buffer byteLength:', jj['buffers'][0]['byteLength'])
print('accessors count:', len(jj['accessors']), 'bufferViews count:', len(jj['bufferViews']))

mesh = jj['meshes'][0]
print('\nmesh name:', mesh.get('name'))
for pi, prim in enumerate(mesh['primitives']):
    print(f'\n--- primitive {pi} ---')
    print('mode:', prim.get('mode', 4))
    print('attributes:', {k: v for k, v in prim['attributes'].items()})
    print('indices accessor #', prim.get('indices'))
    print('material #', prim.get('material'))
    for k, ai in prim['attributes'].items():
        A = jj['accessors'][ai]
        print(f'  {k}: acc#{ai} type={A["type"]} comp={A["componentType"]} count={A["count"]} off={A.get("byteOffset",0)} bv={A["bufferView"]}')
    if prim.get('indices') is not None:
        A = jj['accessors'][prim['indices']]
        print(f'  indices: type={A["type"]} comp={A["componentType"]} count={A["count"]} bv={A["bufferView"]}')

# 手动解析 POSITION 原始字节，打印前5个
pos_acc = jj['accessors'][mesh['primitives'][0]['attributes']['POSITION']]
bv = jj['bufferViews'][pos_acc['bufferView']]
off = bv.get('byteOffset', 0) + pos_acc.get('byteOffset', 0)
print('\nPOSITION bufferView byteOffset:', bv.get('byteOffset'), 'target:', bv.get('target'), 'byteLength:', bv['byteLength'])
print('POSITION raw first 12 floats (uint32 view):')
import struct as s
raw = binf[off:off+48]
print(' '.join(f'{x:08x}' for x in s.unpack('<12I', raw)))
print('as float32:', s.unpack('<12f', raw))

A = jj['accessors'][pos_acc['bufferView']]  # not meaningful
# 检查 buffer view 使用的 buffer 索引
print('bufferView buffer index:', bv.get('buffer'))
print('GLB has multiple buffers?', len(jj['buffers']))