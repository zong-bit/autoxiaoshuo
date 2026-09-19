// 巡检探针：汇总 /api/jobs 任务状态 + 最近事件，供每小时巡检使用
// 用法：node scripts/_patrol_probe.mjs [jobId] [最近事件条数]
const base = process.env.BASE || 'http://127.0.0.1:8787';
const wantId = process.argv[2] || '';
const tailN = Number(process.argv[3] || 12);
const r = await fetch(base + '/api/jobs');
const data = await r.json();
const jobs = Array.isArray(data) ? data : (data.jobs || data.items || []);
const pick = wantId ? jobs.filter((j) => j.id === wantId) : jobs;
console.log('jobCount=', jobs.length);
for (const j of pick.slice(0, 5)) {
  const ev = j.events || [];
  const last = ev[ev.length - 1] || {};
  const lastAt = last.at ? new Date(last.at) : null;
  const minsAgo = lastAt ? Math.round((Date.now() - lastAt.getTime()) / 60000) : null;
  console.log('---');
  console.log('id=', j.id, '| status=', j.status, '| updatedAt=', j.updatedAt, '| 距最近事件(分钟)=', minsAgo);
  console.log('error=', j.error ? String(j.error).slice(0, 200) : '');
  console.log('knownRisks=', (j.knownRisks || []).length, '| agentStopped=', j.agentStopped ? String(j.agentStopped.reason || '').slice(0, 120) : '无');
  const segs = j.segments || [];
  console.log('段数=', segs.length, '| results=', (j.results || []).length, '| 成片=', j.exportPath || j.outputPath || '');
  console.log('阶段状态=', JSON.stringify(Object.fromEntries(Object.entries(j.pipeline?.stages || {}).map(([k, v]) => [k, v.status]))));
  console.log('--- 最近事件 ---');
  for (const e of ev.slice(-tailN)) {
    console.log(`[${e.at}] ${e.type}｜${String(e.message || '').replace(/\n/g, ' / ').slice(0, 220)}`);
  }
}
