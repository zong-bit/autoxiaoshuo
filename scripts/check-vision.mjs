import fs from "node:fs/promises";
const s = JSON.parse(await fs.readFile("W:/data/settings.json", "utf8"));
const v = s.llm?.vision || {};
console.log("visionEnabled:", s.llm?.visionEnabled, "| baseUrl:", v.baseUrl ? "set" : "empty", "| model:", v.model || "empty");
