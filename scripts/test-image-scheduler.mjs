// 双机并发调度测试：验证 pickImageNode 在本地排队感知下的分流行为
import assert from "node:assert/strict";

const realFetch = globalThis.fetch;
const queueState = new Map(); // baseUrl -> {running: [], pending: []}

function mockNode(baseUrl, running = 0, pending = 0) {
  queueState.set(baseUrl, {
    queue_running: new Array(running),
    queue_pending: new Array(pending),
  });
}

globalThis.fetch = async (url) => {
  for (const [baseUrl, queue] of queueState) {
    if (String(url) === `${baseUrl}/queue`) {
      return {
        ok: true,
        json: async () => queue,
      };
    }
  }
  throw new Error(`unexpected fetch: ${url}`);
};

const { pickImageNode, imageNodeCountFor, resetImageNodeProbeCache } = await import("../server/lib/imageWorkflows.js");
const { withGpuQueue } = await import("../server/lib/gpuQueue.js");

let passed = 0;
const ok = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
};

const PRIMARY = "http://127.0.0.1:8000";
const REMOTE = "http://192.168.1.99:8188";

const settings = {
  imageComfyui: {
    baseUrl: PRIMARY,
    nodes: [{ id: "n2", name: "远程节点", baseUrl: REMOTE, enabled: true, kinds: [] }],
  },
};

console.log("图片节点并发调度");

// 异步用例手动执行；每个用例前清空探测缓存，避免 30s TTL 的缓存让用例间互相污染
const results = [];

// 用例1：两台空闲 → primary
mockNode(PRIMARY);
mockNode(REMOTE);
{
  resetImageNodeProbeCache();
  const node = await pickImageNode(settings, "scene");
  results.push(["两台都空闲时选主图片机", node.baseUrl === PRIMARY]);
}

// 用例2：主图片机组上有本地排队任务 → 分流到远程节点
{
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const task = withGpuQueue("local", async () => {
    await gate;
  }, { label: "占位任务" });
  resetImageNodeProbeCache();
  const node = await pickImageNode(settings, "scene");
  results.push(["主图片机本地排队时分流到远程节点", node.baseUrl === REMOTE]);
  release();
  await task;
}

// 用例3：远程节点组上有本地排队任务 → 选主图片机
{
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const task = withGpuQueue("192.168.1.99", async () => {
    await gate;
  }, { label: "占位任务" });
  resetImageNodeProbeCache();
  const node = await pickImageNode(settings, "scene");
  results.push(["远程节点本地排队时选主图片机", node.baseUrl === PRIMARY]);
  release();
  await task;
}

// 用例4：远程节点 ComfyUI 队列深 2、主图片机空闲 → 选主图片机
{
  mockNode(PRIMARY, 0, 0);
  mockNode(REMOTE, 1, 1);
  resetImageNodeProbeCache();
  const node = await pickImageNode(settings, "scene");
  results.push(["远程 ComfyUI 队列更深时选主图片机", node.baseUrl === PRIMARY]);
}

// 用例5：远程 ComfyUI 空闲、主图片机 ComfyUI 队列深 1 → 选远程
{
  mockNode(PRIMARY, 0, 1);
  mockNode(REMOTE, 0, 0);
  resetImageNodeProbeCache();
  const node = await pickImageNode(settings, "scene");
  results.push(["主图片机 ComfyUI 队列更深时选远程节点", node.baseUrl === REMOTE]);
}

// 用例6：主图片机不可达 → 选远程（即使远程 ComfyUI 队列更深）
{
  mockNode(PRIMARY);
  mockNode(REMOTE, 1, 1);
  queueState.delete(PRIMARY);
  resetImageNodeProbeCache();
  const node = await pickImageNode(settings, "scene");
  results.push(["主图片机不可达时选远程节点", node.baseUrl === REMOTE]);
  mockNode(PRIMARY);
}

for (const [name, cond] of results) {
  if (!cond) {
    console.error(`  ✗ ${name}`);
    process.exitCode = 1;
  } else {
    passed += 1;
    console.log(`  ✓ ${name}`);
  }
}

ok("节点计数：主图片机 + 1 扩展节点 = 2（场景类并发度）", () => {
  assert.equal(imageNodeCountFor(settings, "scene"), 2);
});

ok("节点计数：kinds 过滤后无可用节点时至少为 1（回退主图片机）", () => {
  const s2 = {
    imageComfyui: {
      baseUrl: PRIMARY,
      nodes: [{ id: "n2", name: "仅尾帧", baseUrl: REMOTE, enabled: true, kinds: ["tailFix"] }],
    },
  };
  assert.equal(imageNodeCountFor(s2, "openingFrame"), 1);
});

globalThis.fetch = realFetch;

console.log(passed >= 8 && !process.exitCode ? `\n全部通过：${passed} 项` : "\n存在失败用例");
