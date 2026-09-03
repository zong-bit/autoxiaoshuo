// 汇总 ComfyUI 历史真实耗时：只取带有效时间戳的消息算起止
const instances = [
  { name: "TRELLIS", base: "http://127.0.0.1:8288", filter: null, label: "TRELLIS(8288) 全部运行" },
  { name: "IMG", base: "http://127.0.0.1:8188", filter: /Work-Fisher/i, label: "qwen图片编辑(8188)" },
];
for (const inst of instances) {
  const hist = await (await fetch(`${inst.base}/history?max_items=300`)).json();
  const rows = [];
  for (const [pid, entry] of Object.entries(hist)) {
    if (inst.filter) {
      const files = [];
      for (const out of Object.values(entry.outputs || {})) {
        for (const img of out.images || []) files.push(img.filename);
      }
      if (!files.some((f) => inst.filter.test(f))) continue;
    }
    const msgs = entry.status?.messages || [];
    const ts = msgs.map((m) => Number(m[1]?.timestamp ?? 0)).filter((t) => t > 0);
    if (ts.length < 2) continue;
    const dur = Math.round((Math.max(...ts) - Math.min(...ts)) / 1000);
    if (dur <= 0 || dur > 3600) continue;
    rows.push({
      pid: pid.slice(0, 8),
      secs: dur,
      when: new Date(Math.min(...ts) * 1000).toLocaleString("zh-CN", { hour12: false }).slice(5, 20),
    });
  }
  rows.sort((a, b) => b.secs - a.secs);
  console.log(`\n=== ${inst.label}，共 ${rows.length} 次有效运行 ===`);
  for (const r of rows.slice(0, 10)) console.log(`  ${r.when}  ${String(Math.floor(r.secs / 60)).padStart(2)}m${String(r.secs % 60).padStart(2, "0")}s  ${r.pid}`);
  if (rows.length) {
    const avg = Math.round(rows.reduce((s, r) => s + r.secs, 0) / rows.length);
    console.log(`  平均 ${Math.floor(avg / 60)}m${avg % 60}s`);
  }
}
