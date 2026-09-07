import struct, json, numpy as np

p = r'W:\data\generated\trellis_scene\75e39d3d-6bbf-4e4d-bbb3-4e14bd744f37_tex.glb'
with open(p, 'rb') as f:
    f.read(12)
    cl, ct = struct.unpack('<II', f.read(8))
    jj = json.loads(f.read(cl))
    bl, bt = struct.unpack('<II', f.read(8))
    binf = f.read(bl)

COMP_ITEMS = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}
COMP_SIZE = {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4}
COMP_DT = {5126: '<f4', 5123: '<u2', 5125: '<u4'}

def accessor_data(acc):
    bv = jj['bufferViews'][acc['bufferView']]
    off = acc.get('byteOffset', 0) + bv.get('byteOffset', 0)
    cnt = acc['count']
    elems = COMP_ITEMS[acc['type']]
    size = COMP_SIZE[acc['componentType']]
    raw = binf[off:off + cnt * elems * size]
    dt = COMP_DT[acc['componentType']]
    arr = np.frombuffer(raw, dt, count=cnt * elems).reshape(cnt, -1)
    return np.ascontiguousarray(arr)

mesh = jj['meshes'][0]
prim = mesh['primitives'][0]
pos = accessor_data(jj['accessors'][prim['attributes']['POSITION']])
idx = accessor_data(jj['accessors'][prim['indices']]).ravel()
ok = np.isfinite(pos).all(1)
print('POSITION 有效顶点:', ok.sum(), '/', len(pos))
print('包围盒 min:', pos[ok].min(0).round(3), 'max:', pos[ok].max(0).round(3))
print('模型尺寸(m):', (pos[ok].max(0) - pos[ok].min(0)).round(3))
print('三角面数:', len(idx) // 3)
print('顶点数:', len(pos))
print('has NORMAL:', 'NORMAL' in prim['attributes'])
print('has TEXCOORD:', 'TEXCOORD_0' in prim['attributes'])

# 顶点焊接（每三角面独立顶点 = 几何无邻接 → 渲染平面时棱线碎）
uni, first = np.unique(pos.astype('<f4'), axis=0, return_index=True)
print(f'唯一坐标点 {len(uni)} / 全部 {len(pos)}  -> 重复率 {(1-len(uni)/len(pos))*100:.1f}%')

# 用更新方法量化"表面平整度/破碎感"：顶点几何法线的突变
# 由于无 NORMAL，three 加载时会 computeVertexNormals（按索引共享顶点做平滑）。
# 关键：共享顶点越少，平滑越弱，平面越容易呈碎面。统计共享顶点占比：
cnt_shared = np.bincount(idx, minlength=len(pos))
shared_verts = (cnt_shared >= 3).sum()
print(f'被>=3个面引用的顶点数(可参与平面平滑): {shared_verts} / {len(pos)} = {shared_verts/len(pos)*100:.0f}%')

# 面法线与"局部平整度"：看三角形两两之间的二面角分布，量化几何凹凸
t = len(idx) // 3
P = pos.astype('<f8')[idx].reshape(-1, 3, 3)   # (t,3,3)
v0, v1, v2 = P[:, 0], P[:, 1], P[:, 2]
fn = np.cross(v1 - v0, v2 - v0)
fnl = np.linalg.norm(fn, axis=1)
valid = fnl > 1e-6
fn_u = fn / np.maximum(fnl, 1e-9)[:, None]
# 估计网格面积（桌面/地板这类大面积表面恢复程度）
area = fnl[valid] * 0.5
total_area = area.sum()
print(f'总体表面积 ~{total_area:.1f} m²')
# 三角形尺寸分布 -> 判断是否被切得又碎又细
import math
edgel = np.stack([np.linalg.norm(v1-v0, axis=1), np.linalg.norm(v2-v1, axis=1), np.linalg.norm(v0-v2, axis=1)])
trisz = edgel.max(0)
print(f'三角形最长边中位数 {np.median(trisz[valid])*100:.1f} cm  p90 {np.percentile(trisz[valid],90)*100:.1f} cm  p99 {np.percentile(trisz[valid],99)*100:.1f} cm')

# 法线方向分布（判断哪些是大平面对齐的面）
# 平直表面：一大片三角形的法线应高度集中在少数方向。量化法线方向聚类度
# 简单法：所有面法线按朝向网格化，统计"最大方向族"占总体表面积比
nxy = np.degrees(np.arccos(np.clip(fn_u[:, 1], -1, 1)))  # 面法线与竖直方向的夹角
# 桌面/地板 = 0°附近(朝上)，墙=90°
top = valid & (np.abs(nxy) < 15) & (fn_u[:,1] > 0)
bottom = valid & (np.abs(nxy) < 15) & (fn_u[:,1] < 0)
wall = valid & (np.abs(nxy - 90) < 10)
print(f'朝上面(地板/桌面 水平面)面积占比 {area[top].sum()/total_area*100:.0f}%  朝下面 {area[bottom].sum()/total_area*100:.0f}%  墙面 {area[wall].sum()/total_area*100:.0f}%')

# 量化破碎感最直接的指标：面法线在"本应共面"的大区域内的离散度
# 选取最大的水平片面（地板y最低层），看它几何起伏
ys = pos[ok, 1]
floor_y = np.percentile(ys, 1)
fl = pos[ok][pos[ok,1] < floor_y + 0.02]
print(f'\n地板顶点(最低层~{floor_y:.3f}m)共 {len(fl)} 个')
if len(fl):
    rms = np.sqrt((fl[:,1]-fl[:,1].mean())**2).mean()
    print(f'地板高度 RMS 起伏: {rms*1000:.1f} mm  (地板若平，应<5mm；越大越"破碎起伏")')
    maxdev = np.abs(fl[:,1]-fl[:,1].mean()).max()
    print(f'地板最大高度偏差: {maxdev*1000:.1f} mm')