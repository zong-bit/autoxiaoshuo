import fs from "node:fs/promises";
const wf = JSON.parse(await fs.readFile("W:/server/templates/minimax_h3_dual.json", "utf8"));
for (const id of ["143", "960", "26", "151"]) {
  const node = wf[id];
  if (!node) continue;
  console.log(`node ${id}: ${node.class_type}`);
  const inputs = node.inputs || {};
  for (const [k, v] of Object.entries(inputs)) {
    const s = typeof v === "object" ? JSON.stringify(v) : String(v);
    if (s.length > 60) s = s.slice(0, 60) + "…";
    console.log(`   ${k} = ${s}`);
  }
}
