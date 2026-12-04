// 流式读取验证（lib/llm.js 的**边收边解析**）：本地 mock SSE 服务器，**不连外网、不碰真实服务**。
//
// 背景（用户实测）：一个请求要跑 2~5 分钟，工作台在这期间一个字都收不到——旧实现是"读完整个响应体
//   才调 parseSse 逐条回调 onStream"的假流式。本脚本证明现在确实是边收边出：
//   ① 多事件每隔 80ms 写一个 → onStream 被多次调用，且**第一个增量明显早于请求结束**；
//   ② anthropic / openai 两种格式的增量与最终结果都正确（含 `: keep-alive` 注释行、JSON 事件被劈成两个 chunk）；
//   ③ 对端无视 stream 直接回 application/json → 不抛错、text 正确、streamed=false（按普通 JSON 回退解析）；
//   ④ 非 2xx 仍按原口径抛错。
//
// 用法：node test/verify_llm_stream.mjs
import "./_fixture.mjs";
import http from "node:http";
import { callLlm, createSseAccumulator } from "../lib/llm.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

async function startServer(handler) {
  const server = http.createServer((req, res) => {
    handler(req, res).catch((error) => {
      console.error(`[mock] 处理器异常：${String(error?.message || error)}`);
      try { res.destroy(); } catch { /* 忽略 */ }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, port, url: `http://127.0.0.1:${port}` };
}

async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

// 按 frames 逐个写，**每隔 intervalMs 写一个**（模拟真实推理端的逐段输出）。
// splitIndex 指定的那一帧从中间劈成两次 write，模拟"一个 JSON 事件被拆到两个 chunk"。
async function writeFrames(res, frames, { intervalMs = 80, splitIndex = -1 } = {}) {
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i];
    if (i === splitIndex) {
      const cut = Math.floor(frame.length / 2);
      res.write(frame.slice(0, cut));
      await sleep(20);
      res.write(frame.slice(cut));
    } else {
      res.write(frame);
    }
    await sleep(intervalMs);
  }
  res.end();
}

function sseHead(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
}

function settingsFor(url, apiFormat) {
  return {
    baseUrl: `${url}/v1`,
    apiFormat,
    model: `mock-${apiFormat}`,
    apiKey: "sk-mock",
    maxTokens: 256,
    timeoutMs: 20000,
    maxConcurrency: 2,
    mainReasoning: true,
    temperature: 0.2,
  };
}

// ═══════════════ ① anthropic SSE：边收边出 + 增量正确 ═══════════════
const ANTHROPIC_DELTAS = [
  { type: "thinking_delta", thinking: "统筹一下：" },
  { type: "thinking_delta", thinking: "先定镜头语言。" },
  { type: "text_delta", text: "第一镜头" },
  { type: "text_delta", text: "：地铁站" },
  { type: "text_delta", text: "，雨夜。" },
  { type: "text_delta", text: "人物入场。" },
  { type: "text_delta", text: "收尾。" },
];
const ANTHROPIC_EXPECT_TEXT = "第一镜头：地铁站，雨夜。人物入场。收尾。";
const ANTHROPIC_EXPECT_REASONING = "统筹一下：先定镜头语言。";

const anthropicFrames = [
  `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_mock", model: "mock-anthropic", usage: { input_tokens: 12 } } })}\n\n`,
  `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: ANTHROPIC_DELTAS[0] })}\n\n`,
  `: keep-alive\n\n`,
  `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: ANTHROPIC_DELTAS[1] })}\n\n`,
  `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: ANTHROPIC_DELTAS[2] })}\n\n`,
  `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: ANTHROPIC_DELTAS[3] })}\n\n`,
  `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: ANTHROPIC_DELTAS[4] })}\n\n`,
  `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: ANTHROPIC_DELTAS[5] })}\n\n`,
  `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: ANTHROPIC_DELTAS[6] })}\n\n`,
  `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } })}\n\n`,
];

// ═══════════════ ② openai SSE（本机 Strata 口径）：reasoning_content + keep-alive ═══════════════
const OPENAI_EXPECT_TEXT = "镜头一：地铁站。镜头二：雨夜。";
const OPENAI_EXPECT_REASONING = "先拆解任务，再写正文";
const openaiFrames = [
  `data: ${JSON.stringify({ id: "chatcmpl-mock", model: "mock-openai", choices: [{ index: 0, delta: { role: "assistant" } }] })}\n\n`,
  `: keep-alive\n\n`,
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "先拆解任务" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning: "，再写正文" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "镜头一" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "：地铁站。" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "镜头二" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "：雨夜。" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 5 } })}\n\n`,
  `data: [DONE]\n\n`,
];

async function main() {
  hr("① anthropic SSE：onStream 边收边出 + 增量/最终结果正确");
  {
    const mock = await startServer(async (req, res) => {
      await readBody(req);
      sseHead(res);
      await writeFrames(res, anthropicFrames, { intervalMs: 80, splitIndex: 4 }); // 第 5 帧（text_delta）劈成两个 chunk
    });
    const deltas = [];
    const t0 = Date.now();
    const out = await callLlm({
      system: "mock",
      messages: [{ role: "user", content: "写一段镜头" }],
      settings: settingsFor(mock.url, "anthropic"),
      maxTokens: 256,
      stream: true,
      onStream: (d) => deltas.push({ at: Date.now() - t0, content: d.content, reasoning: d.reasoning }),
    });
    const total = Date.now() - t0;
    await closeServer(mock.server);

    const receivedText = deltas.map((d) => d.content).join("");
    const receivedReasoning = deltas.map((d) => d.reasoning).join("");
    console.log(`[观测] onStream ${deltas.length} 次；第一个增量 ${deltas[0]?.at} ms；请求总时长 ${total} ms`);
    console.log(`[观测] 增量时间点：${JSON.stringify(deltas.map((d) => d.at))}`);
    check("① onStream 被调用 ≥6 次", deltas.length >= 6, `实际 ${deltas.length} 次`);
    check("① 第一个增量距开始 < 一半总时长（证明不是「读完才回调」）",
      deltas.length > 0 && deltas[0].at * 2 < total, `第一个 ${deltas[0]?.at} ms / 总 ${total} ms`);
    check("① 最后一个增量与结束之间仍有明显间隔（响应确实是一段段到的）",
      deltas.length > 0 && total - deltas[deltas.length - 1].at > 40, `尾部间隔 ${total - (deltas[deltas.length - 1]?.at || 0)} ms`);
    check("① 最终 text＝各增量拼接（JSON 被劈成两个 chunk 也解析正确）",
      out.text === ANTHROPIC_EXPECT_TEXT && receivedText === ANTHROPIC_EXPECT_TEXT,
      JSON.stringify({ final: out.text, received: receivedText }));
    check("① reasoning 正确累积", out.reasoning === ANTHROPIC_EXPECT_REASONING && receivedReasoning === ANTHROPIC_EXPECT_REASONING,
      JSON.stringify({ final: out.reasoning, received: receivedReasoning }));
    check("① finishReason / model / usage 与 SSE 事件一致",
      out.finishReason === "end_turn" && out.model === "mock-anthropic"
      && out.usage?.prompt_tokens === 12 && out.usage?.completion_tokens === 7,
      JSON.stringify({ finishReason: out.finishReason, model: out.model, usage: out.usage }));
    check("① 返回字段口径不变（endpoint / apiFormat / images / elapsedMs）",
      out.endpoint === `${mock.url}/v1/messages` && out.apiFormat === "anthropic"
      && Array.isArray(out.images) && out.images.length === 0 && out.elapsedMs > 0,
      JSON.stringify({ endpoint: out.endpoint, apiFormat: out.apiFormat, images: out.images, elapsedMs: out.elapsedMs }));
  }

  hr("② openai SSE：reasoning_content / reasoning / keep-alive / usage");
  {
    const mock = await startServer(async (req, res) => {
      await readBody(req);
      sseHead(res);
      await writeFrames(res, openaiFrames, { intervalMs: 80, splitIndex: 6 }); // 第 7 帧劈成两个 chunk
    });
    const deltas = [];
    const t0 = Date.now();
    const out = await callLlm({
      system: "mock",
      messages: [{ role: "user", content: "写两个镜头" }],
      settings: settingsFor(mock.url, "openai"),
      maxTokens: 256,
      stream: true,
      onStream: (d) => deltas.push({ at: Date.now() - t0, content: d.content, reasoning: d.reasoning }),
    });
    const total = Date.now() - t0;
    await closeServer(mock.server);

    console.log(`[观测] onStream ${deltas.length} 次；第一个增量 ${deltas[0]?.at} ms；请求总时长 ${total} ms`);
    check("② onStream 被调用 ≥6 次", deltas.length >= 6, `实际 ${deltas.length} 次`);
    check("② 第一个增量距开始 < 一半总时长",
      deltas.length > 0 && deltas[0].at * 2 < total, `第一个 ${deltas[0]?.at} ms / 总 ${total} ms`);
    check("② text＝各增量拼接（含被劈开的 JSON 事件；[DONE] 被忽略）",
      out.text === OPENAI_EXPECT_TEXT, JSON.stringify(out.text));
    check("② reasoning 正确累积（reasoning_content 与 reasoning 两种字段都认）",
      out.reasoning === OPENAI_EXPECT_REASONING, JSON.stringify(out.reasoning));
    check("② finishReason / model / usage 与 SSE 事件一致",
      out.finishReason === "stop" && out.model === "mock-openai"
      && out.usage?.prompt_tokens === 9 && out.usage?.completion_tokens === 5,
      JSON.stringify({ finishReason: out.finishReason, model: out.model, usage: out.usage }));
    check("② endpoint 走 openai 口径", out.endpoint === `${mock.url}/v1/chat/completions`, out.endpoint);
  }

  hr("③ 对端无视 stream、直接回 application/json → 回退解析（streamed=false）");
  {
    const payload = {
      id: "chatcmpl-json",
      model: "mock-json",
      choices: [{ index: 0, message: { role: "assistant", content: "普通 JSON 回答" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 4 },
    };
    const raw = JSON.stringify(payload);
    let sawStreamFlag = null;
    let requestCount = 0;
    const mock = await startServer(async (req, res) => {
      requestCount += 1;
      const body = JSON.parse((await readBody(req)) || "{}");
      sawStreamFlag = body.stream;
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(raw);
    });
    let out = null;
    let error = null;
    const deltas = [];
    try {
      out = await callLlm({
        system: "mock",
        messages: [{ role: "user", content: "回个普通 JSON" }],
        settings: settingsFor(mock.url, "openai"),
        maxTokens: 256,
        stream: true,
        onStream: (d) => deltas.push(d),
      });
    } catch (e) {
      error = e;
    }
    await closeServer(mock.server);

    check("③ 请求确实带了 stream:true（对端自己忽略它）", sawStreamFlag === true, JSON.stringify(sawStreamFlag));
    check("③ 不抛错，text 按普通 JSON 解出", !error && out?.text === "普通 JSON 回答",
      error ? String(error.message) : JSON.stringify(out?.text));
    check("③ 没有任何 SSE 增量回调（没把普通 JSON 当流）", deltas.length === 0, `onStream ${deltas.length} 次`);
    // 直接验增量解析器的 streamed 口径：同一份普通 JSON 里一个 `data:` 行都没有 → false
    const acc = createSseAccumulator(false, null);
    acc.push(raw);
    const accResult = acc.finish();
    check("③ createSseAccumulator 对普通 JSON：streamed=false 且内容为空",
      acc.streamed === false && accResult.text === "" && accResult.reasoning === "",
      JSON.stringify({ streamed: acc.streamed, text: accResult.text }));
    check("③ 走的是同一次响应（没有另发请求）", requestCount === 1, `HTTP 请求 ${requestCount} 次`);
  }

  hr("④ 非 2xx 仍按原口径抛错");
  {
    const mock = await startServer(async (req, res) => {
      await readBody(req);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "mock 上游炸了" } }));
    });
    let error = null;
    const deltas = [];
    try {
      await callLlm({
        system: "mock",
        messages: [{ role: "user", content: "触发 500" }],
        settings: settingsFor(mock.url, "openai"),
        maxTokens: 256,
        stream: true,
        retries: 0,
        onStream: (d) => deltas.push(d),
      });
    } catch (e) {
      error = e;
    }
    await closeServer(mock.server);
    const message = String(error?.message || "");
    check("④ 抛错且文案含「LLM 请求失败（HTTP 500）」", Boolean(error) && /LLM 请求失败（HTTP 500）/.test(message), message);
    check("④ error.statusCode=500 且响应体被截断进文案（≤400 字符）",
      Number(error?.statusCode) === 500 && message.length <= 60 + 400, `${message.length} 字符`);
    check("④ 失败时没有任何增量回调", deltas.length === 0, `onStream ${deltas.length} 次`);
  }

  hr("⑤ 非流式路径（stream:false）保持原样：httpPost + parseBody");
  {
    const payload = {
      id: "chatcmpl-json2",
      model: "mock-json",
      choices: [{ index: 0, message: { role: "assistant", content: "非流式回答" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 6 },
    };
    let sawStreamFlag = null;
    const mock = await startServer(async (req, res) => {
      const body = JSON.parse((await readBody(req)) || "{}");
      sawStreamFlag = body.stream;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
    const out = await callLlm({
      system: "mock",
      messages: [{ role: "user", content: "非流式" }],
      settings: settingsFor(mock.url, "openai"),
      maxTokens: 256,
      stream: false,
    });
    await closeServer(mock.server);
    check("⑤ 请求体不带 stream", sawStreamFlag === undefined, JSON.stringify(sawStreamFlag));
    check("⑤ text 正确解出", out.text === "非流式回答", JSON.stringify(out.text));
  }

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n==================== 结果 ====================`);
  console.log(`=== 流式读取验证：${pass}/${results.length} 通过 ===`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => {
  console.error("验证脚本异常：", error);
  process.exit(1);
});
