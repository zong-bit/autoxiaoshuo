# Auto 小书 H3 剧情工作台 · Code Wiki

> 本文件是项目的结构化代码百科，覆盖整体架构、模块职责、关键类与函数、依赖关系与运行方式。
> 配套阅读：[README.md](../README.md)（功能说明）、[交接说明_2026-09-11.md](交接说明_2026-09-11.md)（流水线改造细节）。

---

## 1. 项目概述

**Auto 小书**（`minimax-h3-autoxiaoshuo`）是一套把小说/剧本自动转成连续剧情短片的桌面工作台。核心链路：

```
小说原文 → 多 Agent 流水线（分段/选角/场景/转场/声音/提示词…）
       → 注册表交接 + 验收门
       → ComfyUI 视频渲染（MiniMax H3 融合模型）
       → 画面校验（vLLM 视觉）→ 尾帧修复 → 连续成片
```

技术栈：

| 层 | 技术 |
|---|---|
| 后端 | Node.js (ESM) + Express，端口 `8787` |
| 前端（主） | Flutter Windows 桌面客户端（`client_flutter/`） |
| 前端（冻结） | React + Vite（`src/`，保留不再迭代） |
| 桌面壳 | Tauri 2（`src-tauri/`） |
| AI 推理 | LLM（OpenAI 兼容 / Anthropic Messages 格式）+ ComfyUI（视频/生图/TRELLIS 3D） |
| 图像处理 | sharp |
| 3D | Three.js（React 版）、TRELLIS.2 神经重建、Blender 无头骨骼绑定 |

---

## 2. 整体架构

```
┌─────────────────────────── 4080（主工作站） ───────────────────────────┐
│  Flutter 客户端  ←HTTP/SSE→  server/index.js (:8787)                    │
│                                  ├─ LLM 客户端（vLLM / 云端）            │
│                                  ├─ 视频 ComfyUI (:8188 + 并发节点)      │
│                                  ├─ 生图 ComfyUI (:8000)                 │
│                                  └─ TRELLIS 客户端 ──Tailscale──┐        │
│  共享盘 W:\autoxiaoshuo（代码 + data/）                           │        │
└───────────────────────────────────────────────────────────────────┼────────┘
                                                                    ↓
┌─────────────────────────── 3080Ti（TRELLIS 专用） ──────────────────────┐
│  TRELLIS ComfyUI (:8288)：TRELLIS.2-4B 单图→场景白膜 / 四视图→人物白膜    │
└──────────────────────────────────────────────────────────────────────────┘
```

**关键约束**：工作台只在 4080 跑单实例；3080Ti 只跑 TRELLIS ComfyUI，绝不跑工作台（会从共享 `jobs` 目录抢跑任务）。

---

## 3. 目录结构

```
autoxiaoshuo/
├─ server/                      # 后端（Express :8787）
│  ├─ index.js                  # 入口：路由 / 静态服务 / SSE / 鉴权
│  ├─ lib/
│  │  ├─ jobs.js                # JobManager 接线（方法 mixin 自 ./job/）
│  │  ├─ agent.js               # 总控 Agent（总导演）
│  │  ├─ llm.js                 # LLM 客户端 + 全局并发闸门
│  │  ├─ comfy.js               # ComfyUI 客户端
│  │  ├─ settings.js            # 设置 / 数据目录常量
│  │  ├─ trellis.js             # TRELLIS.2 3D 资产管线
│  │  ├─ visualBible.js         # 风格圣经统一渲染
│  │  ├─ blocking.js            # 位置图 / 站位布局
│  │  ├─ positionImage.js       # 位置图合成
│  │  ├─ agents/                # 各创作 Agent 实现
│  │  ├─ job/                   # JobManager 域方法（按职责拆分）
│  │  ├─ pipeline/              # 流水线基础设施
│  │  └─ registries/            # 注册表 Schema / 落盘 / 迁移
│  ├─ prompts/agents/           # 各 Agent 静态 system 提示词（字节级不变）
│  └─ templates/                # ComfyUI 工作流 JSON 模板
├─ client_flutter/              # Flutter 桌面客户端（主前端）
│  └─ lib/
│     ├─ core/                  # api / sse / state / tokens
│     └─ panels/                # 各功能面板 + pipeline/ DAG
├─ src/                         # React Web 前端（冻结）
├─ src-tauri/                   # Tauri 桌面壳
├─ shared/                      # 前后端共享（sceneImport / layoutProjection / characterActions / cameraFit）
├─ scripts/                     # 独立工具脚本（Node/Python）
├─ docs/                        # 文档与参考资料
└─ data/                        # 运行时数据（gitignore）
```

