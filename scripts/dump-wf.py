import json
import sys

path = sys.argv[1]
with open(path, "r", encoding="utf-8") as f:
    wf = json.load(f)
nodes = wf["nodes"]
print("节点数:", len(nodes))
for n in nodes:
    print(f"#{n['id']} [{n['type']}] title={n.get('title', '')} widgets={n.get('widgets_values')}")
    for l in n.get("inputs", []):
        if l.get("link") is not None:
            print(f"    in {l['name']} <- link{l['link']}")
    for l in n.get("outputs", []):
        for c in l.get("links", []) or []:
            print(f"    out {l['name']} -> link{c}")
print("--- links ---")
for lid, l in wf.get("links", []).items() if isinstance(wf.get("links"), dict) else enumerate(wf.get("links", [])):
    if isinstance(l, dict):
        print(f"link{l.get('id', lid)}: #{l['origin_id']}.{l['origin_slot']} -> #{l['target_id']}.{l['target_slot']} ({l.get('type')})")
    else:
        print(f"link: {l}")
