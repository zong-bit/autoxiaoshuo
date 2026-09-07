import struct, json
p = r'W:\data\generated\trellis_scene\75e39d3d-6bbf-4e4d-bbb3-4e14bd744f37_tex.glb'
with open(p,'rb') as f:
    magic,ver,flen = struct.unpack('<III', f.read(12))
    cl,ct = struct.unpack('<II', f.read(8))
    jj = json.loads(f.read(cl))
    bl,bt = struct.unpack('<II', f.read(8))
    binf = f.read(bl)
print('total len', flen, 'json', cl, 'bin', bl, 'buffer byteLength', jj['buffers'][0]['byteLength'])
print('\nbufferViews:')
for i,bv in enumerate(jj['bufferViews']):
    print(f'  bv{i}: buff={bv.get("buffer")} off={bv.get("byteOffset",0)} len={bv.get("byteLength")} target={bv.get("target")}')
print('\nimages:')
for i,im in enumerate(jj.get('images',[])):
    print(f'  img{i}: bv={im.get("bufferView")} mime={im.get("mimeType")} uri={im.get("uri")}')
print('\naccessors (final):')
for i,a in enumerate(jj['accessors']):
    print(f'  acc{i}: bv={a.get("bufferView")} type={a["type"]} comp={a["componentType"]} count={a["count"]} min={a.get("min")} max={a.get("max")}')
print('\nmaterials:', len(jj.get('materials',[])))
for i,m in enumerate(jj.get('materials',[])):
    print(f'  mat{i}: {m}')
print('textures:', jj.get('textures'))
print('samplers:', jj.get('samplers'))
print('scene/nodes:', len(jj.get('nodes',[])))