---

## 4. 服务端核心模块

### 4.1 入口：`server/index.js`

Express 应用，职责：

- **路由注册**：`/api/*` REST 接口 + `/api/jobs/:id/events` SSE 事件流。
- **静态服务**：`/media` 映射 `data/` 目录；非 API 请求回退到 React 构建产物（`dist/`）。
- **鉴权**：`settings.access.adminKey` 非空时，写操作需 `X-Admin-Key` 头匹配；GET/健康检查放行。
- **请求体**：`express.json({ limit: "12mb" })`，支持大提示词。

核心单例：

```js
const manager = new JobManager();   // 任务管理器（全进程唯一）
const PORT = Number(process.env.PORT || 8787);
```

主要 API 分组（共约 70+ 路由）：

| 分组 | 路径前缀 | 职责 |
|---|---|---|
| 设置 | `/api/settings` | 读写设置、设置档（profile） |
| 资产 | `/api/images`, `/api/audio` | 参考图 / 音色库增删改 |
| 分段 | `/api/segment`, `/api/expand`, `/api/logic-check` | 分段 / 扩写 / 逻辑机位检测 |
| 任务 | `/api/jobs` | 创建 / 列表 / 启动 / 取消 / 删除 / SSE |
| 流水线 | `/api/jobs/:id/pipeline`, `/api/registry` | DAG 状态 / 注册表读写 / 验收放行 |
| 生图 | `/api/image-workflow`, `/api/scene-prompt` | 角色表 / 场景图 / 尾帧修复 |
| 3D | `/api/trellis/*`, `/api/scene/import` | TRELLIS 白膜 / img2scene 房间骨架 |
| 总控 | `/api/agent/*` | 总控对话 / 指令 / 求助 |

### 4.2 任务管理器：`JobManager`（`server/lib/jobs.js` + `server/lib/job/*.js`）

`jobs.js` 本身只做**接线**——`JobManager` 类只有构造函数，所有业务方法通过 `Object.assign(JobManager.prototype, ...)` 从 `./job/*.js` mixin 进来。这样每个域文件不超过 500 行，而所有 `this.xxx` 调用点零改动。

**核心字段**：

```js
class JobManager {
  constructor() {
    this.jobs = new Map();   // jobId → job 对象
    this.chain = Promise.resolve();  // 任务串行队列
  }
}
```

**域方法拆分**（`server/lib/job/`）：

