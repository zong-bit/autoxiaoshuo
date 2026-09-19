// 期7 类方法 mixin 拆分脚本（可配置分组）。把 JobManager 的若干方法逐字节搬到 server/lib/job/<domain>.js，
// 导出 `export const <domain>Methods = { ... }`，jobs.js 在 class 之后 Object.assign 回原型（调用点零改动）。
// 巨型方法（runNow/generateScenePrompt/runSegmentInner/ensureOpeningFrame/ensureChainPositionImages/
// synthesizePositionViaDraft）本轮不搬（需先原位分解），保留在 jobs.js。
// 用法：node split_jobs_methods.mjs [--write]（不带 --write 只打印分组预览）。运行前自动备份。
import fs from "node:fs";
import path from "node:path";

const LIB = "e:/autoxiaoshuo/server/lib";
const JOBS = path.join(LIB, "jobs.js");
const OUT_DIR = path.join(LIB, "job");
const WRITE = process.argv.includes("--write");
const src = fs.readFileSync(JOBS, "utf8");
const lines = src.split("\n");

const classDecl = lines.findIndex((l) => l.startsWith("export class JobManager"));
if (classDecl < 0) throw new Error("找不到 class");
// class 结束：classDecl 之后第一个 0 缩进 "}"
let classEnd = -1;
for (let i = classDecl + 1; i < lines.length; i += 1) { if (lines[i] === "}") { classEnd = i; break; } }
if (classEnd < 0) throw new Error("找不到 class 结束");

// —— 顶层 import 元数据（default/namespace/named）——
const meta = new Map();
for (const m of src.matchAll(/^import\s+(?:\*\s+as\s+(\w+)|(\w+)|\{([^}]+)\})\s+from\s+["']([^"']+)["']/gm)) {
  const spec = m[4];
  if (m[1]) meta.set(m[1], { spec, kind: "namespace" });
  else if (m[2]) meta.set(m[2], { spec, kind: "default" });
  else for (const p of m[3].split(",")) { const n = p.trim().split(/\s+as\s+/).pop().trim(); if (n) meta.set(n, { spec, kind: "named" }); }
}

