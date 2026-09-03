import json
import sys

wf = json.load(open(sys.argv[1], encoding="utf-8"))
keep = {
    "Trellis2TexSlatGenerator", "Trellis2UnWrapAndRasterizer", "Trellis2DecodeLatents",
    "Trellis2ShapeGenerator", "Trellis2SparseGenerator", "Trellis2ImageCondGenerator",
    "Trellis2SimplifyMesh", "Trellis2ReconstructMeshWithQuad", "Trellis2FillHolesWithCuMesh",
    "Trellis2FillHolesNicelyWithMeshlib", "Trellis2MeshWithVoxelToTrimesh", "Trellis2ExportMesh",
    "Trellis2ImageCondMultiViewGenerator",
}
for n in wf["nodes"]:
    if n["type"] in keep:
        print(f"#{n['id']} [{n['type']}] {n.get('widgets_values')}")
        for i in n.get("inputs", []):
            if i.get("link") is not None:
                print(f"    {i['name']} <- link{i['link']}")