| 文件 | 职责 |
|---|---|
| `lifecycle.js` | 创建 / 持久化 / 恢复 / 取消任务；`PERSIST_FIELDS` 白名单 |
| `events.js` | `addEvent` 事件 + SSE 推送、`emitEphemeral` 瞬态事件、`subscribe` |
| `registryApi.js` | 注册表读写 API（REST 层） |
| `orchestration.js` | `runNow` 任务主调度入口、LLM 用量统计 |
| `orchestrationPrep.js` | 准备阶段：分段/台词归属/导演细化/A0–A7/并发批次 `runStageBatch` |
| `chainLoop.js` | 单条场景链渲染主循环 `runChainBody`（极速验证 / 正片并发 / 回退） |
| `chainValidation.js` | 过程校验 + 尾帧校验（vLLM 视觉） |
| `handoff.js` | 交接验收门执行器（打回重做 / 缺陷清单） |
| `stageGateRunner.js` | `_runAgentStage` 带验收门的阶段运行器 |
| `stageGates.js` | 各环节验收标准配置表 |
| `segmentationMethods.js` | 分段实现（含 A1 骨架 / A11 场记定界 / A8 分段） |
| `dialogueAttribution.js` | A12 台词归属 |
| `enrichSegments.js` | A13 导演细化 |
| `sceneImages.js` | P1 场景图补全 |
| `assets.js` | P2 缺失资产出图 |
| `positionSynth.js` / `positionGates.js` | P4 开场帧·位置图合成与确认门 |
| `openingFrame.js` | 开场帧逻辑 |
| `segmentRender.js` / `renderInject.js` | 单段渲染组装 + 提示词注入 |
| `tailRepair.js` | P7 尾帧修复 |
| `transitionBridge.js` | P3 转场落地·过渡图 |
| `scenePrompt.js` / `scenePromptGenerate.js` | 场景底图提示词 |
| `whiteMembrane.js` | 白膜确认门 |
| `relationMemory.js` | 图片记忆（人物站位锚点） |
| `cameraHelpers.js` | 机位辅助 |
| `chainPosition.js` | 链内位置图 |
| `io.js` | 任务 I/O 辅助 |
| `comfy.js` | 任务内 ComfyUI 辅助（等待重连等） |
| `dialogue.js` | 台词字段同步 |

**持久化铁律**：`persistJob` 只写 `PERSIST_FIELDS` 白名单字段到 `data/jobs/<id>/job.json`；`schedulePersist` 做 3s 防抖；事件保留最近 300 条。注册表走 `registries/store.js` 双写（文件 + `job.registries` 快照）。

### 4.3 流水线编排器：`server/lib/pipeline/orchestrator.js`

轻量自研编排器（不引入 LangGraph/CrewAI），约 120 行。

**核心函数 `runPipeline({ job, stages, ctx, emit, signal })`**：

- 输入 `stages`：`[{ id, title, dependsOn, maxAttempts, needsReview, run, fallback }]`
- 流程：
  1. `ensureStageState` 初始化/恢复阶段状态表（`job.pipeline.stages`），服务重启时 `running` 重置为 `pending`。
  2. 循环找出**所有依赖已就绪**的 `pending` 阶段，**一批并行**跑（`Promise.all`）。
  3. 每阶段经 `runStageWithRetry` 重试（`pipeline/retry.js`），支持 `fallback` 降级。
  4. 任一依赖失败 → 下游标 `skipped`；`needsReview` 阶段 → `needs_review` 暂停等人工放行。
  5. 返回 `{ summary, waitingReview, aborted }`。

**阶段状态**（`pipeline/events.js`）：

```js
pending | running | done | failed | degraded | skipped | needs_review
```

**人工放行**：`approveStage(job, stageId)` 把 `needs_review` 标回 `done`。

**DAG 视图**：`pipelineView(stages, job)` 供前端 `/api/jobs/:id/pipeline` 消费。

### 4.4 Agent 框架：`server/lib/agents/base.js`

所有专职 Agent 共用的执行纪律，固化两条铁律：

1. **缓存铁律**：`system` 提示词是 `server/prompts/agents/<name>.txt` 静态文件，进程内 `Map` 缓存、字节级不变；动态素材（注册表/原文/计数）一律拼进 `user` 尾部。
2. **契约铁律**：输出必须是指定注册表 kind 的合法 JSON，经 `schema.js` 归一化；解析失败带反馈重试。

**核心函数**：

| 函数 | 说明 |
|---|---|
| `loadAgentSystem(name)` | 读静态 system 提示词并缓存 |
| `runAgent({ name, user, settings, registryKind, validate, maxTokens, signal, images })` | 执行一次 Agent 调用，返回 `{ ok, data, error }`；瞬时错误（409/busy/超时）退避 3s→6s |
| `registryBlock(title, data)` | 把注册表渲染成 user 尾部素材块 |

`repairAttempts = 2`：最多 3 次尝试，每次把上次错误拼进 `feedback` 让模型修正。

### 4.5 Agent 清单（`server/lib/agents/`）

