const types = ["Trellis2MeshTexturing", "Trellis2Continue", "PrimitiveInt", "StringConcatenate", "Trellis2ShapeCascadeGenerator"];
const info = await (await fetch("http://127.0.0.1:8288/object_info")).json();
for (const t of types) {
  const node = info[t];
  if (!node) { console.log(`=== ${t}: NOT FOUND`); continue; }
  const inputs = node.input || {};
  const lines = [];
  for (const [group, defs] of Object.entries(inputs)) {
    for (const [name, spec] of Object.entries(defs || {})) {
      const type = Array.isArray(spec) ? spec[0] : spec;
      let def = Array.isArray(spec) && spec.length > 1 ? JSON.stringify(spec[1]) : "";
      if (typeof def === "string" && def.length > 90) def = def.slice(0, 90) + "…";
      lines.push(`  ${group}.${name}: ${type} ${def}`);
    }
  }
  console.log(`=== ${t}\n${lines.join("\n")}`);
}
