import { ComfyClient } from "../server/lib/comfy.js";
import { requiredVideoModels } from "../server/lib/workflow.js";

const required = await requiredVideoModels({});
const client = new ComfyClient("http://100.122.43.2:8188");
const check = await client.checkVideoModels(required);
console.log("ok:", check.ok);
console.log("missing:", check.missing);
console.log("unet pool size:", check.pools.unet.length);
console.log("lora pool size:", check.pools.lora.length);
