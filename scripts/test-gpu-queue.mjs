import { gpuGroupForUrl, withGpuQueue, gpuQueueStats } from "../server/lib/gpuQueue.js";

let pass = true;
const check = (name, cond) => {
  console.log(cond ? `PASS ${name}` : `FAIL ${name}`);
  if (!cond) pass = false;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

check("local url → local group", gpuGroupForUrl("http://127.0.0.1:8188") === "local");
check("localhost → local group", gpuGroupForUrl("http://localhost:8000") === "local");
check("empty url → local group", gpuGroupForUrl("") === "local");
check("host preserved", gpuGroupForUrl("http://100.122.43.2:8188") === "100.122.43.2");
check("hostname lowercase", gpuGroupForUrl("http://MyPC:8188") === "mypc");

const order = [];
const queuedEvents = [];

const t1 = withGpuQueue("local", async () => {
  await sleep(80);
  order.push("a");
  return "A";
}, { label: "a", onQueued: () => queuedEvents.push("a-wait") });

const t2 = withGpuQueue("local", async () => {
  order.push("b");
  throw new Error("boom");
}, { label: "b", onQueued: () => queuedEvents.push("b-wait") });

const t3 = withGpuQueue("local", async () => {
  await sleep(10);
  order.push("c");
  return "C";
}, { label: "c", onQueued: () => queuedEvents.push("c-wait") });

const t4 = withGpuQueue("other-pc", async () => {
  order.push("d");
  return "D";
}, { label: "d" });

check("first task runs immediately (no queued event)", !queuedEvents.includes("a-wait"));
check("waiting tasks emit queued events", queuedEvents.includes("b-wait") && queuedEvents.includes("c-wait"));
check("different group runs concurrently", (await t4) === "D" && order[0] === "d");
check("result propagates", (await t1) === "A");
let boom = null;
try { await t2; } catch (e) { boom = e.message; }
check("error propagates", boom === "boom");
check("chain survives prior failure", (await t3) === "C");
check("FIFO order in same group", order.indexOf("a") < order.indexOf("b") && order.indexOf("b") < order.indexOf("c"));
await sleep(5);
check("stats empty after drain", gpuQueueStats().length === 0);

const statsDuring = [];
const p1 = withGpuQueue("local", () => sleep(60), { label: "video" });
const p2 = withGpuQueue("local", () => sleep(10), { label: "image" });
await sleep(20);
statsDuring.push(JSON.stringify(gpuQueueStats()));
await Promise.allSettled([p1, p2]);
check("stats show running + queued", statsDuring[0] === JSON.stringify([{ group: "local", running: "video", queued: ["image"] }]));

console.log(pass ? "ALL PASS" : "FAILED");
process.exit(pass ? 0 : 1);