| 文件 | 阶段 | 产出注册表 | 职责 |
|---|---|---|---|
| `style.js` | A0 风格指导 | `visualBible` | 全片总视觉设计（色调/色彩板/光照/材质/角色造型/各地点氛围），失败不降级 |
| `skeleton.js` | A1 故事分析 | `narrativeSkeleton` | 叙事骨架（章节/地点/角色/节拍） |
| `segment.js` | A8 分段 | —（写 `job.segments`） | 按电影节奏切段 |
| `sceneBoundary.js` | A11 场记定界 | — | 输出各场景起始句编号，代码归一化为无缝区间 |
| `castParse.js` | —（A2 内部） | —（写 `job.cast`） | 模型直读角色表原文为结构化 cast |
| `characters.js` | A2 选角 | `characterRegistry` | 角色注册表（外貌/服装/年龄/身高/声线/voiceOnly） |
| `props.js` | A3 道具 | `propRegistry` | 道具注册表（含 recurring 标记） |
| `scenes.js` | A4 场景 | `sceneRegistry` | 场景注册表（空间/光照/材质/底图提示词） |
| `transitions.js` | A6 转场 | `transitionRegistry` | 转场手法（10 种 + 硬切）+ 衔接理由 |
| `sound.js` | A7 声音 | `soundRegistry` | 段级声线绑定 + soundscape 分层 |
| `script.js` | A5 编剧 | `scriptRegistry` | 标准格式剧本（结构化 scenes 为单一事实源） |
| `imagePrompts.js` | A9 图片提示词 | — | 生图提示词清单 |
| `videoPrompts.js` | A10 视频提示词 | — | H3 视频提示词（首帧静态 + 运动描述分离） |
| `validators.js` | — | — | 各阶段输出校验器 |

### 4.6 注册表系统（`server/lib/registries/`）

**设计原则**：每类信息有唯一权威数据结构，下游 Agent 只读注册表、不重新发明。

**八类注册表**（`schema.js` `REGISTRY_KINDS`）：

1. `visualBible` — 风格圣经
2. `narrativeSkeleton` — 叙事骨架
3. `characterRegistry` — 角色注册表
4. `propRegistry` — 道具注册表
5. `sceneRegistry` — 场景注册表
6. `transitionRegistry` — 转场注册表
7. `soundRegistry` — 声音注册表
8. `scriptRegistry` — 标准剧本

**`schema.js`**：每个 kind 有 `normalizeXxx(raw)` 归一化函数——宽松接收（LLM 字段常有出入）+ 严格输出（丢非法条目、补必填、字符串裁剪）。`normalizeRegistry(kind, data)` 统一入口；`touchRegistry` 盖时间戳。

**`store.js`**：双写铁律——任何写操作同时落盘 `data/jobs/<id>/registries/<kind>.json` 与 `job.registries` 快照。`syncRegistriesFromDisk` 在决策前以文件为准同步快照。

**`migrate.js`**：旧任务兜底推导（从 `job.segments` / `job.images` 反推注册表）。

### 4.7 LLM 客户端：`server/lib/llm.js`

- **双格式支持**：`apiFormat: "openai"`（`/chat/completions`）或 `"anthropic"`（`/v1/messages`）。Anthropic 格式下 `thinking.budget_tokens` 控制思考预算（默认 20000，不给会思考爆掉正文）。
- **全局并发闸门**：`settings.llm.maxConcurrency`（默认 2）经 `lane` 对所有 LLM 调用排队，保留"不同模型不混跑"语义。
- **取消信号**：`withLlmAbort(controller, task)` 用 `AsyncLocalStorage` 注入 AbortController，前端断开即中断在途请求。
- **流式输出**：`withLlmStream({ stage, title, emit }, fn)` 让 Agent 阶段的正文/思考增量经 SSE 推前端。
- **视觉模型**：图片统一压到 960px 最长边再 base64；`MAX_VISION_IMAGES = 20`。
- **JSON 解析**：`extractJson` 从模型输出中提取并修复 JSON（补引号、修语法）。
- **`chatJson`**：核心调用函数，处理 system/user、图片、思考开关、token 上限取 `max(Agent值, 全局值)`。