// —— 方法边界（2 缩进声明），含其上方紧邻注释 ——
const methodRe = /^  (?:async )?([A-Za-z_$][\w$]*)\(/;
const decls = [];
for (let i = classDecl + 1; i < classEnd; i += 1) {
  const m = lines[i].match(methodRe);
  if (m && m[1] !== "constructor" && !/^(if|for|while|switch|catch|return|else|try|await|const|let|var)\b/.test(m[1])) {
    decls.push({ name: m[1], declLine: i });
  }
}
for (const d of decls) { let s = d.declLine; while (s - 1 > classDecl && lines[s - 1].trim().startsWith("//")) s -= 1; d.start = s; }
for (let k = 0; k < decls.length; k += 1) decls[k].end = k + 1 < decls.length ? decls[k + 1].start : classEnd; // end 不含 class 的 }
const byName = new Map(decls.map((d) => [d.name, d]));

// —— 分组（本轮搬移的组；巨型方法不在内）——
const GROUPS = {
  orchestration: ["runNow"],
  openingFrame: ["ensureOpeningFrame"],
  scenePrompt: ["generateScenePrompt"],
  segmentRender: ["runSegmentInner"],
};
const moved = new Set(Object.values(GROUPS).flat());
for (const n of moved) if (!byName.has(n)) throw new Error(`分组含不存在方法：${n}`);

// 每个方法用到的：外部 import 名 + 其它顶层函数名（现居 job/*.js）+ 同组外方法（走 this，无需 import）
// 顶层函数名集合＝当前 jobs.js 里 import 进来的、且不是 class 方法的名字
const importedNames = [...meta.keys()];
for (const d of decls) {
  d.body = lines.slice(d.start, d.end).join("\n");
  d.extNames = importedNames.filter((n) => new RegExp(`\\b${n}\\b`).test(d.body));
}

// 组大小预览
for (const [g, names] of Object.entries(GROUPS)) {
  const size = names.reduce((a, n) => a + (byName.get(n).end - byName.get(n).start), 0);
  console.log(`${g.padEnd(20)} ${String(size).padStart(5)} 行  ${names.length} 方法`);
}
const totalMoved = [...moved].reduce((a, n) => a + (byName.get(n).end - byName.get(n).start), 0);
console.log(`\n合计搬移 ${totalMoved} 行；jobs.js ${lines.length} → ~${lines.length - totalMoved}`);
if (!WRITE) { console.log("\n（预览模式，未写文件；加 --write 执行）"); process.exit(0); }

// —— 生成域文件 ——
const HEADER = "// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。\n";
const relSpec = (s) => (s.startsWith("./job/") ? "." + s.slice(5) : s.startsWith("./") ? "../" + s.slice(2) : s);
const camel = (g) => g.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
for (const [g, names] of Object.entries(GROUPS)) {
  const namedBySpec = new Map();
  const defBySpec = new Map();
  const nsBySpec = new Map();
  for (const n of names) {
    for (const en of byName.get(n).extNames) {
      const { spec, kind } = meta.get(en);
      const rs = relSpec(spec);
      if (kind === "default") defBySpec.set(`${en}|${rs}`, en);
      else if (kind === "namespace") nsBySpec.set(`${en}|${rs}`, en);
      else { if (!namedBySpec.has(rs)) namedBySpec.set(rs, new Set()); namedBySpec.get(rs).add(en); }
    }
  }
  const imports = [];
  for (const [key] of defBySpec) { const [name, spec] = key.split("|"); imports.push(`import ${name} from "${spec}";`); }
  for (const [key] of nsBySpec) { const [name, spec] = key.split("|"); imports.push(`import * as ${name} from "${spec}";`); }
  for (const [spec, set] of [...namedBySpec.entries()].sort()) imports.push(`import { ${[...set].sort().join(", ")} } from "${spec}";`);
  const bodies = names.map((n) => byName.get(n).body.replace(/\s+$/, ""));
  // 对象字面量成员必须以逗号分隔（类成员不需要，搬移时补上）
  const out = HEADER + (imports.length ? imports.join("\n") + "\n" : "") + `\nexport const ${camel(g)}Methods = {\n` + bodies.join("\n,\n") + "\n};\n";
  fs.writeFileSync(path.join(OUT_DIR, `${g}.js`), out, "utf8");
}

// —— 重写 jobs.js ——
// 1) 从 class 体删除搬移方法：收集要删除的行区间
const remove = new Set();
for (const n of moved) { const d = byName.get(n); for (let i = d.start; i < d.end; i += 1) remove.add(i); }
const classLinesKept = [];
for (let i = classDecl; i <= classEnd; i += 1) if (!remove.has(i)) classLinesKept.push(lines[i]);
// 折叠连续 3+ 空行为 1
const kept = [];
for (const l of classLinesKept) { if (l.trim() === "" && kept.length && kept[kept.length - 1].trim() === "") continue; kept.push(l); }

// 2) 新 import（方法对象）+ Object.assign（保留 head 中已有的 mixin，追加本轮新组）
const head = lines.slice(0, classDecl); // import 块
const existingMixin = head.filter((l) => /^import \{ \w+Methods \} from "\.\/job\//.test(l)).map((l) => l.match(/\{ (\w+) \}/)[1]);
const newMixin = Object.keys(GROUPS).map((g) => `${camel(g)}Methods`);
const objImports = Object.keys(GROUPS).map((g) => `import { ${camel(g)}Methods } from "./job/${g}.js";`);
const allMixin = [...new Set([...existingMixin, ...newMixin])];
const assign = `\n// 期7：域方法 mixin 回原型（保持 this.xxx 调用点不变）\nObject.assign(JobManager.prototype, ${allMixin.join(", ")});\n`;

const rewritten = head.join("\n") + "\n" + objImports.join("\n") + "\n\n" + kept.join("\n") + "\n" + assign;
fs.writeFileSync(JOBS + ".pre_p7b", src, "utf8");
fs.writeFileSync(JOBS, rewritten, "utf8");
console.log("\n已写入。jobs.js 新行数：", rewritten.split("\n").length);
