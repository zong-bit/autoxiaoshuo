const res = await fetch("http://127.0.0.1:8188/object_info/MiniMaxH3HybridRefAndKeyframe", { signal: AbortSignal.timeout(8000) });
const info = await res.json();
const node = info.MiniMaxH3HybridRefAndKeyframe;
const keys = Object.keys(node.input.required || {});
const optional = Object.keys(node.input.optional || {});
console.log("required inputs:", keys.join(","));
console.log("optional inputs:", optional.join(","));
const refVideoKeys = [...keys, ...optional].filter((k) => k.includes("ref_video") || k.includes("ref_image") || k.includes("first_frame"));
console.log("ref-related:", refVideoKeys.join(","));