### 4.8 ComfyUI 客户端：`server/lib/comfy.js`

`ComfyClient` 类封装：

- `requestJson` / `uploadImage` / `submitPrompt` / `pollHistory` / `downloadOutput`
- 节点类型缓存（`availableNodeTypesCache`，TTL 5min）
- 输出文件收集（`collectOutputFiles`，兼容 images/gifs/videos/audio）
- 视频渲染走 `templates/minimax_h3_hybrid.json`，生图走 `image_role_sheet.json` / `image_scene.json` / `image_tail_fix.json`

### 4.9 总控 Agent：`server/lib/agent.js`

任务级长上下文助手（**总导演**），默认惰性激活（零 token）。

- **激活**：用户主动对话 / 两个卡壳点（位置图连做不过 / 极速验证反复不过）自动求助。
- **权限边界**：`directives` 只作用于作品内容（H3 提示词/剧本/分段/布局/校验方向），注入 `globalNotes` 槽位；系统规则问题只写 `systemNotes` 报告，不自动改。
- **上下文管理**：滚动摘要（超 `dialogueRetention` 轮压缩）+ 最近 N 轮原文 + 资产目录（短 ID 盲选 → 两轮制自主读图）。
- **卡壳动作**：`adjustLayout` / `relax` / `promptFix` / `degrade` / `none`；无解即停（`agentStopForUnsolved`，前端播警报音）。
- **求助永不阻塞**：未配置/超时/网络失败一律返回 null，流水线走原逻辑。

### 4.10 其他重要模块

| 模块 | 职责 |
|---|---|
| `visualBible.js` | `visualBibleBlock()` 把风格圣经渲染成统一文本块，下游各处引用同一份 |
| `blocking.js` | 位置图布局归一化 / 指纹 / 渲染标注底图 |
| `positionImage.js` | 位置图合成（H3 抽帧 + 人物站位） |
| `gpuQueue.js` | GPU 队列统计（验证节点 vs 正片节点调度） |
| `handoffReview.js` | `defectsToFeedback` 缺陷清单转反馈文本 |
| `logicCheck.js` | 8 秒容量检测 / 逻辑机位检测 |
| `scriptAudit.js` | 剧本预审 |
| `expansion.js` | 分段扩写 |
| `trellis.js` | TRELLIS.2 场景/人物白膜 + 缓存 + 骨骼绑定 |
| `imageWorkflows.js` | 生图工作流调度 |
| `workflow.js` | 视频工作流模板加载 + 模型清单校验 |

---

## 5. 多 Agent 流水线

### 5.1 编号规范

**创作用 A 系列、工序用 P 系列**：

- **A#** = 有"职位"的创作 Agent：A0 风格指导、A1 故事分析、A2 选角、A3 道具、A4 场景、A5 编剧、A6 转场、A7 声音、A8 分段、A9 图片提示词、A10 视频提示词
- **整理工作**：A11 场记定界、A12 台词归属、A13 导演细化
- **P#** = 程序化制作工序：P1 场景图补全、P2 缺失资产出图、P3 转场落地·过渡图、P4 开场帧·位置图、P5 视频渲染、P6 画面校验、P7 正片渲染·尾帧修复、P8 全链路终检
- 「开拍前会签（导演）」是总负责，不编号

### 5.2 执行顺序（含并发批次）

```
A8 分段（内含 A1 骨架、A11 场记）
  → A12 台词归属 → A13 导演细化
  → A0 风格锚定
  → 批1：A2 角色注册 ‖ A3 道具注册
  → 批2：A4 场景设计 ‖ A9 图片提示词
  → 批3：A6 转场 ‖ A5 剧本 ‖ A7 声音 ‖ P2 缺失资产出图
  → P8 全链路终检
  → P1 场景图补全 → P3 转场落地 → 开拍前会签 → P4 开场帧·位置图
  → P5 视频渲染 → P6 画面校验 → P7 正片渲染·尾帧修复
```

**并发批次**由 `runStageBatch()` 执行：同批阶段数据互不依赖，并发跑满 LLM 并发额度（默认 2）。任一阶段失败/取消 → 掐断同批在飞请求。

