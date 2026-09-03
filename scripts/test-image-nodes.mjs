import http from "node:http";
import assert from "node:assert/strict";
import { pickImageNodeUrl, pickImageNode, applyModelReplacements } from "../server/lib/imageWorkflows.js";

function mockComfy(port, running, pending) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === "/queue") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ queue_running: new Array(running), queue_pending: new Array(pending) }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

const deadPort = 48991;
const busyPort = 48992;
const idlePort = 48993;
const busy = await mockComfy(busyPort, 2, 1);
const idle = await mockComfy(idlePort, 0, 0);

const base = {
  imageComfyui: { baseUrl: `http://127.0.0.1:${busyPort}`, nodes: [] },
};

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok  ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

await test("无节点配置时仅返回主地址", async () => {
  const url = await pickImageNodeUrl(base, "character");
  assert.equal(url, `http://127.0.0.1:${busyPort}`);
});

await test("主地址始终参与调度并与节点竞争", async () => {
  const settings = {
    imageComfyui: {
      baseUrl: `http://127.0.0.1:${busyPort}`,
      nodes: [{ id: "n1", name: "空闲机", baseUrl: `http://127.0.0.1:${idlePort}`, enabled: true, kinds: [] }],
    },
  };
  const url = await pickImageNodeUrl(settings, "character");
  assert.equal(url, `http://127.0.0.1:${idlePort}`);
});

await test("kinds 限定的节点只接对应任务，其余任务回主地址", async () => {
  const settings = {
    imageComfyui: {
      baseUrl: `http://127.0.0.1:${busyPort}`,
      nodes: [{ id: "n1", name: "限场景", baseUrl: `http://127.0.0.1:${idlePort}`, enabled: true, kinds: ["scene"] }],
    },
  };
  assert.equal(await pickImageNodeUrl(settings, "scene"), `http://127.0.0.1:${idlePort}`);
  assert.equal(await pickImageNodeUrl(settings, "character"), `http://127.0.0.1:${busyPort}`);
  assert.equal(await pickImageNodeUrl(settings, "openingFrame"), `http://127.0.0.1:${busyPort}`);
});

await test("旧配置的 roleSheet 归一为 character 生效", async () => {
  const settings = {
    imageComfyui: {
      baseUrl: `http://127.0.0.1:${busyPort}`,
      nodes: [{ id: "n1", name: "旧角色表", baseUrl: `http://127.0.0.1:${idlePort}`, enabled: true, kinds: ["roleSheet"] }],
    },
  };
  assert.equal(await pickImageNodeUrl(settings, "character"), `http://127.0.0.1:${idlePort}`);
  assert.equal(await pickImageNodeUrl(settings, "scene"), `http://127.0.0.1:${busyPort}`);
});

await test("禁用节点被排除", async () => {
  const settings = {
    imageComfyui: {
      baseUrl: `http://127.0.0.1:${busyPort}`,
      nodes: [{ id: "n1", name: "停用", baseUrl: `http://127.0.0.1:${idlePort}`, enabled: false, kinds: [] }],
    },
  };
  assert.equal(await pickImageNodeUrl(settings, "character"), `http://127.0.0.1:${busyPort}`);
});

await test("节点全部不可达时回退主地址", async () => {
  const settings = {
    imageComfyui: {
      baseUrl: `http://127.0.0.1:${busyPort}`,
      nodes: [{ id: "n1", name: "离线机", baseUrl: `http://127.0.0.1:${deadPort}`, enabled: true, kinds: [] }],
    },
  };
  assert.equal(await pickImageNodeUrl(settings, "character"), `http://127.0.0.1:${busyPort}`);
});

await test("多节点选队列最浅者", async () => {
  const midPort = 48994;
  const mid = await mockComfy(midPort, 1, 0);
  const settings = {
    imageComfyui: {
      baseUrl: `http://127.0.0.1:${busyPort}`,
      nodes: [
        { id: "n1", name: "中载", baseUrl: `http://127.0.0.1:${midPort}`, enabled: true, kinds: [] },
        { id: "n2", name: "空闲", baseUrl: `http://127.0.0.1:${idlePort}`, enabled: true, kinds: [] },
      ],
    },
  };
  assert.equal(await pickImageNodeUrl(settings, "character"), `http://127.0.0.1:${idlePort}`);
  mid.close();
});

await test("pickImageNode 返回带 modelReplacements 的节点对象", async () => {
  const settings = {
    imageComfyui: {
      baseUrl: `http://127.0.0.1:${busyPort}`,
      nodes: [
        {
          id: "n1",
          name: "本机3080",
          baseUrl: `http://127.0.0.1:${idlePort}`,
          enabled: true,
          kinds: [],
          modelReplacements: { "krea2_turbo_fp8_scaled.safetensors": "krea2_turbo_bf16.safetensors" },
        },
      ],
    },
  };
  const node = await pickImageNode(settings, "character");
  assert.equal(node.baseUrl, `http://127.0.0.1:${idlePort}`);
  assert.equal(node.modelReplacements["krea2_turbo_fp8_scaled.safetensors"], "krea2_turbo_bf16.safetensors");
});

await test("applyModelReplacements 替换加载器里的权重文件名", async () => {
  const workflow = {
    "317": { class_type: "UNETLoader", inputs: { unet_name: "krea2_turbo_fp8_scaled.safetensors", weight_dtype: "default" } },
    "305": { class_type: "CLIPLoader", inputs: { clip_name: "qwen3vl_4b_bf16.safetensors", type: "krea2" } },
    "411": { class_type: "LoraLoaderModelOnly", inputs: { lora_name: "krea2-Cc-天魔-身材.safetensors", strength_model: 1 } },
  };
  applyModelReplacements(workflow, { "krea2_turbo_fp8_scaled.safetensors": "krea2_turbo_bf16.safetensors" });
  assert.equal(workflow["317"].inputs.unet_name, "krea2_turbo_bf16.safetensors");
  assert.equal(workflow["305"].inputs.clip_name, "qwen3vl_4b_bf16.safetensors");
  assert.equal(workflow["411"].inputs.lora_name, "krea2-Cc-天魔-身材.safetensors");
});

await test("applyModelReplacements 空/无配置时不改动工作流", async () => {
  const workflow = {
    "317": { class_type: "UNETLoader", inputs: { unet_name: "krea2_turbo_fp8_scaled.safetensors" } },
  };
  applyModelReplacements(workflow, undefined);
  assert.equal(workflow["317"].inputs.unet_name, "krea2_turbo_fp8_scaled.safetensors");
  applyModelReplacements(workflow, {});
  assert.equal(workflow["317"].inputs.unet_name, "krea2_turbo_fp8_scaled.safetensors");
});

busy.close();
idle.close();
console.log(`\n${passed} 项通过`);
