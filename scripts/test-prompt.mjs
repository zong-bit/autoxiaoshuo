// 最小 POST /prompt 测试，判定服务端是否可提交
import { ComfyClient } from "../server/lib/comfy.js";
const base = "http://127.0.0.1:8188";
const client = new ComfyClient(base);
// 极小工作流：LoadImage + PreviewImage 也需要输入文件，太麻烦；用 EmptyLatentImage(64x64x4)
const workflow = {
  "1": { class_type: "EmptyLatentImage", inputs: { width: 64, height: 64, batch_size: 1 } },
  "2": { class_type: "PreviewImage", inputs: { images: ["1", 0] }, _meta: {} },
};
const t0 = Date.now();
try {
  const id = await client.submit(workflow);
  console.log(`submit OK pid=${id} in ${Date.now() - t0}ms`);
  const h = await client.waitForHistory(id, { timeoutMs: 30000 });
  console.log(`done status=${h.status.status_str}`);
} catch (e) {
  console.log(`FAIL after ${Date.now() - t0}ms: ${e.message.split("\n")[0]}`);
}