### 5.3 验收门与打回

- 配置：`server/lib/job/stageGates.js`
- 执行器：`stageGateRunner.js` 的 `_runGatedAgentStage()`
- 已挂门：A0、A2、A3、A4、A7、A9、A8 分段、开拍前会签
- **打回带缺陷清单**：`defects` 转反馈文本拼进重跑 prompt
- **A8 局部重切**：按骨架地点名锚，只重切被点名场景的批次

### 5.4 阶段标题双写铁律

画布节点名在 `client_flutter/lib/panels/pipeline/stage_meta.dart`，后端日志标题在 `orchestrationPrep.js` / `orchestration.js` / `chainLoop.js` / `segmentationMethods.js`，**改一处必须同步另一处**。`dependsOn` 必须与代码真实读取的注册表一致。

---

## 6. Flutter 桌面客户端（`client_flutter/`）

**主前端**（React 版已冻结）。Windows 桌面应用，编译产物 `build/windows/x64/runner/Release/xiaoshuo_client.exe`。

### 6.1 核心结构

```
lib/
├─ main.dart              # 入口：直连后端（忽略代理）、错误兜底、主题
├─ workbench.dart         # 主界面：网格布局 + 视频播放 + 面板切换
├─ settings_panel.dart    # 设置面板
├─ core/
│  ├─ api.dart            # ApiClient：HTTP + X-Admin-Key + 自动补 http://
│  ├─ sse.dart            # SSE 事件流订阅
│  ├─ state.dart          # AppState：全局状态（ChangeNotifier）
│  └─ tokens.dart         # 主题色板 / 设计令牌
└─ panels/
   ├─ reference_panel.dart       # 参考图 / 音色库
   ├─ story_panel.dart           # 小说 / 剧本 / 全局说明
   ├─ segments_panel.dart        # 分段卡（横向单排、可拖拽、时间线）
   ├─ run_panel.dart             # 连续生成 / 运行日志
   ├─ generated_media_panel.dart # 成片播放
   ├─ position_confirm_overlay.dart
   └─ pipeline/                  # 多 Agent 流水线 DAG
      ├─ stage_meta.dart         # 阶段蓝图（A0-A10/P1-P8 + 组织架构）
      ├─ pipeline_panel.dart     # DAG 画布
      ├─ pipeline_dag.dart       # 节点/连线渲染
      └─ registry_browser.dart   # 注册表浏览
```

### 6.2 关键设计

- **`AppState`**（`core/state.dart`）：`ChangeNotifier` 单例，持有 job、settings、images、SSE 流；`bootstrap()` 初始化连接。
- **`ServerConfig.normalizeBase`**：自动补 `http://` 协议头（用户填不带协议的地址时双向补）。
- **`_DirectHttpOverrides`**：强制 `DIRECT` 代理，避免机器上残留代理软件导致连接 127.0.0.1 失败。
- **视频播放**：`media_kit`（libmpv 内核），支持自动连播下一段。
- **流水线 DAG**：组织架构式布局（`level` 层级 + `parent` 汇报关系），运行中节点外圈流动彩虹、入边流光，选中节点高亮相关连线。
- **拖拽铁律**：拖动期间只改 `ValueNotifier` + 自定义布局重绘，不 `setState` 整树，保证零卡顿。

### 6.3 依赖

```yaml
http: ^1.2.2              # 后端通信
shared_preferences: ^2.3.2 # 本地偏好
media_kit: ^1.1.10        # 视频播放
file_picker: ^8.1.2       # 文件选择
url_launcher: ^6.3.0      # 打开浏览器/文件夹
```

---

## 7. React Web 前端（`src/`，已冻结）

保留但不再迭代。主要组件：

