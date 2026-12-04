// 台词保真核对验证（2026-10-20）：只做结构比对——原文引号台词 vs 剧本"角色：台词"行。
// 用法：node test/verify_dialogue_fidelity.mjs
import { checkDialogueFidelity, extractSourceQuotes, extractScriptLines } from "../lib/dialogueFidelity.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

const source = `老孙：「价挂给谁，谁自己来领。」
阿萤：「水不贵，滤芯也便宜。」
宗馨薇心里说：「这广告一天得放多少遍。」`;

const episode = `1-1 楼道 晨/内
人物：老孙，阿萤
老孙：价挂给谁，谁自己来领。
阿萤：水不贵，滤芯也便宜，贵的是后面那两行。
老孙：过。
宗馨薇：（OS）这广告一天得放多少遍。

## 创作说明
- 这里写的都不算正文台词。`;

function main() {
  hr("① 抽取");
  const quotes = extractSourceQuotes(source);
  check("① 原文抽出 3 句引号台词", quotes.length === 3, JSON.stringify(quotes));
  const lines = extractScriptLines(episode);
  check("① 剧本抽出 4 句台词（不含创作说明）", lines.length === 4, JSON.stringify(lines));
  check("① OS 行的说话人被剥离括注", lines.some((l) => l.speaker === "宗馨薇" && l.text.includes("广告")), JSON.stringify(lines[3]));

  hr("② 比对");
  const r = checkDialogueFidelity(source, episode);
  check("② 未通过（有原文里找不到的台词）", r.ok === false);
  check("② 合并两句 → 判为改写（算新增）", r.invented.some((x) => x.text.includes("水不贵") && x.text.includes("贵的是后面")), JSON.stringify(r.invented));
  check("② 原文没有的「过。」→ 判为新增", r.invented.some((x) => x.text === "过。"), JSON.stringify(r.invented));
  check("② 原文台词被包含 → 不算缺失（缺失只作跨集提示）", r.missing.length === 0, JSON.stringify(r.missing));

  hr("③ 完全忠实");
  const perfect = checkDialogueFidelity(source, `老孙：价挂给谁，谁自己来领。
阿萤：水不贵，滤芯也便宜。
宗馨薇：（OS）这广告一天得放多少遍。`);
  check("③ 逐字保留 → 通过", perfect.ok === true && perfect.missing.length === 0 && perfect.invented.length === 0, JSON.stringify(perfect));

  hr("④ 一句拆成两段仍算保留");
  const split = checkDialogueFidelity(source, `阿萤：水不贵，滤芯也便宜。
阿萤：贵的是后面那两行。
阿萤：公司把这片划成低价值客户，那两行全按那个标准收。
老孙：价挂给谁，谁自己来领。
宗馨薇：（OS）这广告一天得放多少遍。`);
  check("④ 拆分不判缺失", split.missing.length === 0, JSON.stringify(split.missing));

  const pass = results.filter((x) => x.ok).length;
  console.log(`\n==================== 结果 ====================`);
  console.log(`=== 台词保真核对验证：${pass}/${results.length} 通过 ===`);
  process.exit(results.some((x) => !x.ok) ? 1 : 0);
}

main();