| 组件 | 职责 |
|---|---|
| `App.jsx` | 主布局 |
| `StoryPanel.jsx` | 小说/剧本输入 |
| `SegmentsPanel.jsx` | 分段卡 |
| `RunPanel.jsx` | 连续生成 + 日志 |
| `ReferencePanel.jsx` | 参考图库 |
| `AgentPanel.jsx` | 总控 Agent 对话 |
| `Block3DEditor.jsx` | 3D 站位编辑器（白膜确认门） |
| `Model3DViewerModal.jsx` | GLB 3D 查看 |
| `PositionConfirmModal.jsx` | 位置图确认门 |
| `WhiteMembraneConfirmModal.jsx` | 白膜确认门 |
| `three/sceneBuilder.js` | Three.js 场景/人偶构建 |
| `three/cameraAnim.js` | 相机动画 |

---

## 8. 共享模块（`shared/`）

前后端共用，避免逻辑分叉：

| 文件 | 职责 |
|---|---|
| `characterActions.js` | 46 个角色动作元数据（name 必须与绑定 GLB clip 名一致），LLM 选动作 + 3D 编辑器播放共用 |
| `layoutProjection.js` | 3D 世界坐标 → 2D floor 百分比投影 |
| `sceneImport.js` | img2scene 米制坐标归一化到 10×10 虚拟地板 |
| `cameraFit.js` | 相机拟合 |

---

## 9. 脚本工具（`scripts/`）

独立工具脚本（Node/Python），不进主流程但被模块调用：

| 脚本 | 用途 |
|---|---|
| `run-trellis-scene.mjs` | 场景单图 → TRELLIS 白膜 + 烘焙贴图 GLB |
| `run-trellis-character.mjs` | 人物四视图 → TRELLIS 多视图重建 |
| `rig-character.mjs` + `auto-rig-character.py` | 静态 GLB → Blender 无头权重转移 → 带骨骼+46动作 GLB |
| `split-role-sheet.py` | 角色表多视图自动切割四视图 |
| `make-square-inputs.py` | edge-replicate 补边成正方形（TRELLIS 输入要求） |
| `grounding-server.py` | Florence-2 + SAM 语义裁剪（:8189） |
| `img2scene/img2scene.py` | 环境图 → 房间骨架 + 白模 OBJ + report.json |
| `start-workbench.ps1` / `stop-workbench.ps1` | 工作台启停 |

---

## 10. 数据与持久化

所有运行时数据在 `data/`（gitignore）：

| 路径 | 内容 |
|---|---|
| `data/settings.json` | 全局设置 |
| `data/images.json` | 参考图元数据 |
| `data/uploads/` | 上传图片 / 音色 |
| `data/jobs/<id>/job.json` | 任务快照 |
| `data/jobs/<id>/registries/*.json` | 八类注册表 |
| `data/jobs/<id>/videos/` `frames/` | 生成视频与尾帧 |
| `data/generated/character/` `scene/` `tailFix/` | 自动生图 |
| `data/generated/trellis_scene/` `trellis_character/` `trellis_rig/` | TRELLIS 3D 资产 |
| `data/generated/img2scene/` | img2scene 白模 |
| `data/asset_sets/` | 资产集 |
| `data/projects.json` | 剧本分段项目 |
| `data/logs/llm_raw.log` | LLM 原始输出 |

---

## 11. 运行方式

### 11.1 日常使用（桌面客户端）

1. **起后端**：双击 `启动工作台.bat`（启动 `server/index.js :8787`）
2. **起客户端**：双击 `启动客户端.bat`（拉起已编译的 Flutter exe）
3. 首次需编译：`cd client_flutter && flutter build windows --release`

### 11.2 开发模式

```bash
npm install
npm run dev    # 同时启动 server (--watch) + vite web
# 前端：http://127.0.0.1:5173
# 后端：http://127.0.0.1:8787
```

### 11.3 生产模式

```bash
npm run build   # vite 构建 React 前端到 dist/
npm start       # node server/index.js（同时服务 dist/）
# 打开 http://127.0.0.1:8787
```

### 11.4 ComfyUI 依赖

- **视频节点**：需加载 `minimax-h3-hybrid-cond` 自定义节点（修复 H3 首帧关键帧 + 参考图并存的 latent 覆盖问题）
- **TRELLIS 节点**：3080Ti 需安装 ComfyUI-Trellis2 + TRELLIS.2-4B (FP8)，`--listen 0.0.0.0:8288`
- 模型清单见 `模型清单.md`

---

## 12. 关键设计原则与铁律

| 铁律 | 说明 |
|---|---|
| **system 静态前缀** | 总控 Agent 与压缩调用的 system prompt 字节级静态；动态素材一律放 user 尾部 |
| **生成/质检模型分离** | 生成走主模型，质检走逻辑审查模型，两者必须分开设置 |
| **LLM 并发上限** | `settings.llm.maxConcurrency` 默认 2，由 `llm.js` 的 lane 全局生效 |
| **注册表双写** | 任何注册表写操作同步落盘文件 + `job.registries` 快照 |
| **角色表模型直读** | 废弃正则解析，由 `castParse` Agent 直读；失败不阻断 |
| **cast/castText 落盘** | `PERSIST_FIELDS` 含 cast/castText，否则任务重启后声线/身高丢失 |
| **分段卡拖拽零渲染** | mousemove 用 `style.setProperty` 改 CSS 变量，松手才 setState |
| **Agent 调用必传 signal** | 逐段/循环式 LLM 调用必须传 signal，否则停止按钮失效 |
| **取消闸门** | `_runAgentStage` 入口检查取消，取消时阶段直接标 skipped |
| **小说不重复喂入** | 无"正文开始"标记行时 `notes` 置空，避免整篇小说同时当全局说明和正文 |
| **首尾帧锁定** | 上一段尾帧作本段 0 秒精确关键帧，不是普通参考图 |
| **字段优先级** | 用户手填信息（声线/服装）排在注册表/LLM 值之前 |

---

## 13. 依赖关系图

```
index.js
  └─ JobManager (jobs.js)
       ├─ job/lifecycle.js ── registries/store.js ── registries/schema.js
       ├─ job/orchestration.js ── job/orchestrationPrep.js ── agents/*
       │                                    └─ pipeline/orchestrator.js ── pipeline/retry.js
       │                                         └─ pipeline/events.js
       ├─ job/chainLoop.js ── comfy.js ── workflow.js (templates/*.json)
       │                  └─ job/chainValidation.js ── llm.js (视觉)
       ├─ job/segmentationMethods.js ── agents/{segment,skeleton,sceneBoundary}.js
       └─ job/handoff.js ── stageGateRunner.js ── stageGates.js

agents/base.js ── llm.js
             └─ prompts/agents/*.txt (静态 system)
             └─ registries/schema.js (输出归一化)

agent.js (总控) ── llm.js (独立云端入口)
              └─ registries/store.js

llm.js ── settings.js
comfy.js ── png.js
trellis.js ── comfy.js (TRELLIS ComfyUI)

client_flutter/
  └─ core/{api,sse,state}.dart ── server/index.js (HTTP/SSE)
  └─ panels/pipeline/stage_meta.dart (DAG 蓝图)
```

---

## 14. 快速定位速查表

| 想找… | 看这里 |
|---|---|
| 新增一个 Agent | `server/lib/agents/<name>.js` + `server/prompts/agents/<name>.txt` + `orchestrationPrep.js` 调度 + `stage_meta.dart` 蓝图 |
| 改阶段标题 | 后端 `orchestrationPrep.js` + 前端 `stage_meta.dart`（两处同步） |
| 改注册表字段 | `registries/schema.js` 归一化 + 对应 Agent 输出 + `migrate.js` 旧数据 |
| 改验收标准 | `job/stageGates.js` |
| 改 LLM 并发 / 格式 | `llm.js` + `settings.js` 默认值 |
| 改视频工作流 | `templates/minimax_h3_hybrid.json` + `workflow.js` |
| 改分段逻辑 | `job/segmentationMethods.js` + `agents/segment.js` + `agents/sceneBoundary.js` |
| 改流水线 DAG 布局 | `client_flutter/lib/panels/pipeline/pipeline_dag.dart` |
| 改主题色板 | `client_flutter/lib/core/tokens.dart` |
| 3D 白膜参数 | `trellis.js` + 环境变量 `TRELLIS_NO_FILL` |
