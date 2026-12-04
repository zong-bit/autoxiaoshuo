# 新架构：H3 剧情工作台 v2（重写）

> 本文是**唯一的目标与任务清单**，逐条实现、逐条验证。用户 2026-10-04 定稿。
> 旧代码（`server/`、`client_flutter/`）**只作参照，不再改**；跑通第一段正片后再删。
> 新代码全部在 `v2/`。

> **本机构建/测试命令（唯一口径，2026-10-17）**：Flutter **不在 PATH**，用
> `E:/autoxiaoshuo/flutter_sdk/flutter/bin/flutter.bat`（`v2/client/build-installer.ps1` 的默认路径）。
> 客户端（工作目录 `v2/client`）：
> `& "E:/autoxiaoshuo/flutter_sdk/flutter/bin/flutter.bat" analyze`
> `& "E:/autoxiaoshuo/flutter_sdk/flutter/bin/flutter.bat" test`
> 打包：`powershell -ExecutionPolicy Bypass -File .\build-installer.ps1`。
> **判断"有没有 Flutter"先看这个路径 / 打包脚本，不要用 `flutter --version` 或 PATH 搜不到就下结论。**

---

## 0.0 交付形态：Web（2026-10-17 定）

Flutter 只有一套代码；**当前以 Web 形式交付**（Mac / Windows 都用浏览器打开 `http://<服务端主机>:8790/`）。
以后需要原生客户端时，再 `flutter create --platforms=windows,macos .` 打包即可，不用另写一套。

- **托管**：`lib/webStatic.js`（唯一实现）把 `v2/client/build/web` 挂在**同一个 Node 服务的 `/`** 上，
  与 `/api`、`/media` 同源 → 无 CORS；`/media` 支持 Range（视频拖动/续播）。
- **构建**：在 `v2/client` 执行 `& "E:/autoxiaoshuo/flutter_sdk/flutter/bin/flutter.bat" build web`。
  服务端不用重启（静态文件每次请求都从磁盘读），浏览器刷新即可。
- **缓存**：构建产物文件名不带 hash，所以 `webStatic.js` 对静态文件统一发 `Cache-Control: no-store`
  （否则重新构建后浏览器还会跑旧 JS）。升级后若仍看到旧版，是浏览器里旧的 service worker/缓存，
  强刷一次或换一个 origin（如 `localhost` ↔ `127.0.0.1`）访问一次即可。
- **Web 上不提供**：exe 版本与在线升级（顶栏显示「浏览器（Web 版）」）、预览的「本机文件」播放模式、提示音。
- **上传/下载**：Web 走字节上传（`LocalPick.bytes`）与浏览器 Blob 下载（`platform/browser_download_web.dart`），
  不依赖本机文件路径；平台分支统一用 `kIsWeb` + 条件导出（`platform/*_io.dart` / `*_web.dart`）。

---

## 0. 用户的核心定义（不许走偏）

> 用户 2026-10-04 的原话要如实理解：**最终目的是"每段一份 H3 分镜提示词 + 一套参考图"，但不等于所有 agent 都在直接生产它**——
> 参考图是为**出图/出片**准备的，中间一定有一些**过程产物**。下面把"最终目的 / 中间产物 / 参考图的定位"分开说清。

1. **最终目的（全片级）**：一部片子由若干**段**组成。
   - 每段最终要有：**一份 H3 分镜提示词**（`segments/<n>/prompt.h3.txt`）+ **它引用的那套参考图**（`segments/<n>/refs.json` 指明引用哪几张、各用来干什么）；
   - 全片还要有：**逐段的成片**（`segments/<n>/video.final.mp4`，合起来就是全片；草稿档预览另存 `video.draft.mp4`）。
2. **中间产物（各自的、允许存在）**：角色表 / 场景表 / 道具表 / 段列表 / 每段的参考图清单 / 每段的中间细化材料 / 质检结论 等，
   都是**为上面最终产物服务的过程产物**。它们各自形态不同、各自落盘，**不是"所有 agent 都直接在生产 H3 提示词"**；
   每个 agent 只对自己那一部分负责（谁产什么见 §0.1）。
3. **参考图的定位**：参考图是**为出图/出片准备**的素材——角色定妆图 / 场景底图 / 道具单品图
   （**穿戴在角色身上、固定在场景里的部件不单独出图**，外观分别归角色参考图 / 场景底图承载）。
   每张图"用来干什么"写在**它所属条目的 `image.usage`** 上；到段内细化时被该段 `refs.json` 引用，出片时真正喂给视频模型。
4. **提取与分段解耦**：角色、场景、道具的提取**不需要等分段**，可以直接从原文/用户素材提取，
   而且**由各自的 agent 自己提取**（顺带分担分段的工作量）。
5. **逐段流水，不做全量前置**：
   `分段(第1段) → 该段细化 → 该段出图/出片 → 验证 → 继续下一段`；
   分段在后台继续，后面的段好了就接着跑。**绝不**"等所有阶段全部完成再出片"。
6. **不许机械化糊弄**：每一步都要能**真跑**、**真出产物**（图/视频/提示词），
   不许用"程序猜内容、程序拼字段、程序造一个看起来通过的壳"来充当完成。
7. **程序只做结构**：读写文件、校验 JSON 形状、计数、并发、重试、落盘。
   **内容判断一律交 agent**（谁是角色、这段该不该切、画面像不像 —— 全是 agent 的判断）。

### 0.1 当前实现里，每个子 agent 实际产出什么（与代码一致）

| 子 agent | 实际产出（过程产物 or 最终产物） | 落到哪 |
|---|---|---|
| `roles` 角色提取 | **过程产物**：角色表——每个角色的外貌锚点/着装/年龄/身高/体型/是否仅声音出场，外加"该角色参考图"的 id/kind/usage/prompt；判为非角色的写进 `skipped` | `roles.json`（会话 `sessions/roles.jsonl`） |
| `scenes` 场景提取 | **过程产物**：场景表——每个场景的空间/光线/色调/材质/视觉锚点，外加"该场景底图"的 id/kind/usage/prompt | `scenes.json`（`sessions/scenes.jsonl`） |
| `props` 道具提取 | **过程产物**：道具表——每个道具的外观锚点/轨迹/是否交互、`kind`（prop 单品 / worn 穿戴在角色身上 / dressing 场景陈设），以及是否需要单品图；worn/dressing/一次性小件不出图 | `props.json`（`sessions/props.jsonl`） |
| `segment` 分段 | **过程产物**：段列表——每段的 index / 起止句 / 起幅场景 / 标题 / 摘要 / estSeconds（一段＝一段视频，按容量切） | `segments.json`（`sessions/segment.jsonl`） |
| `transitions` 转场设计 | **过程产物**：相邻段换场设计——每处：index / 手法 / 衔接设计 / 转场指导 / 是否需转场图（bridgeNeed）/ 转场图提示词（imagePrompt，仅"需要"时）；程序按 index 回填两侧段/场景与名字「甲→乙」 | `transitions.json`（`sessions/transitions.jsonl`） |
| `enrich` 段内细化 | **最终产物**（每段一份）：H3 分镜提示词（六节正文）+ 该段参考图清单（引用哪几张、各用来干什么、缺什么） | `segments/<n>/prompt.h3.txt` + `segments/<n>/refs.json`（`sessions/enrich.jsonl`） |
| `qc:extract` 提取物料质检 | **过程产物**：对角色/场景/道具表的质检结论（pass/fixed/escalated）——能改的给出修正值、改不动的如实升级；程序按结构把修正就地写回三张表并当场通过 | 会话 `sessions/qc_extract.jsonl`；修正落到 `roles/scenes/props.json`；升级落到 `log.ndjson`（`qc-escalation`） |
| `qc:segment` 段产物质检 | **过程产物**：对某段 `prompt.h3.txt` + `refs.json` 的质检结论——能改的给出修正值、改不动的如实升级；程序按结构写回该段提示词/清单并当场通过 | 会话 `sessions/qc_segment.jsonl`；修正落到 `segments/<n>/prompt.h3.txt`、`segments/<n>/refs.json` |
| `script` 编剧（v0.9.0） | **过程产物**：全片定稿剧本（场次/动作/台词；台词逐字来自原文）＝**内容事实来源** | `script.json`（`sessions/script.jsonl`） |
| `style` 美术总监（v0.9.0） | **过程产物**：全片视觉圣经（genre/tone/palette/lighting/materials/eraTexture/cameraMode/characterStyling/locationMoods/atmosphereSuffix/negativeStyle） | `style.json`（`sessions/style.jsonl`） |
| `sound` 声音设计师（v0.9.0） | **过程产物**：声线绑定（说话人 → 固定声线描述 + 别名） | `sound.json`（`sessions/sound.jsonl`）；返工修补走 `sound:patch` |
| `dialogue` 台词归属（v0.9.0） | **过程产物**：逐段台词归属（speaker/mode/drop；剧本为权威；无实体声音给固定标签） | `dialogue.json`（`sessions/dialogue.jsonl`） |
| `qc:video` 帧级校验（v0.9.0；v0.9.5 支持草稿档早筛） | **过程产物**：出片后抽过程帧校验（肢体数量硬检/跨段跳变/本段进度不得越过原文）；抽帧**正片档优先、无正片时回退草稿档**（草稿档＝便宜早筛）；判出问题只标「需处置」交总控（草稿档＝改提示词、正片按新提示词出；正片档＝重出） | 会话 `sessions/qc_video.jsonl`；帧 `segments/<n>/frames/{f,d}_*.png`（f=正片档 / d=草稿档，分开命名不复用）；标 `segments/<n>/rerender.json`（含 `tier`） |
| 媒体层（`call_media`，程序实现） | **最终产物**：真出图（角色定妆图/场景底图/道具单品图/**转场图**，回写各表 `image.id/file`）；真出片（某段 H3 视频，**两档各自独立**：草稿档 `video.draft.mp4` / 正片档 `video.final.mp4`） | `images/<type>-<name>.png`、`transitions/<甲→乙>.png`（转场图）、`segments/<n>/video.draft.mp4`、`segments/<n>/video.final.mp4`（成片，+ 程序用 ffmpeg 抽的 `segments/<n>/tail.png`） |
| 总控 `conductor` | 不写内容：只决定"谁来做、先做谁、做完怎么办"，每轮输出 `{say, calls, done}`；另有**只读 + 系统工具**（`read_file`/`list_dir`/`read_log`/`read_session`/`write_file`/`run_command`）用于**查失败原因**与**改代码/前端/提示词/设置**（写文件自动备份 + diff 留痕） | `sessions/conductor.jsonl` + `log.ndjson` |

## 1. 架构（PI 式：总控 agent + 子 agent 工具调用）

```
              用户原文 + 上传素材
                     │
              ┌──────▼──────┐
              │  总控 agent  │  ← 唯一有"决定权"的 agent（保留 director 提示词精神）
              │ (conductor) │     它不写内容，只决定"谁来做、先做谁、做完之后怎么办"
              └──┬───┬───┬──┘
       工具调用   │   │   │
   ┌─────────────┘   │   └─────────────┐
   ▼                 ▼                 ▼
call_agent(提取)   call_agent(分段)   call_media(出图/出片)
   │                 │                 │
   ├─ roles   (角色)  ├─ segment (分段) ├─ image(角色/场景/道具/位置)
   ├─ scenes  (场景)  │                 └─ video(某一段的 H3 视频)
   ├─ props   (道具)  │
   │                 ▼
   │            call_agent(段内细化 → H3 提示词)
   └──────► 参考图（角色/场景/道具定妆图，段一出来就能用）
```

> 图里的"参考图"是**为出图/出片准备**的素材：它在提取阶段随各条目的 `image.usage` 定义好用途，
> 到段内细化时被该段 `refs.json` 引用，出片时再真正喂给视频模型——**不是所有 agent 都在直接写 H3 提示词**。

- **总控 agent**：system 里只写"你有这些工具、这些子 agent、这些产物目标"。
  它每轮输出一个结构化动作：`{calls:[...], say:"...", done:bool}`。
- **子 agent**：每个角色一个独立 `system`（来自保留的提示词）+ **独立会话**（append-only jsonl）。
  总控调用它时只给"任务 + 新事实"，历史由它自己的会话承载。
- **工具（全部由程序实现，只做结构）**：
  | 工具 | 作用 |
  |---|---|
  | `call_agent(role, task, scope)` | 起一个子 agent（独立会话），把它产出的结构化结果落进 state，并把结果摘要回给总控 |
  | `call_media(kind, target)` | 出图（角色定妆图/场景底图/道具单品图/位置图/**转场图**）或出片（某段的 H3 视频；`tier:"draft"\|"final"` 指定出哪一档，两档产物分开落盘） |
  | `read_state(path)` / `list_state()` / `segment_status()` | 读当前已有产物（角色表/场景表/道具表/段列表/每段提示词/每段产物）+ 每段进度（只读） |
  | `read_file(path)` / `list_dir(path)` | **总控只读**仓库文件（**限 v2/ 内**；越界拒绝） |
  | `read_log(jobId?, tail?)` / `read_session(agent, jobId?)` | **总控读日志 / 读任意 agent 会话**——用于**总结与分析失败原因** |
  | `write_file(path, content)` | **总控写文件**（代码/前端/提示词/设置/产物）：写前**自动备份**到 `v2/backups/<时间戳>/<原路径>`，diff 摘要记进 `log.ndjson`（可回滚）；**限 v2/ 内** |
  | `run_command(cmd, cwd?)` | **总控跑系统命令**（构建/测试/`node`/`flutter` 等）：如实回传 stdout/stderr/退出码；**危险命令（删除/格式化/关机/删库类）拒绝并说明**；cwd 限 v2/ 内 |
- **并行**：互不依赖的调用**同时发出**（角色/场景/道具提取就是并行的）；有依赖的（段→细化→出片）按段流水。
- **异常**：失败/冲突**不自己拿主意**，如实回报总控，由总控决定重试/换法/带风险继续。

## 2. 数据（state，纯文件，可人读可手改）

```
v2/data/_assets/<assetId>/    资产集（全局素材库）：<原图> + meta.json。**与任务目录平级、互不隶属**
v2/data/_presets/<presetId>/  任务集（可复用的一套「原文＋图 id＋起始时间」）：meta.json + story.txt。**独立于任务、与资产集同级**；只记 assetIds（引用不拷贝）
v2/data/<jobId>/
  story.txt                  用户原文
  jobSettings.json           任务级设置（唯一事实来源）：正文起始时间 storyStartTime（用户指定；不填＝未指定，**绝不默认昼夜**）
  directives.json            人工「介入」指令（落盘；下一轮总控输入带上；consumedAt 标记已消费）
  uploads/                   用户上传的参考图（+ 新建时从资产集选中的素材**副本**）
  roles.json                 角色表（每个角色：外貌锚点/服装/体型/参考图 id）
  scenes.json                场景表（每个场景：空间/氛围/底图 id）
  props.json                 道具表（每个道具：外观锚点/是否穿戴在角色身上/单品图 id）
  segments.json              段列表（每段：起止句/场景/时长/摘要）
  transitions.json           转场设计（相邻段每处换场：手法/衔接设计/转场指导/bridgeNeed/转场图提示词 + 出图后回写的 image）
  transitions/<甲→乙>.png    转场图（换场衔接的静帧参考图；由 call_media(type=transition) 出图，可被下游段 refs.json 按 type=transition 引用）
  images/<type>-<name>.png   参考图（角色定妆图/场景底图/道具单品图；出图后回写各表的 image.id/image.file）
  segments/<n>/prompt.h3.txt 第 n 段的 H3 分镜提示词（**最终产物之一**）
  segments/<n>/refs.json     第 n 段参考图清单（引用了哪几张、各用来干什么）
  segments/<n>/video.draft.mp4  第 n 段草稿档（**便宜预览**，分辨率/步数取 generation.draft.*；用途＝出片后先过 qc:video 早筛，见 §15）
  segments/<n>/video.final.mp4  第 n 段正片档**成片**（分辨率/步数取 generation.final.*；下游接续与客户端默认播放取它）
  segments/<n>/tail.png      第 n 段真实尾帧（程序用 ffmpeg 从成片抽出；第 n+1 段承接用，见 T6）
  sessions/<role>.jsonl      每个 agent 自己的会话（唯一入口，跨轮累积）
  log.ndjson                 全过程如实日志（谁在什么时候决定了什么）
```

> **哪些是最终产物、哪些是过程产物**：上面这一堆里，只有 `segments/<n>/prompt.h3.txt` + 它引用的参考图（`refs.json` 里那几张）是**每段的最终产物**，
> 合起来加上 `segments/<n>/video.final.mp4`（正片档成片）就是全片的最终目的；`roles.json` / `scenes.json` / `props.json` / `segments.json` / `images/*` / `sessions/*.jsonl` / `log.ndjson`
> 都是**为它服务的过程产物**（各自独立、形态各异，见 §0.1）。

> **资产集 ≠ 任务参考图（两个概念，别混）**：
> - **资产集（全局素材库）**＝`v2/data/_assets/<assetId>/`（原图 + `meta.json`），**跨任务、独立存在、不属于任何任务**；它是"用户自己的素材库"，
>   用途是**新建任务时一次性多选**（以及平时管理素材）。任务只是**引用**它（新建时把选中的素材**复制**进该任务 `uploads/`）。
> - **任务参考图**＝某任务 `uploads/`（上传 + 引用的素材副本）+ 各表 `image` 引用的图（agent 产出的定妆图/场景图/道具图/转场图）；
>   它**属于那个任务**（条目都带 `jobId`），随任务生死。接口是 `GET /api/jobs/<id>/assets`（不是资产集）。
> - **删任务不影响资产集**：素材库里的素材仍在（除非用户自己删）；任务里的只是副本。

> **`segments/<n>/refs.json` 的 `file` / `imageId` 口径**（2026-10-04 实测澄清）：
> - 每个 ref 上的 `imageId` / `file` 是 **enrich 写这份文件那一刻（快照）**从对应表复制的值：
>   enrich 跑在出图之前时，表里 `image.file` 还是空的 → 快照**如实留空**，并在该条上标 `missing:true` + `missingReason`
>   （"enrich 时该条目还没有参考图"）。所以 **`refs.json` 的 `file` 为空 ≠ 现在没有图**。
> - **下游一律按 `name` 回表解析真实文件，不读 refs 的快照字段**：出片用 `lib/media.js` 的 `resolveRefImages`，
>   客户端段视图用 `lib/state.js` 的 `segmentStatus`（→ `GET /api/jobs`）——两处都对 `roles/scenes/props.json`
>   按 `name` 匹配、取 `image.file`。原因：出图回写会把 `image.id` **覆盖**（实测 t5-live 第 1 段：`role-youngwoman`
>   → `character-年轻女人`），所以 `imageId` 不是稳定键、`file` 会过期（t5-live 第 1 段 refs 就是"写于出图前"的空快照）。
> - **两类情况必须分开显示（"没有图" ≠ "加载失败"）**：`file` 为空（服务端按 name 也解析不到）→ 界面如实说
>   「该条目还没有参考图」，**不发起请求、不叫失败**；`file` 非空但取不到 → 由 `NetworkImageBox`（唯一一份实现）
>   显示「图片加载失败 + URL + 原因」。两者文案不同，不许混为一谈。

> **总控改动的留痕与回滚**：总控用 `write_file` 改任何文件（代码/前端/提示词/设置/产物）前，都会把**改前内容**原样备份到
> `v2/backups/<时间戳>/<原路径>`，并把 diff 摘要（改哪、加减行数、改前/改后前几行、谁改的、为什么）记进该任务的 `log.ndjson`（`agent-tool` 事件）——
> 所以每一次改动都可**回滚**、可追责（"谁改的、改前/改后、为什么"）。**读/写/跑命令都限 `v2/` 内**，旧仓库一律拒绝。
> **工作流模板来源（如实声明）**：ComfyUI 的计算图模板沿用旧仓库 `server/templates/*.json`，
> **作为数据复制**到 `v2/templates/`（复制而非 import）。**媒体调用层是本仓库新写的**
> （`lib/comfy.js` + `lib/media.js`），不 import 旧 `server/lib/comfy.js`。
> **设置口径**：v2 用自己的一份 `v2/settings.json`（**唯一一份、可写**）；**首次运行**从旧 `data/settings.json`
> 迁移一份初值（**只读旧文件、绝不改写**），之后一律读/写 v2 自己的（旧的只在迁移时被读过一次）。清单见第 6 节。

### 2.1 测试隔离（临时数据目录 / 夹具清理 / 零残留自检）

**问题**：`v2/test/*.mjs`（`verify_*` 系列）以前直接在**真实** `v2/data/` 建夹具任务、跑完不删，越堆越多。

**口径（唯一一份实现，见 `v2/test/_fixture.mjs`）**：

1. **数据目录可被环境变量覆盖**（`v2/lib/paths.js`，**唯一一处解析**，不设时与旧口径**逐字节一致**）：
   - `V2_DATA_DIR` → `DATA_DIR`（任务根 / `_assets` / `log.ndjson` 位置都从它派生）；
   - `V2_BACKUPS_DIR` → `BACKUPS_DIR`（`write_file` / 结构变更留痕）；
   - 只读的仓库目录（`lib/` `prompts/` `templates/`）与 `v2/settings.json` **不受影响**。总控系统工具（`lib/agentTools.js`）
     会把「`data/` 子树」自动映射到 `DATA_DIR`（唯一实现 `remapData`），所以隔离时它**仍能读仓库**、只把任务数据写进临时目录。
2. **所有 `verify_*` 脚本第一行 `import "./_fixture.mjs"`**（早于任何 `lib/*` 业务模块）：`_fixture` 在被求值时**立刻**
   把 `V2_DATA_DIR` / `V2_BACKUPS_DIR` 指到 `fs.mkdtempSync(os.tmpdir()/v2-verify-*)` 独立临时目录；
   进程退出（正常 / 抛错 / `process.exit`）时 `fs.rm(临时目录, {recursive,force})` 删掉整棵临时目录，
   并**比对真实 `v2/data` 目录清单运行前后是否完全一致**（不一致就报错、置非零退出码）。
   → 脚本自己的夹具任务**随临时目录一起删**，真实 `v2/data` 与 `v2/backups` 一个字节都不碰。
3. **共用工具**：`_fixture.mjs` 提供 `makeFixtureJob(prefix)` / `assertIsolated()` / `cleanup()` 三个函数，
   临时目录 / 夹具 / 清理**只有这一份实现**，不许各脚本各写一套。
4. **零残留总检查**：`v2/test/verify_no_residue.mjs` 比对真实 `v2/data` 与基线 `v2/test/.data-baseline.json`，
   出现基线外的新目录（＝测试残留）就**报错并逐条指名**（用户新增真实任务后用 `--update` 刷新基线）。
   `package.json` 里每个 `verify` 脚本都以 `&& node test/verify_no_residue.mjs` 收尾。
5. **批量回归**：`npm run test:all`（`v2/test/run_all.mjs`）把整批脚本放进**同一个**临时数据目录（跨脚本夹具可共享），
   跑完删临时目录 + 跑零残留自检。默认清单只含**零提交 ComfyUI、不依赖真实 LLM** 的脚本。
6. **仍需真实环境 / 跨脚本夹具的脚本（如实列）**：`t0/t1/t3/t4/t5/t8/t7/v06/v061/settings/v07/v062_tools/user_refs_vision`
   —— 它们要么**依赖真实 LLM**，要么**依赖上一次运行产出的夹具**（`t1-main` / `t5-live`）或真实用户素材（`job-93a68a`）。
   跑法：先用同一 `V2_DATA_DIR` 跑上游（如真跑 `t5:live`）产出夹具，再跑下游；**全程落在临时数据目录**，
   跑完删目录 → 真实 `v2/data` 依旧零残留。

## 3. 任务清单（逐个实现、逐个验证）

| # | 任务 | 验证方式（必须真跑） |
|---|---|---|
| T0 | 项目骨架 + agent 运行时（会话/工具调用/日志/state 读写） | 跑通"总控调用一个子 agent 并把结果落进 state" |
| T1 | 提取类 agent：角色 / 场景 / 道具（**互相独立、并行、不等分段**） | 给定原文直接产出 `roles.json`/`scenes.json`/`props.json` |
| T2 | 分段 agent：按**视频时长与容量**切（不按场景、不按细节） | 简单剧情段数合理（对照本次事故的 54 段） |
| T3 | 段内细化 agent → **H3 分镜提示词** | 产出第 1 段的 `prompt.h3.txt`（可读、可用） |
| T4 | 媒体层重写：出图（角色/场景/道具/位置）+ 出片（H3 视频） | **第 1 段正片真的出出来**（验收线） |
| T5 | 逐段流水：段→细化→出片，验完继续下一段；分段后台继续 | 第 2 段开始**不等**全部分段完成 |
| T6 | 连续性：尾帧/记忆/角色一致性（跨段） | 前后段人物与场景一致 |
| T7 | 客户端重写（Flutter）：看进度、看每个 agent 的会话、看图与片 | 能看、能点、进度如实 |
| T8 | 质检：每个质检 agent 独立会话、一次闭环（自改→放行；改不动→升级） | 质检不弹人工确认、不无限打回 |

**验收线（用户定）**：至少先跑到**第一段正片**；然后逐段推进到全片。

## 4. 铁律（写进每个 agent 的运行时约束）

1. 程序只判结构，内容交 agent。
2. 同一个东西只有一份实现（会话、落盘、媒体调用各一处）。
3. 不许替事实说谎：没做就说没做，做坏了就说坏了，抽不出来就说抽不出来。
4. 只提示不拒绝：不许用"判失败"来当拦截。
5. 不弹人工确认门；拿不准的交总控裁决。
6. 不许机械化糊弄：任何"看起来通过"的壳都算没做完。

## 5. 进度（每完成一项就在这里打勾并写下验证数字）

- [x] T0 运行时骨架 —— 2026-10-04 验证通过（真跑 LLM）：
  · 连接：`http://100.115.82.53:8123/v1/messages`（apiFormat=anthropic），模型 `Swift-Qwen3.8-27B-Uncensored-oQ4e-mtp`，连通正常。
  · ①总控→roles：总控 2 轮 `done`（动作 JSON 合法），`call_agent(roles)` 落盘 `roles.json`（characters 2 条）；`sessions/conductor.jsonl=7 行`、`sessions/roles.jsonl=4 行`。
  · ②独立会话：echo_a/echo_b 为**不同文件**，各自 system 只写一次；echo_a 两轮 addedChars 3→9（第二轮只追加增量，system 24 字未重发），条数 3→5。
  · ③并行：同轮两个 `call_agent` start 相差 **0ms**，执行窗口重叠，墙钟 **53531ms < 串行 92810ms**。
  · ④不代跑：子 agent 失败（ECONNREFUSED）时如实回报 `ok:false`，**未生成 roles.json**，事件记录 `程序不代跑、不造结果`。
  · ⑤不糊弄：`call_media` 桩返回 `ok:false / implemented:false / error=未实现`，state 无任何媒体文件。
  · 入口 `node lib/run.js <jobId> <原文文件>`；验证脚本 `npm run t0`。
- [x] T1 角色/场景/道具提取（并行、不等分段）—— 2026-10-04 真跑 LLM 验证通过：
  · 三提取**同一轮并发**：roles/scenes/props 三个 `call_agent` 的 start 时间戳完全相同（相差 **0ms**，`2026-10-04T13:59:22.254+08:00`），执行窗口重叠，墙钟 **81572ms < 串行 220207ms**（各自 60792 / 77844 / 81571 ms）。
  · **不等分段**：三者落盘时 state 里**没有 segments.json**；`roles.json` / `scenes.json` / `props.json` 全部生成（三者互不依赖）。
  · 产物：**角色 2**（老周、年轻女人）、**场景 2**（雨夜修表摊、市场口）、**道具 7**（kind 分布 worn 2 / prop 3 / dressing 2）。
  · **穿戴在角色身上如实标出**：右腿义肢、深色半面具 → `kind="worn"`、`owner="年轻女人"`、`image.id=""`（不单独出图，外观归该角色参考图）。
  · 每个条目都带 `image{id,kind,usage,prompt}`（**参考图用途说明**），供 T4 出图用。
- [x] T2 分段（一段＝一段视频，按时长/容量切）—— 2026-10-04 真跑 LLM 验证通过：
  · `segments.json` = **3 段**，`estSeconds=[15,15,15]`，`scene` 逐字取自场景表（雨夜修表摊×2、市场口×1）。
  · 判据解释：原文 **15 句 / 3 处地点** → 按容量（单段 ~15s、台词 ≤46 字、动作节拍 ≤2）切成 **3 段**；**不是** 15 段（不按句）、也不是"一处地点各一段"的机械切法。
  · 结构校验（`lib/validate.js`）：`index` 连续 1–3；区间 1-5 / 6-10 / 11-15 首尾相接、**不重叠不漏句**；字段齐全；`estSeconds` 在 5–30s → `issues=[]`（只作提示，不拦截）。
  · **失败不代跑**：LLM 地址故意指错（`127.0.0.1:9`）→ 四个调用全部 `ok:false` / `note=程序不代跑、不造结果`，state **无任何表**，日志如实记 `call_agent fail`（`ECONNREFUSED`）。
  · 入口 `npm run t1` → `test/verify_t1_t2.mjs`。
- [x] T3 段内细化 → H3 提示词 —— 2026-10-04 真跑 LLM 验证通过（`npm run t3` → `test/verify_t3.mjs`）：
  · 新增子 agent **enrich**（独立 system `prompts/agents/enrich.txt` + 独立会话 `sessions/enrich.jsonl`，入口仍是 `call_agent(role:"enrich", segment:<n>)`）。
    提示词是**读懂**旧仓库 `agents/imagePrompts.txt`、`agents/videoPrompts.txt`、`h3_shooting_rules.txt` 后写的 v2 版（旧文件只读）。
  · 产物：`segments/<n>/prompt.h3.txt`（**最终产物之一**）+ `segments/<n>/refs.json`（参考图清单）。第 1 段真产出 **930 字**：
    六个小节齐全（subject_definitions / summary / retention_analysis / detailed_description / overall_soundscape / non_diegetic_music），
    `detailed_description` **422 字**（3 镜：机位/景别/焦段/运镜/光线造型/尾帧全身入画+环境参照），refImages **4 张**（老周、年轻女人、雨夜修表摊、工牌）。
  · **只引用表里的名字**：refs 的 4 个名字逐字命中 `roles/scenes/props`（无另造角色/场景）；`missing=[]`。
  · 六段正文**全部由 enrich agent 产出**；程序只做官方固定格式装配（字段名/顺序/末尾固定合规声明）+ 结构校验（小节齐、非空、引用能对上表）。
  · 逐段流水：只细化第 1 段时，第 2/3 段 `prompt.h3.txt`/`refs.json` **都不存在**。
  · 失败不代跑：LLM 指错 → `ok:false` / `ECONNREFUSED`，**不写任何 prompt.h3.txt**。
- [x] T4 媒体层（出图/出片）—— 2026-10-04 **真跑，第一段正片已出**（`npm run t4` → `test/verify_t4.mjs`）：
  · 调用层**新写**：`lib/comfy.js`（HTTP 客户端：提交/轮询/取消/**并发闸门**/超时重试/上传下载；失败带地址与底层原因）+ `lib/media.js`（出图/出片）。
    **未 import 旧 `server/lib/comfy.js`**；连接信息只读旧 `data/settings.json`（未改配置、未重启本机 ComfyUI）。
  · **工作流模板沿用旧仓库** `server/templates/*.json`（图/视频计算图），**作为数据复制到 `v2/templates/`**（复制而非 import）：
    **模板沿用旧仓库、调用层是新写的**（详见第 2 节声明）。
  · 出图真跑（落盘 + 回写 `image.id`）：角色定妆图 年轻女人 **16,037,636 B**（116.1s）、老周 **14,985,160 B**（98.6s）；
    场景底图 雨夜修表摊 **14,948,383 B**（85.3s）；道具单品图 工牌 **14,919,767 B**（85.4s）。
    模板 `image_role_sheet.json`（角色，提示词节点 309／出图节点 404）与 `image_scene.json`（场景+道具，115／353）；回写 `roles.json.image.id` = character-老周 / character-年轻女人。
  · **worn 道具一律不出单品图**：`右腿义肢` → `ok:false / skipped:true / reason=worn…`，无文件生成，`props.json.image.id` 仍为空。
  · **第一段正片（验收线）真跑**：`v2/data/t4-live/segments/1/video.mp4` = **5,758,715 字节（5.49 MB）**，**ffprobe 时长 15.083333 秒**，
    渲染 **919,046 ms（≈15.3 分钟）**，promptId `fbcedb7e-1739-42bf-a6d7-5685114c71bf`；用第 1 段 `prompt.h3.txt` + 4 张参考图，
    经模板 `minimax_h3_hybrid.json` 的 `ref_images.ref_image_0..3` 注入（首段无上一段成片，接续链按独立单段摘除）。
  · 逐段流水证据：log 时间线 = enrich(第1段) `14:14:52` → video(第1段) `14:36:36`；第 2/3 段全程无 `prompt.h3.txt`、无 `video.mp4`。
  · 失败不糊弄：ComfyUI 指到 `127.0.0.1:9` → 出图/出片都 `ok:false`、`error="连不上 http://127.0.0.1:9：bad port"`，
    **不生成占位图/占位视频**，state 里无 `.mp4`、`image.id` 未回写。
- [x] T5 逐段流水（总控真编排、第 2 段不等全量前置）—— 2026-10-04 **真跑，两段正片均出**：
  · 入口 `npm run t5:live`（jobId `t5-live`）；验证 `npm run t5` → `test/verify_t5_t6.mjs` **全绿（exit 0）**。
  · **总控真编排**（不是我写死顺序）：`log.ndjson` 里 `conductor` 事件共 **38 条**；有效编排 **17 个 `action` 轮**（另 1 轮为一次误起的重复进程被立即停止，见交接报告）。动作序列（全部是总控自己输出的 `{say,calls,done}`）：
    turn1 同轮并行起 roles/scenes/props/segment（4 个 `call_agent`，墙钟 **131,591ms**）→ turn2-3 自己发现"分段只切到第 7 句 / 只写了第 2 段把第 1 段丢了"，两次让 segment 补齐（2 段、覆盖 1–15 句）→ turn4 漏带 `args.segment` 失败 → **turn5 总控自己读出失败原因并补发 `segment:1`** → turn6 读 refs → turn7 并发出 4 张参考图（墙钟 **432,389ms**）→ **turn8 同一轮并发「出第 1 段片」+「细化第 2 段」** → turn9 出片报"年轻女人 image.file 为空" → turn10 读 `roles.json` 后重出该图 → turn11 第 1 段出片成功 → turn13-14 补「市场口」场景图后重试第 2 段出片成功 → turn15 **`done=true`**。
  · **不是全量前置（证据）**：第 1 段**首次尝试出片** `15:02:41` 时，`segments/2/prompt.h3.txt` **尚不存在**（`15:04:01` 才产出）；且第 2 段细化与第 1 段出片是 turn8 **同一轮并发**发起的（`call_media(video,1)` 与 `call_agent(enrich,2)` 同刻发出）。
  · **两段正片（真跑）**：第 1 段 `segments/1/video.mp4` = **5,752,894 B**，ffprobe **15.083 s**，渲染 **892,574 ms（≈14.9 分钟）**，promptId `986a2a92-…`；
    第 2 段 `segments/2/video.mp4` = **4,827,476 B**，ffprobe **14.167 s**，渲染 **1,084,251 ms（≈18.1 分钟）**，promptId `786091a5-…`。
  · **每段状态可观测（只读）**：`npm run status -- t5-live`（`segment_status`）→ 第 1 段 `已出片·尾帧已就绪`（引用的 4 张图全 ready）、第 2 段 `已出片`（引用的 5 张图全 ready）。整片参考图 **5 张**：角色 2（`character-年轻女人` 16,310,172 B / `character-老周` 16,085,577 B）、场景 2（`scene-修表摊棚子` 16,144,674 B / `scene-市场口` 15,591,642 B）、道具 1（`prop-工牌` 17,977,342 B）。
  · **修掉的机械管道 bug（出图成功后 `image.id/file` 回写为空）**：回写**只有一份实现**——`lib/media.js` 的 `runImage` → `lib/state.js` 的 `updateState`。根因＝并发调用各自在**开始时**读一份表快照、**结束时**把整表写回，后完成者覆盖先完成者（turn7 并发出 4 张图，老周 432s 最后完成，用 14:55 的旧快照把「年轻女人」15:00 刚写好的那一格冲成空）。修法＝`updateState` 按文件绝对路径加锁、**串行读-改-写**（`lib/state.js:20-46`）；并让**提取 agent 重写表时也走同一把锁**、按 name 保留已回写的 `image.id/file`（`lib/tools.js` 落盘处）；`runImage` 把回写结果如实写进日志（`lib/media.js`：失败记 `phase:"writeback-fail"`）。**修复后真跑复验**（临时 job，不碰 t5-live）：并发两张角色定妆图——年轻女人 132,229ms 先完成、老周 249,346ms 后完成（正是旧代码里的"最后写者"），最终 `roles.json` 两格 `id/file` 都在、文件都在、`writebackOk` 均 `true`；回归断言＝`test/verify_t5_t6.mjs` 第 0 节。
  · **收口时清掉的半成品**：`segments/2/refs.json` 原是在"第 1 段成片之前"写的旧版（`年轻女人.imageId=role-youngwoman`、`file=""`；`市场口.file=""`；`continuity.prevTailFile=""` 且写着已不成立的"第 1 段成片尚未生成"）——已由总控**重新细化第 2 段**刷新（`imageId` 正确、`prevTailFile=segments/1/tail.png`）。
  · 失败不糊弄：ComfyUI 指到 `127.0.0.1:9` → `ok:false` / `error="连不上 http://127.0.0.1:9：bad port"`，**不生成占位视频**，也不假装上传了上一段成片/尾帧（`continuation.*.uploadedAs=""`）。
- [x] T6 跨段连续性（尾帧/接续链/角色一致性）—— 2026-10-04 **真跑**（第 2 段承接第 1 段；`npm run t5` 第 ④ 节全绿）：
  · **真抽尾帧**：程序用 ffmpeg 从第 1 段成片抽出 `segments/1/tail.png` = **581,890 B**（`continuity tail-extract`，194 ms）。
  · **① 提示词承接上一段尾帧状态（第 2 段 `prompt.h3.txt` 实际文字）**：`retention_analysis：年轻女人从坐在低矮折叠木凳上、手中端着半碗热汤的状态，变为将碗放回保温桶旁、起身贴墙行走，右腿义腿发出咔哒声；老周从站立推毛巾的状态，变为指向巷子尽头并说话；场景从修表摊棚子切换至市场口……`（谁在哪 / 什么姿态 / 手里拿着什么齐备）；`refs.json.continuity = {prevSegment:1, prevVideoFile:"segments/1/video.mp4", prevTailFile:"segments/1/tail.png", prevTailError:""}`。
  · **② 出片真带上一段成片 + 真实尾帧**：第 2 段出片 `continuation.chain="970→59→72"`；`prevVideo.uploadedAs="v2prev_t5-live_1.mp4"`（上一段成片进接续链）；`prevTail.uploadedAs="v2tail_t5-live_2_prev1.png"`（**上一段真实尾帧**作为额外参考图，出现在 `refsUsed` 的 `type:"prevTail"` 里）。结构自检（不真跑）另证：有接续时 `36.conditioning=["59",0]`、`48.images=["72",0]`、`48.audio=["72",1]`；无接续时 970/59/72 整段摘除。
  · **③ 同角色/同场景跨段引同一张参考图 id（断言 + 证据，用出片时实际解析到的 `refsUsed`）**：
    第 1 段 `[年轻女人=character-年轻女人, 老周=character-老周, 修表摊棚子=scene-修表摊棚子, 工牌=prop-工牌]`；
    第 2 段 `[年轻女人=character-年轻女人, 老周=character-老周, 修表摊棚子=scene-修表摊棚子, 市场口=scene-市场口, 工牌=prop-工牌, 上一段尾帧(第1段)=…]`；
    **共用 4 项，逐项 id 完全一致（4/4）**；全程只出了这 5 张参考图，未重出。
- [x] T7 客户端重写（Flutter）—— 2026-10-04 **真跑**：服务端 `npm run serve`(8790) 与客户端 `flutter run -d windows` 都真启动过；`npm run t7` 服务端断言 **19/19 全绿**，`flutter test` **6/6 全过**，`flutter analyze` 零问题：
  · 新增 **v2 自己的服务端** `lib/server.js`（默认端口 **8790**，不碰旧工作台 8787）：`/api/jobs`（每段状态 未分段/已分段/已细化/已出图/已出片，带 stage/stageLabel）、`/api/jobs/<id>/log?tail=N`、`/api/jobs/<id>/sessions`（各 agent：条数/字数/最后时间/最后一条）、`/api/jobs/<id>/sessions/<agent>`（完整消息，含 system/user/assistant）、`/api/jobs/<id>/state/<path>`、`/media/<jobId>/<相对路径>`（图片/视频/txt，支持 Range）。**读接口只读**；写接口只四个（`POST /api/jobs`、`/<id>/cancel`、`/<id>/uploads`，`PUT /api/settings`），其余非 GET/HEAD 一律 405；异常如实 404/403/500，不假装成功。
  · **真跑输出**：`/api/jobs` → `count=16`；`/api/jobs/t5-live/sessions` → `count=6`（conductor 41 条/27397 字、enrich 31/29752、segment 17/4664、scenes 4/4643、props 4/7109、roles 4/3763）；`/api/jobs/t5-live/log?tail=5` → `total=104 returned=5`；`/media/t5-live/segments/1/video.mp4` → **HTTP 200，Content-Length=5,752,894**；角色图 → 200，Content-Length=16,310,172。
  · **目录穿越防住**（原始路径直发，不经浏览器规范化）：`/media/t5-live/..%2f..%2fsettings.json` → **403「路径越界」**；`../../settings.json`、`%2e%2e`、多层 `../` 变体 → 404（被 URL 规范化后落到未知接口，同样拒绝）；媒体仅白名单扩展名（png/jpg/jpeg/webp/gif/mp4/webm/mov/txt）。
  · **空/异常如实**：不存在的任务 `/api/jobs/no-such-job/sessions`、`/log` → **404「没有这个任务」**；不存在的 agent 会话 → **404「没有这个 agent 的会话」**。
  · 客户端在 **v2/client/**（新 Flutter 工程，未动 `client_flutter/`）：任务列表（段数/成片数/会话数，未分段如实标原因）+ 每段步骤灯（已分段/已细化/已出图/已出片）+ 点段展开看图（该段 refs.json 引用的角色/场景/道具图，直连 8790）+ **播放该段成片**（media_kit）+ 右侧会话面板（左 agent 列表可切换、右消息流，区分 system/user/assistant，显示时间与字数）；空/异常都有明确文案。
  · **GUI 真跑起来**：`flutter run -d windows` 真启动（Debug exe 已构建、日志 `package:media_kit_libs_windows_video registered`、窗口 1280×720）；控制台实证读到真实数据：`[v2-client] /api/jobs -> 16 个任务…`、`选中 t5-live-failvid：2 段 [#1:tail, #2:images]，1 段已出片`、`sessions(t5-live-failvid) -> 6 个 agent…`、`session(.../conductor) -> 41 条消息`；窗口截图肉眼可见 4 张参考图真实渲染 + 会话列表与消息流。
  · **未做到（如实）**：点击「播放本段成片」的**自动合成点击在本机未生效**（mouse_event、重复点击、PostMessage 三种都试过），故**成片播放未经点击验证**；已确证＝播放按钮与 media_kit Video 已接好、`video.mp4` 经 `/media` 返回 200+Content-Length、运行日志显示 media_kit 视频后端已注册。GUI 是否真实可见＝是（截图确认）。
- [x] T8 质检 —— 2026-10-04 **真跑 LLM 验证通过**（`npm run t8` → `test/verify_t8.mjs`，exit 0）：
  · 质检层 `lib/qc.js`（程序只判结构）；**每个质检一个独立 agent**：`qc:extract`（`prompts/qc/extract.txt`）与 `qc:segment`（`prompts/qc/segment.txt`）各自独立 system + 独立会话；总控经 `call_agent(role:"qc:extract"|"qc:segment")` 调它（契约写进 `prompts/conductor.txt`）。
  · ① 独立会话：`sessions/qc_extract.jsonl` 与 `sessions/qc_segment.jsonl` 为**不同文件**，system 各只写一次（1738 / 1906 字，两份内容不同）；各轮"本次新增事实"字数：qc:extract 第1轮 7903 / 第2轮 7397，qc:segment 第1轮 9836（`phase:"reformat"` 格式重发 0 次）。
  · ② 一遍闭环（真跑）：给「年轻女人」清空 `appearanceAnchor` → 质检**自己给出修正值**（46 字），程序按结构落回 `roles.json`、**直接通过**，该质检只调 **1 次**；把第 1 段 `prompt.h3.txt` 的 `summary` 一节清空 → 质检给出整节修正（79 字），程序写回、直接通过，qc:segment(第1段) 只调 **1 次**（不再跑第二遍）。
  · ③ 改不动就升级（真跑）：删掉角色表整个「老周」→ 质检**如实升级** `needs=rerun:roles`（落 `qc-escalation` 事件，原文在日志）；`ok:true`、**不判 failed**（qc `phase:"fail"` 0 条）、**不打回责任人**（0 条）、**不弹人工确认门**（0 条）、程序**不凭空补整条**（角色表仍为 `["年轻女人"]`）。
  · ④ 内容判断在模型：源码级断言 `lib/qc.js` 里**没有**汉字词表 / 正则 / 长度阈值在判内容；程序状态只是**计数**（`escalations.length ? "escalated" : (applied.length ? "fixed" : "pass")`，落回值来自质检给的结构化字段）。
- [x] 设置（模型 / 出图 / 出片 / 其他，客户端可改）—— 2026-10-04 **真跑**（`npm run settings` → `test/verify_settings.mjs` **26/26 全绿**）：
  · **v2 自己的设置**：新增 `v2/settings.json`（**唯一一份、可写**）；首次运行从旧 `data/settings.json` **只读迁移**一份初值（迁移前后旧文件 sha 一致 → 绝未改写），之后一律读/写 v2 自己的。每项带来源：`migrated`（迁移初值）/`default`（v2 新增项默认值）/`edited`（改过的）。
  · **接口**：`GET /api/settings`（设置 + 每项来源 + 迁移信息）、`PUT /api/settings`（**部分更新**：结构+范围校验 → 原子写 → 返回写入后结果）。非法值 → **400 并逐项说清**（例 `generation.fps：必须在 1~120 之间（实际 999）`；未知项 `foo` → 「不认识的设置项」）；非法请求**不写盘**。
  · **真生效（真跑证据）**：①改 `model`+`baseUrl` → 日志里 `requestedModel`/`endpoint` 就是新值，且请求真的打到新地址（mock 收到 `model=MOCK-MODEL-XYZ`）；②改图片尺寸 + 关放大 → **真出一张图**，量 PNG IHDR 实测 **768×1024** == 设定；③时长优先级＝分段 `estSeconds` 优先、没有才回退默认；`fps` 真写进模板 4 处节点（150/72/48/970）；④固定种子真写进种子节点（19.noise_seed=123456）。
  · 客户端顶栏加「设置」：分组表单（模型/出图/出片/其他）+ 每项来源标注 + 保存「已保存 / 具体错误」；`flutter analyze` 零问题、`flutter test` **18/18**（含设置表单渲染/来源标注/保存成功/保存失败提示断言）；另有 **真实接口联调** `test/settings_live_test.dart`（`--dart-define=V2_LIVE=true`，走客户端 Api 的 GET/PUT，真跑通过）。
- [x] 0.6.1 六项调整（视觉项移除+传图 / 草稿·正片分辨率步数 / 算力节点 / 调度 / 日志人话 / 打包）—— 2026-10-04 **真跑**（`npm run v061` → `test/verify_v061.mjs`；客户端 `flutter analyze` 零问题、`flutter test` **24/24**）：
  · ① **删掉视觉模型单独设置**（`llm.visionEnabled` / `llm.vision.*` 已从 settings.json、settings.js、客户端面板移除）；**传图唯一实现在 `lib/llm.js`**：`images:[本地路径]` → ffmpeg 缩放/压缩成 JPEG（长边 ≤1536px、≤3.5MB）→ 按 `apiFormat` 组装（Anthropic image 块 / OpenAI image_url base64）；`agentSession.askAgent` 也接了 `images`，`roles/scenes/props/enrich` 自动带上任务 `uploads/` 里最多 4 张用户图。**真跑**：真传一张本地图（16.3MB）→ 缩放成 JPEG 202,549 字节 → 模型回答「雨中戴防毒面具、和服、机械义肢的女性…」；负例图片不存在 → 如实抛「图片读不到：…（ENOENT）」。
  · ② **出片草稿/正片两档分辨率+步数**（`generation.draft/final.{width,height,steps}`）+ **生图步数**（`image.steps`）：真写进模板（步数→视频节点 22/23、图片 KSampler 307/121；分辨率→视频节点 26/27 的 megapixels）。**真跑出图**：设定 `image.steps=5`、768×512、关放大 → 成图 PNG IHDR 实测 **768×512**、`steps=5`、节点「生图机」。**如实**：`quality=fast`（默认）会摘掉模板精修支路 → `generation.final.*`（节点 27/23）**当前不生效**，日志 `tierInfo.final.note` 写明；切 `quality=high` 才生效。
  · ③ **算力节点可添加**：`compute.nodes:[{id,name,baseUrl,roles,enabled,maxConcurrency}]`；旧 `comfyui.baseUrl`/`imageComfyui.baseUrl` 迁移成默认节点（不丢）；`GET /api/compute/nodes` 只读实测（在线/队列/当前任务数）。**真跑**：3 个在线节点全 8188（草稿机/正片机/生图机，空闲队列 0）+ 一个 8199 离线节点 → 探测如实报 `online:false` + ECONNREFUSED 原因。
  · ④ **调度（唯一实现在 `lib/nodes.js`）**：草稿档→`draft` 节点、正片档→`final` 节点、出图→`image` 节点；组内优先空闲，组内忙如实标"排队中"，组为空**回退并标注**（"已回退到「草稿机」，原因：没有节点承担该角色"），组内全离线**如实报错不瞎切**。**真跑路由**：`tier=draft` → 节点「草稿机」promptId `d8ff4b94-ea27-4d95-a8eb-f5ece99302c4`；`tier=final` → 节点「正片机」promptId `a655a372-b098-446b-b862-3c75abb98f69`（只提交拿 promptId 后即取消，未出整段视频）。总控每轮的「可用算力节点」事实由 `conductor.js` 刷新注入（节流 3 秒）并落 `compute:facts` 日志。
  · ⑤ **日志人话**（唯一实现在 `client/lib/log_mapper.dart` + 展示 `widgets/log_panel.dart`）：客户端顶栏加「运行日志」，每条事件翻译成中文句子、原始 JSON 默认折叠。**真跑**：把 `data/t5-live/log.ndjson` 逐条对照（`flutter test test/log_mapper_test.dart` 打印原始→翻译），例：`{type:call_agent,agent:roles,phase:done,elapsedMs:20546}` → 「角色提取」完成（20.5 秒）；`{type:call_media,kind:video,segment:1,phase:fail,error:参考图引用对不上…}` → 第 1 段出片失败：参考图引用对不上…；总控动作 → 「总控第 1 轮：并发出 4 个动作 —— 起「角色提取」、…」。
  · ⑥ **重新打包 0.6.1**：`flutter analyze`＝`No issues found!`、`flutter test` **24/24 全过**，`build-installer.ps1` 出安装包（见下）。
- [x] 0.6.2 出片两档真正独立（正片档接回、两档产物分开、出片计划可配）—— 2026-10-04 **真跑**：
  · 问题（用户的尾巴）：`generation.final.*` 只在 `generation.quality=high` 时才生效——因为模板的精修支路在 fast 档被整条摘除。
  · **修法（档位 → 支路 → 节点 的映射只在 `lib/media.js` 的 `buildVideoWorkflow` 一处）**：
    - **草稿档**（`tier:"draft"`）：只跑粗采——分辨率→节点 26（`generation.draft.*`）、步数→节点 22（`draft.steps`）；整条精修支路（23/20/44/45/27）与放大链摘除；草稿解码 38/39 直出 → `segments/<n>/video.draft.mp4`。
    - **正片档**（`tier:"final"`）：保留精修支路并让它真的参与——分辨率→节点 27（`generation.final.*`）、步数→节点 23（`final.steps`）；**把条件节点 960 的 width/height 接到 27**（模板里 27 原本无下游，旧仓库标"兼容保留"）、旁路潜空间放大（删 810，811 直接吃 809），精修在原分辨率进行 → **成片像素由 `final.*` 决定** → `segments/<n>/video.final.mp4`（**成片**）。**〔0.6.3 修正〕此处的"旁路潜空间放大（删 810）"是错的**——潜空间放大与二次采样是两回事，不能砍掉放大环节；0.6.3 已恢复"潜空间放大（810）→ 合并（811）→ 精修二次采样（45/23）→ 解码"完整两步，并把两者做成可设项，见下条 0.6.3。
    - `generation.quality` 与 `generation.upscale`（那个"别的开关"）**已移除**（前者被 tier 取代、后者被档位分辨率取代），不再有"要看别的开关才生效"。
  · **产物分开**：`SEG.video = video.final.mp4`（成片）/ `SEG.videoDraft = video.draft.mp4`（预览）；`SEG.legacyVideo = video.mp4`（老任务只读回退，`state.resolveSegmentVideo` 里如实标注 `legacyFallback`）。下游接续（`continuity.extractTailFrame`/`buildContinuityFacts`）、`segment_status`、`/api/jobs`、客户端默认播放**一律取正片档** `video.final.mp4`。
  · **出片计划** `generation.renderPlan`（v2 新，默认 `final-only`）：`final-only`＝只跑正片档；`draft-then-final`＝先草稿后正片。每轮作为【出片计划】事实注入总控（`conductor.js` 的 `renderPlanFactText`），由总控据此发 `call_media(video, tier)`（工具层 `tier` 可单独触发任一档）。
  · **客户端如实显示**：设置面板 final.*（宽/高/步数）可见可改 + 出片计划下拉；每段展开可见「草稿档/正片档」各自状态（已出/未出）、该档分辨率×高·步数·对应模板节点号（26/22 与 27/23）。
  · **真跑验证**（见交接报告）：①`tier=draft` 节点 26 megapixels=0.399、节点 22 steps=10（==`draft.*`），路由到「草稿机」；`tier=final` 节点 27 megapixels=0.59、节点 23 steps=2（==`final.*`），960 吃 27、路由「正片机」（均真提交后取消）。②真出正片：产物/ffprobe 分辨率与时长对照 `generation.final.*`。③两档产物落盘。④`flutter analyze`＝`No issues found!`、`flutter test` 全过。

- [x] 0.6.3 三块收口（正片档完整两步 / 转场进体系 / 总控真权限）—— 2026-10-04 **本次零提交**：
  · **① 正片档＝潜空间放大 + 二次采样完整两步**（0.6.2 的 bug 是把 810 潜空间放大删掉了，只剩二次采样；潜空间放大与二次采样是两回事）。档位 → 支路 → 节点 的映射**唯一实现在 `lib/media.js` 的 `buildVideoWorkflow`**：正片档保留 `809 分离 → 810 放大（倍率=generation.final.latentUpscale，写进 810 的 `mode="scale by multiplier"` / `mode.scale`）→ 811 合并（`video_latent` 吃 810）→ 45 精修（`latent_image` 吃 811、`sigmas` 吃 23）→ 46/47 解码`；草稿档按档位**整条摘除**精修+放大支路（不"删节点再跑"）。
    新增可设项 **`generation.final.latentUpscale`（默认 1.5）/ `generation.final.denoise`（默认 0.2）**：解析口径唯一在 `lib/settings.js:resolveTier`；设置面板（`client/lib/widgets/settings_panel.dart` 出片组）可见可改。
    **成片像素换算（结构推算，本次零提交未 ffprobe）**：条件节点 960 的 width/height 吃 27（基础分辨率 1024×576）→ 基础潜空间 → 810 潜空间 ×1.5 → 46 解码（VAE 潜空间边长=像素/8，放大后解码 ×8）；72/48 无缩放节点 ⇒ 成片 ≈ 1024×1.5 × 576×1.5 = **1536×864**（若放大不生效则退化为基础分辨率）。
  · **② 转场进体系**：`prompts/conductor.txt` 第 3 节列全每类参考图的作用（含**转场图**），并写明"**转场图＝一张静帧图片 ≠ 潜空间接续链＝上一段成片的运动上下文**"；转场环节（何时做/谁做/产物落哪/怎么被段 `refs.json` 引用）写进提示词。代码路径：`lib/media.js` 的 `IMAGE_TEMPLATES.transition` + `buildImageWorkflow`（模板 `image_scene.json`，节点 115/353）→ 落 `transitions/<甲→乙>.png` → 回写 `transitions.json.image`；`enrich` 按 `type:"transition"` 引用进段 `refs.json`。
  · **③ 总控真权限**：`prompts/conductor.txt` 第 1 行＝"本片负责人"（把小说推进到成片、**负责查清并总结失败原因**、**有权改代码/前端/提示词/设置**）；权限边界写清（只许 `v2/` 内读写、旧仓库与旧 `data/settings.json` 禁写、危险命令拒绝、改代码必留备份）。实现唯一在 `lib/agentTools.js`（`read_file`/`list_dir`/`read_log`/`read_session`/`write_file`/`run_command`）；留痕与回滚位置见 §2。
  · **验证脚本默认干跑（防误烧 GPU）**：`test/verify_v062_media.mjs`、`test/verify_v061.mjs`、`test/verify_settings.mjs`、`test/verify_t4.mjs` 一律**默认零提交**，只有加 `--submit` 才真提交 ComfyUI（`--video` 必须配合 `--submit`）。`lib/media.js` 新增 `buildImageWorkflow`（与 `buildVideoWorkflow` 对称），供验证**构建后读回节点值**（零提交即可证明生效）。
  · **实跑证据（本次零提交；ComfyUI 队列 running/pending 前后均 0/0）**：`node test/verify_v062_media.mjs`（默认干跑）全部断言通过（含 ①A/①B/①B2 构建读回、② 转场代码路径+构建读回+真实产物引用）；`node test/verify_v062_tools.mjs`（默认干跑）全部断言通过（③A–③E 权限链路）；`flutter analyze`＝`No issues found!`、`flutter test` **26/26 全过**。

- [x] 0.6.4 正片档两个**独立开关**（潜空间放大 / 精修二次采样）—— 2026-10-04 **本次零提交**：
  · 新增 `generation.final.useLatentUpscale`（默认 true，是否做潜空间放大：810 + 811）与 `generation.final.useSecondPass`（默认 true，是否做精修二次采样：23 + 45）；解析口径唯一在 `lib/settings.js:resolveTier`，迁移兼容（旧 settings 缺键 → 默认 true，行为与开启前一致）。
  · 档位 → 支路 → 节点 的映射仍**唯一实现在 `lib/media.js` 的 `buildVideoWorkflow`**：启停**只改接线/引用、不删模板节点**；草稿档行为不变。四种组合见 §6 出片下的「四种组合」表。
  · 客户端设置面板（`client/lib/widgets/settings_fields.dart` + `settings_panel.dart` 出片组）给这两个开关；v0.9.5 起人话标签＝「正片档 · 潜空间放大（可选增强，1.5×）」/「正片档 · 二次采样（可选增强）」，并注明"不是正片的定义"；开关关掉时对应参数输入置灰并注明「已关闭，本项不生效」；两个都关时整组标注"不放大、不精修，等同直出（不改变正片的定义）"。
  · 出片日志的 `pipelineNote`（唯一实现 `lib/media.js:describeVideoPipeline`，`client/lib/log_mapper.dart` 原样展示）如实写清这次跑了几步。
  · **实跑证据（本次零提交；ComfyUI 队列 `GET /queue` 前后 running/pending 均 0/0）**：`node test/verify_v064_switches.mjs` 全部断言通过（①四种组合构建读回互不相同 ②迁移兼容逐字段一致 ③开关校验 ④四种组合人话 ⑤队列前后 0/0）；`flutter analyze`＝`No issues found!`、`flutter test` 全过。

- [x] 0.7.0 用户 7 条（设置分类 / 倍率口径 / 画幅预设 / 删任务 / 会话人话+来源+不闪 / 预览窗+打包+资产集）—— 2026-10-04 **本次零提交 ComfyUI**：
  · ① **设置分类可折叠**：客户端设置面板按组分区（模型 / 出图 / 出片 / 算力节点 / 其他），每组＝一个可折叠 `ExpansionTile` + 一行组说明；算力节点独立成组（不再塞在出片组尾）；同一项只渲染一次（`client/lib/widgets/settings_panel.dart` 唯一字段表）。
  · ② **分辨率改「倍率(megapixels)」口径**：出图三类图（**character/scene/prop**）+ 出片两档（draft/final）都填倍率；旁标「≈ 实际像素（取 32 的倍数）」。换算唯一实现在 `lib/settings.js:pixelsForMegapixels`（服务端）与 `client/lib/resolution.dart`（客户端）：面积 = MP×1e6、按比例算宽高、各自取 32 的倍数。
    **兼容迁移**：`lib/settings.js:upgradeSettings`（幂等，加载时执行）把旧 `width/height` 补成 `MP = 宽×高/1e6`（四舍五入 2 位）并落盘一次（`_meta.upgradedKeys` 记录）；**旧键 width/height 保留**（作比例锚/像素覆盖），界面默认不再展示。往返像素一致已证：832×480→0.4→832×480、1024×576→0.59→1024×576、1920×1024→1.97→1920×1024、768×1024→0.79→768×1024。**视频真实像素由模板节点决定**（客户端预览窗用 ffprobe 实测，t5-live 第 1 段成片实测 1056×576 @ 0.59MP），界面估值一律标「≈」。
    **真生效（零提交证据）**：`node test/verify_v07.mjs` 构建读回 `26(草稿倍率)=0.4`、`27(正片倍率)=0.59`、`aspect=16:9 (Widescreen)`。
  · ③ **画幅预设下拉**：值**严格对齐本机 ComfyUI `GET /object_info/ResolutionSelector` 实测的 8 个可选项**（16:9/9:16/4:3/3:4/1:1/3:2/2:3/21:9）；用户点名的 **2.35:1 不在其中 → 如实标 supported:false（下拉禁选、注明「模板不支持」）**，另给「自定义」入口（服务端只接受这 8 个取值，其它值 400 说清）。唯一实现 `lib/settings.js:ASPECT_PRESETS` / `client/lib/resolution.dart:aspectPresets`。
  · ④ **历史任务可删除**：服务端新增 `DELETE /api/jobs/<id>` —— **只允许删 v2/data 之下**；**正在跑的任务拒绝删除（409 + 原因）**；客户端任务列表每条有删除入口（**二次确认**）。**〔0.7.5 已按用户要求修正〕** 删除口径由「**删前自动归档备份**到 `v2/backups/deleted/<时间戳>/<jobId>/`（含 `_deleted.json`）再删（**可恢复**）」改为「**直接删除、不归档、不可恢复**」；归档失败拒删的旧安全设计随之作废（改为删失败如实报错）。真跑（空壳测试任务）：`DELETE → 200 deleted=true/recoverable=false`、目录 before=true→after=false；不存在任务 → 404；与旧断言冲突的 `verify_t7_server.mjs` 已改为对不存在任务 404（**绝不误删真实任务**）。
  · ⑤ **会话主视图零 JSON**：`client/lib/session_mapper.dart` 覆盖全部 agent（roles/scenes/props/segment/enrich/transitions/qc:*/conductor + 媒体结果）；认不出但「像 JSON」的内容主视图**不再裸放**（改为中文提示 + 「查看原始内容」展开核对）；user 侧裸 JSON 同样不裸放。
  · ⑥ **消息来源中文化 + 修掉「一闪一闪」**：来源映射唯一实现在 `client/lib/names.dart`（system→系统；**子 agent 的 user→「导演」**；总控 user 按结构分「用户/工具结果/系统注入」；assistant→中文 agent 名）；总控/各子 agent 名中文化（roles→角色提取… conductor→总控（导演））。
    **不闪**：原来每 5 秒整棵重刷（全量 setState + 重拉会话）→ 改为先用**结构签名**比较（`client/lib/sync.dart`：jobsSignature/agentsSignature/entriesSignature），**签名没变就不 setState**；会话流**只在条数/末条变化时**重拉；消息条以 `(条数+内容长度+时间)` 作 key（未变分区复用 element），SessionsPanel 持有 `ScrollController` → 补新消息时**滚动位置保持**。证据＝`flutter test` 的「不闪」两条断言（签名比较 + 补新消息后 controller.offset 不变）。
  · ⑦ **统一预览窗 + 打包下载 + 资产集**：
    - 「统一预览窗」（`client/lib/widgets/preview_dialog.dart`）：点任意段 → 一个窗口里看**草稿档/正片档**（可切换），显示各自**真实分辨率/时长（服务端 ffprobe 实测，新增 `GET /api/jobs/<id>/mediainfo?path=`）**与文件大小；**成片默认选正片档**；缺档如实「未产出」。**〔0.7.6 已按用户要求改为「任务视图顶部常驻预览面板」，弹窗已删——见下方 0.7.6 条目〕**
    - **打包下载**：新增 `GET /api/jobs/<id>/download?segment=&tier=`（单档附件流）与 `GET /api/jobs/<id>/download/all?tier=`（**zip 流式**，store 模式，**Content-Length 精确**——零依赖实现 `lib/zip.js`）；客户端流式落盘（`client/lib/download.dart`，大文件不进内存、不塞 JSON）。真跑：zip HTTP 200 / `Content-Type: application/zip` / `Content-Length=200262` == 实收；单档 `Content-Length=120000` == 文件大小。
    - **资产集**（`client/lib/widgets/assets_view.dart` + `lib/assets.js`）：新增接口 `GET /api/jobs/<id>/assets`（当时叫"资产集"，**按任务聚合**）与 `GET /api/assets`。**〔已被 0.7.1 修正〕**：用户明确「资产集和任务为什么他妈要绑定」——见下方 0.7.1 条目，两接口已重新定位为「资产集＝全局素材库」/「任务参考图」。
  · **实跑证据（全程零提交 ComfyUI）**：`node test/verify_v07.mjs` **30/30 通过**（含 ④ 删除、⑦ zip/单档/资产集/mediainfo、② 倍率往返与模板读回、③ 画幅预设）；`node test/verify_v064_switches.mjs` 全部通过（其中「缺键构建 == 磁盘原样」一条已如实改写为「== 磁盘设置 + 两键按缺省 true」，因磁盘上两开关被设为 false）；`node test/verify_t7_server.mjs` **26/26 通过**；客户端 `flutter analyze`＝`No issues found!`、`flutter test` **41/41 全过**；ComfyUI 队列 `GET /queue` 前后 running/pending **0/0**。
  · **未做/存疑**：① 8790 上原本跑的是旧构建（`/api/assets` 404），已**重启 v2 服务端**（`node lib/server.js`，不碰 ComfyUI）让新接口生效；②「正在跑的任务拒绝删除」只到**代码层**（未在真跑任务上验证——避免干扰真实任务）；③ 出图的倍率换算用 **1e6 面积口径**（与用户给的 `MP=宽×高/1e6` 一致），视频真实像素与估值可能有出入（已用 ffprobe 如实展示真实值、估值标「≈」）；④ 资产集全局视图当时**按任务聚合**（**已被 0.7.1 修正为独立素材库**）。

- [x] 0.7.1 资产集重定位（**全局素材库**，与任务解耦）—— 2026-10-04 **本次零提交 ComfyUI**：
  · 起因（用户原话）：「**资产集和任务为什么他妈要绑定，那只是方便我新建任务的时候一次性选图的东西**」。正确定位＝**资产集是用户自己的素材库（跨任务、独立存在）**，不属于任何任务。
  · **目录与字段（唯一一份实现：`lib/assets.js`）**：每张素材一个目录 `v2/data/_assets/<assetId>/`（原图 + `meta.json`）—— **与任务目录 `v2/data/<jobId>/` 平级、互不隶属**。
    `meta.json`：`id / name / kind(character|scene|prop|transition|other) / note(用途备注) / filename / width / height / bytes / createdAt / updatedAt / sourceJobId(可空；来源，不隶属)`。
    宽高从图片字节真读（PNG/JPEG/GIF/WebP IHDR/SOF，读不出＝0，不猜）。
  · **接口（见 §7.2）**：`GET /api/assets`（列表）、`POST /api/assets`（multipart 多文件上传）、`PATCH /api/assets/<id>`（改名/改类型/改用途备注）、`DELETE /api/assets/<id>`（**直接删除、不归档、不可恢复**）、`GET /api/assets/<id>/file`（原图流式、防目录穿越）。
  · **旧接口改名与标注**：`GET /api/jobs/<id>/assets` 保留但明确改名为「**任务参考图**」（agent 产出的定妆图/场景图/道具图/转场图 + 该任务 uploads/），返回里加 `kind:"task-references"` / `isAssetLibrary:false` / `conceptNote` 说明它**不是**资产集。
  · **不隶属**：新建任务时选中的素材由 `attachLibraryAssetsToJob` **复制**进该任务 `uploads/`（引用记录 `uploads/_library-refs.json`）；**删任务不影响素材库**（任务里是副本）。
  · **客户端**：顶栏入口改名「资产集」；`assets_view.dart` 一个窗口两页签 `资产集`（默认）/ `任务参考图`（分开显示、文案说清区别）；资产集页＝网格/列表缩略图 + 名字/类型/用途备注/尺寸/时间/引用 + **上传（多选）/改名/改类型/改用途（编辑）/删除（二次确认）/下载**；新建任务表单「**从资产集选图**」（多选 + 类型筛选 + 关键字搜索）与「选本地文件」并存。
  · **迁移（只读旧仓库）**：`importLegacyLibrary()` 把旧图库 `e:\autoxiaoshuo\data\images.json` + `data\uploads\`（**只读源文件，绝不改写**）导入为素材库初值；幂等（按 `legacyId` 去重），服务端启动时执行。**本次实导入 5 条**（宗馨薇-骨架义体/拆件工甲/拆件工乙/雾港街道/汤叔-卖汤老头）。
  · **实跑证据（`npm run v071`；全程零提交 ComfyUI，队列前后 0/0）**：`node test/verify_v071_assets.mjs` **14/14 通过** —— 上传 2 张（64×48 / 96×32 真图，assetId `asset-5118764a` / `asset-337bf31d`）；PATCH 三字段真改（`scene→transition`）、非法 kind 400；DELETE 200 且 **直接删除（不归档、recoverable=false）**、目录消失；挂载真跑（测试任务 `uploads/` 出现 `测试素材A.png` + 来源 `assetId`）；删任务后素材库条数 **6→6**（素材仍在）；两接口语义分明（任务参考图带 `jobId`、素材库来自 `_assets/`）。
    `flutter analyze`＝`No issues found!`、`flutter test` **46/46 全过**（含资产集渲染/空态、改名改类型改用途、任务参考图与资产集分区文案、删除二次确认、多选选图）。
  · **修掉的既有 bug（如实）**：`lib/server.js` 里有一批从 `lib/mediaRoutes.js` 抽走后**没删干净的重复函数**（`handleDownloadOne/handleDownloadAll/handleMediaInfo/serveMedia/resolveMedia/resolveDownloadFile`）——两份声明导致 `node --check` 直接报 `Identifier 'handleDownloadOne' has already been declared`（服务端根本起不来）；本次删掉重复的本地副本、统一走 mediaRoutes.js，server.js 收敛到 496 行。
  · **未做/存疑**：① 素材库**没有**"多选批量删除/批量改类型"（只支持逐条编辑/删除）；② `.tmp_trash_jobs_*` 里的历史归档**未清理**（不动用户数据）；`backups/deleted-assets/` 旧归档已在 0.7.5 **按用户要求删除**（连同 `backups/deleted/`，见下）；③ 服务端启动导入旧图库是**幂等**但会**首次启动时写盘**（把 5 条初值复制进 `_assets/`），如不想要可删 `v2/data/_assets/<legacyId>/` 后置空 `legacyId` 逻辑。

- [x] 在线升级（客户端发现新版本 → 提示 → 一键更新）—— 2026-10-04 **本次零提交 ComfyUI**（`npm run update` → `test/verify_update.mjs` **17/17 通过**；`flutter analyze`＝`No issues found!`、`flutter test` **52/52 全过**）：
  · 服务端 `lib/update.js`（**唯一一份**）：扫 `v2/client/installer_output/*.exe`（**只读**）→ `compareVersions` **数字比较**挑最新（`1.10 > 1.9`、`0.10.0 > 0.9.9`）→ `GET /api/update` 只回元数据（安装包二进制**不进 JSON**）、`GET /api/update/download` 流式下发最新安装包（`Content-Length` + `Content-Disposition`）。
  · 客户端 `lib/update.dart` + `lib/widgets/update_banner.dart`：启动后 + 每 `kUpdateCheckInterval`（**6 小时**）检查一次；有新版本 → 顶栏一条不打扰的提示（「有新版本 x.y.z（24.0 MB）」+「一键更新」/「以后再说」）；「一键更新」= 下载到临时目录（**显示进度**）→ 校验大小 + MZ 头 → 静默启动安装器（`/SILENT /NOCANCEL`）→ **本客户端退出**；失败一律如实提示 + 兜底（打开安装包所在目录 / 手动下载）。设置里加开关 `update.autoCheck`（**默认开**）。
  · **存疑（如实）**：`?current=0.7.1` 实际回 `hasUpdate=false`——因为磁盘上**真实最新安装包就是 0.7.1**（相等）；本实现与旧系统同口径＝「最新包版本**严格大于**当前版本才算有更新」。详见 §8。

- [x] 0.7.6 修复「预览只有声音看不到画面」+ 顶部常驻可拖拽预览面板（不再弹窗）—— 2026-10-04 **本次零提交 ComfyUI**：
  · ① **「只有声音」的根因**（硬证据）：旧实现 `client/lib/widgets/preview_dialog.dart` 把 `Video(controller:)` 放进 `Column` 的无界高度里（`Expanded > Row > Expanded > Column > ClipRRect(Video)`，Column 不给子项高度约束）。而 media_kit_video 的 `Video`（`media_kit_video-1.3.1/lib/src/video/video_texture.dart` 的 `build`）返回 `Container(width:null,height:null) > Stack(fit: StackFit.expand)`；`StackFit.expand` 需要**有界高度**，在 Column 的无界高度下画面区域塌成 0（声音照出、画面没有），这也解释了"位置不太对"。**修法**：`client/lib/widgets/preview_panel.dart` 里把 `Video` 放进 `Expanded > Center > AspectRatio(key:'preview-video-area')`（真宽高比取自 `player.stream.width/height`，拿不到就按该档 `aspectRatio`、再退 16:9），并给 `Video` 传同一个 `aspectRatio`——**有界高度保证画面非零**。
  · ② **解码兼容 + 如实暴露状态**：`VideoController` 用 `VideoControllerConfiguration(enableHardwareAcceleration:false, hwdec:'no')`——**默认先走软件解码**（Windows 上更稳，不静默切）；状态行如实显示 `真实宽×高 · 总时长 · 播放中/已暂停 · 软件解码（hwdec=no）`，出错则显示 `解码错误：<player.stream.error 原话>`——**绝不只给一个黑框**。
  · ③ **布局**：删除点击段弹出的 `PreviewDialog`（**文件已删**）；改为任务视图**顶部一个常驻预览面板**（`preview_panel.dart`：面板自持高度，底部**拖拽分隔条**在 220~640 调高、可折叠），点任意一段（卡片展开/「在上方预览」按钮）→ 面板切换到该段（默认正片档，可切草稿档；两档各显示真实分辨率/时长/大小，缺档如实「未产出」）；面板内可**播放该段 / 下载该段**（网络 `/media/…` 与本机文件两种源可选）。**紧挨面板下方**＝`PackagingBar`「打包下载」（**唯一一处打包下载**：全部成片 zip + 「仅正片/仅草稿」，流式下载带进度、成功/失败如实提示）——**不再弹独立窗口**。
  · ④ **按段组织**（不是按场景）：`client/lib/widgets/segments_view.dart` 以**段**为单位，卡片标题＝`第 N 段`，**场景作段属性**（`场景：xxx · 15s`）显示；段卡片常显**两档状态徽标**（`草稿档 已出/未产出`、`正片档 已出/未产出`）。
  · ⑤ **一份实现 / 不退化**：播放器只在 `preview_panel.dart`（`PreviewPanelState`：Player+VideoController+Video）；打包下载只在 `PackagingBar`；`download.dart` 的 `saveUrlToFile` 加 `onProgress`（单档与打包共用一份流式实现）；资产集/会话/日志/设置/任务删除/任务参考图**照旧**；不闪机制（`sync.dart` 结构签名）**未动**。
  · ⑥ **媒体 Range**：服务端 `lib/mediaRoutes.js:serveMedia` **本已支持** `Accept-Ranges` + 206 分段（`Range: bytes=a-b`，越界 416）——**本次无需改动**，HTTP 源可拖动/续传。
  · ⑦ **实跑证据（零提交 ComfyUI，队列 `GET /queue` 前后 running/pending 0/0）**：`flutter analyze`＝`No issues found!`；`flutter test` **66/66 全过**（新增 `test/preview_panel_test.dart` 5 条：视频区域**尺寸 > 0**、状态行如实、两档切换+缺档「未产出」、按段组织、打包下载紧挨面板下方；另把 v07 两条预览窗测试**改为面板测试**）。
  · **未做到/存疑（如实）**：① **真实解码画面本机未验证**——`flutter test` 环境不加载 libmpv，测试只断言视频区域尺寸 > 0 + 状态行（**"能真看到画面"需用户在真机上点「播放」确认**）；② `v2/data` 下当前**没有真实 mp4**（无 t5-live 任务），故未用真片回放；③ 「本机文件」源要求客户端与服务端同机（`dir` 为空则不提供该选项）。

- [x] 0.7.8 统一 URL 构造（逐段编码）+ 图片失败如实暴露 —— 2026-10-04 **本次零提交 ComfyUI**：
  · **起因（用户原话）**：「现在的**资产集**，以及**任务中的图片都是不能预览的**」。
  · **URL 构造口径（唯一一份实现：`client/lib/api.dart:_uri`）**：所有要 HTTP 取的资源地址都经它——路径按「/」分段、**逐段** `Uri.encodeComponent`（保留 '/' 作分隔符；**不**整串 `encodeFull`），query 的键与值也各自编码；host 一律用本实例的 `base`（＝客户端当前配置的服务端地址，含远端 `100.126.7.11`），**任何地方都不硬编码 127.0.0.1**。覆盖面：`/media/<jobId>/<相对路径>`（图片/视频/缩略图）、`/api/assets/<id>/file`、`/api/jobs/<id>/download?segment=&tier=`、`/download/all?tier=`、`/api/jobs/<id>/mediainfo?path=`（query 逐段编码）。**为什么必须显式逐段编码**：Dart 的 `Uri.parse`/`Uri.base.resolve` 只自动编码非 ASCII，对**文件名里合法、URL 里有特殊含义**的字符（空格 / `#` / `?` / `%` / `&`）会当成分隔符/转义 → 路径被切错；逐段编码可杜绝。`Api._get/_postJson/_putJson/_patchJson/_delete` 全部改收 `Uri`，路径不再字符串拼接。
  · **图片失败如实暴露（唯一一份实现：`client/lib/widgets/common.dart:NetworkImageBox`）**：全客户端 4 处 `Image.network`（资产集缩略图、任务参考图卡片、新建任务选图、每段参考图）统一改走它——`loadingBuilder` 显示「加载中…（百分比）」，`errorBuilder` 显示「**图片加载失败**」+ 该图 URL（截断 96 字符）+ 错误原因；内容放 `SingleChildScrollView` 里，小缩略图也不溢出、**绝不静默留白**。
  · **实跑证据（真跑；`flutter analyze`＝`No issues found!`、`flutter test` **83/83 全过**）**：新增 `test/url_encoding_test.dart`（① `mediaUrl` 中文/特殊字符逐段编码、`assetFileUrl`/`downloadUrl`/`downloadAllUrl`/`mediaInfoUrl` 编码且可解析还原；② 用构造出的 URL **真请求** `/media/t5-live/images/character-老周.png` → **HTTP 200、16,085,577 字节 == 磁盘**；`/api/assets/asset-a4649845/file`（中文名素材「汤叔/卖汤老头」）→ **HTTP 200、12,897,193 字节 == 磁盘 == meta.bytes**；③ base 换 `http://100.126.7.11:8790` → 构造出的 URL host 均为 `100.126.7.11`、不残留 `127.0.0.1`）+ `test/image_failure_test.dart`（④ 不存在的图 URL → 组件显示「图片加载失败」+ URL + 错误原因三段）。`/api/jobs/t5-live/assets`、`/api/assets`、`GET /api/jobs` 均 200 佐证服务端正常。
  · **根因如实修订**：**未复现「中文文件名导致取图失败」**——Dart 的 `Uri.parse`/`Uri.base.resolve` 会把中文自动 UTF-8 百分号编码；用**真实 `NetworkImage`** 加载 `character-老周.png`（本地 127.0.0.1 与远端 100.126.7.11，raw 与已编码两种 URL）**均解码成功（4798×2560）**。故「未编码」不是本次用户症状的**唯一/已证**原因；逐段编码真正防的是含 `#`/`?`/空格 等特殊字符的路径被切错（本版已护栏 + 单测覆盖）。**存疑见下**。
  · **未做到/存疑（如实）**：① 用户症状**无法在当前源码+当前服务端复现**（图片在真机 `NetworkImage` 层面可正常解码）——症状可能与用户所测**构建版本/环境**有关，或另有原因；本版按任务要求完成统一编码与"失败如实"兜底，**若用户仍看不到图，请把界面上的「URL + 错误原因」原文回传**以定位。② 段视图「参考图」取自 `refs.json` 的 `file` 字段，`t5-live` 的 `refs.json` 里 `file` 全为空 → 界面如实显示「未出图」（**这不是加载失败**，是上游未回写 file）；本次未动服务端。③ ComfyUI 零提交证据：本机节点 `http://127.0.0.1:8188/queue`＝**running 0 / pending 0**；远端 Tailscale 节点 `http://100.114.128.1:8188/queue` 观测到 **running=1**（既有任务，**非本次提交**——本次全程只发 GET，未调用任何 ComfyUI 提交接口）。

- [x] 0.8.0 缩略图可放大预览（大图查看，唯一实现 + 全入口接线）—— 2026-10-04 **本次零提交 ComfyUI**：
  · **起因（用户原话）**：「我知道能读取，但是问题是**不能放大预览**……我也能看到缩略图」——缩略图能显示，缺的是「点缩略图能放大看大图」。
  · **唯一一份实现** `client/lib/widgets/image_lightbox.dart`（`LightboxImage` 数据 + `showImageLightbox()` 打开 + `ImageLightbox` 组件）：
    **点击缩略图即打开**（不是 hover/右键）；内容＝`InteractiveViewer`（滚轮/双指缩放 + 拖动平移，`maxScale=8`）；
    底部「**适应窗口 / 1:1 原始像素**」切换（1:1 依真实像素换算缩放；尺寸未知时**如实保持适应窗口**、不假装）；
    信息条＝**图名 / 实际像素尺寸 / 文件大小 / 类型 / 用途**（**有就显示、没有就不显示该项，绝不编**）；
    **上一张 / 下一张**（按传入列表顺序；键盘 ← / →，`CallbackShortcuts` 在 `Focus` **外层**才接得到）；
    **关闭**＝Esc / 点背景 / 右上角按钮；**另存为**走服务端下载 URL + `download.dart` 流式落盘（成功/失败如实）；
    加载中＝`NetworkImageBox` 进度态，失败＝「图片加载失败 + URL + 原因」（与既有口径一致）。
  · **各入口接线（都复用上面这一份）**：`assets_view.dart`（资产集网格卡片缩略图 / 「任务参考图」页签缩略图）、
    `segments_view.dart`（每段参考图缩略图）、`new_job.dart`（「从资产集选图」缩略图）。
    **点击语义不矛盾**：资产集/任务参考图的卡片下载仍是**独立按钮**；选图卡片＝**点缩略图看大图、点卡片其余处仍＝选中/取消**（选中行为未退化）。
    视频播放器（`preview_panel.dart`）**不动**。
  · **实跑证据**：新增 `client/test/image_lightbox_test.dart`（12 条：①点击即打开×4 入口、②InteractiveViewer+maxScale>1+适应窗口/1:1 切换、③按钮与键盘左右切换、④Esc/点背景/关闭按钮三法、⑤另存为下载 URL 含逐段编码）。
    `flutter analyze`＝`No issues found!`；`flutter test` **96/97**——唯一 1 条失败＝既有 **live** 测试 `test/url_encoding_test.dart ②`（依赖已不存在的 `t5-live` 夹具目录 `v2/data/t5-live/images/character-老周.png`，`PathNotFoundException`；**与本次改动无关、非本次引入**）。
    版本提到 **0.8.0**（`client/pubspec.yaml` + `client/lib/update.dart:kClientVersion`），安装包见下。ComfyUI 队列 `GET /queue` 前后 running/pending **本地 0/0、远端 0/0**（全程只发 GET，未提交任何任务）。
  · **未做到/存疑（如实）**：①「真机上滚轮/双指缩放/拖动的手感」`flutter test` 环境无法验（测试只断言 `InteractiveViewer` 存在且 `maxScale>1`、切换按钮存在），**需真机点一次确认**；
    ②「另存为」的**文件选择器**与**真实落盘**在测试里无法跑（`file_picker` 平台通道），测试只断言传给下载接口的 URL 正确；**需真机点一次确认落盘**；
    ③ 1:1 口径按「1 图像素 ≈ 1 逻辑像素」换算，Windows 高 DPI 缩放下逻辑像素≠物理像素，未做 DPI 归一（如实说明）。

- [x] 0.8.1 超时按档可配 + **排队与生成分开计时 + 探活** + 总控轮数可配·外部故障如实停升级 —— 2026-10-05 **本次零提交 ComfyUI**：
  · 起因（用户实测 + 事故日志 `data/job-93a68a/log.ndjson`）：**「潜空间放大加 2 采，至少一个半小时」**；日志实证——第 1 段正片 **00:46 超时取消**、第 2 段被路由到「算力节点 2」（`100.114.128.1:8188`）**跑满 60 分钟超时（3601s）**；同时该节点队列 `running=1/pending=1`（**僵尸任务**，第 2 段排在它后面白等）；总控为此耗掉最后两轮、**撞 20 轮上限被停**。三处真问题：(a) 排队与生成混在一个**写死 60 分钟**里 → 正片真跑 90 分钟＋必然超时；(b) **不探活**（不知自己在排队/在跑/已被挤掉）只能傻等；(c) 总控轮数上限 20 太低。
  · **① 超时按档可配（唯一口径在 `lib/settings.js`）**：新增 `generation.draft.timeoutMinutes`（默认 **40**）、`generation.final.timeoutMinutes`（默认 **240**，≥用户实测 90 分钟＋留余量）、`generation.queueTimeoutMinutes`（**排队等待**独立上限，默认 **240**）。`resolveTier()` 输出该档 `timeoutMinutes`；`resolveQueueTimeoutMs(settings)` 输出排队上限（毫秒）。**写死的 60 分钟已彻底移除**：`lib/media.js` 里 `VIDEO_TIMEOUT_MS = 60*60*1000` 已删，出片两档超时一律读设置（grep 全仓 `60 * 60 * 1000` 仅剩 conductor 的"外部故障窗口 2 小时"，与超时无关）。
  · **② 排队与生成分开计时 + 每轮探活（唯一实现在 `lib/comfy.js:waitForHistory`）**：提交后每轮同时读 `/queue` 与 `/history/<id>`，区分 **pending（排队中）** 与 **running（生成中）**，各自独立计时（排队用 `queueTimeoutMinutes`、生成用该档 `timeoutMinutes`）；状态切换回调 `onPhase` → `lib/media.js:logWaitPhase` **如实落日志**（`phase:"queue"`「已进入节点队列：排队中」/ `phase:"generating"`「排队结束、开始生成（排队 X 分钟）」）。**探活**：从队列里消失且 `/history` 也没有 → **立刻如实失败**「任务已从节点队列消失且无产出（可能被挤掉/节点重启）」（不再傻等——直接消掉"白等 60 分钟"）；`/history` 里是 error → 回传节点原话。失败抛出的错误带 `.code`（`queue-lost`/`queue-timeout`/`generation-timeout`/`no-progress`/`execution-error`）与 `.timing`（`queueMs`/`generationMs`/`totalMs`）。**排队/生成时长写进 done/fail 事件与该次调用返回的记录**；客户端 `client/lib/log_mapper.dart` 翻成人话（**「排队 X 分钟 → 生成 Y 分钟」**，排队与生成是两件事）。
  · **③ 总控轮数可配 + 外部故障如实停升级**：新增 `agent.conductor.maxTurns`（默认 **40**，原写死 20）；唯一解析 `resolveConductorMaxTurns`（`lib/agentContext.js`），`lib/job.js:resolveTurnLimit`/`conductor.js`/`server.js`/`run.js` 一律走它（`--maxTurns` 仍可显式覆盖）。**外部故障结构化 + 熔断**（唯一实现在 `lib/conductor.js`）：`lib/media.js` 把**节点不可达 / 队列消失 / 长时间零进度**归类为 `externalFailure{kind,label,node,message}` 随工具结果回给总控（不靠它自己耗轮去查队列）；同一"故障种类@节点地址"在 **2 小时内重复 ≥2 次** → 程序**如实停下并升级**（`conductor:escalated` 事件，写明**哪台节点/什么现象/已试过什么/可选出路**），**不靠耗尽轮数才停**。保留既有口径：程序不代跑、不判 failed 糊弄、不弹人工确认门。
  · **单文件拆分（为守住 500/600 行）**：出片计算图构建与"这次跑了几步"的描述从 `lib/media.js` 拆到新文件 **`lib/videoWorkflow.js`**（`buildVideoWorkflow`/`describeTierNodeValues`/`describeVideoPipeline`/`resolveDurationSeconds`/`resolveFps`/`resolveSeed`/`FPS_NOTE`/`VIDEO_TEMPLATE`），`media.js` 原样再导出（对外口径不变，验证脚本仍从 `media.js` 取）。`media.js` 714 → **540 行**。
  · **实跑证据（`npm run v081` → `test/verify_v081_timeouts.mjs`，26/26 通过；全程零提交真实 ComfyUI）**：
    - ① 默认值 40/240/240、`agent.conductor.maxTurns=40`；改后解析读回 7/300/100 分钟/55；`upgradeSettings` 幂等补键（`generation.draft/final.timeoutMinutes`、`generation.queueTimeoutMinutes`、`agent.conductor`）；校验非法值被拒；`media.js`/`comfy.js` 已无 `VIDEO_TIMEOUT_MS` 与 60 分钟写死。
    - ② 本地 mock ComfyUI 三场景（**虚拟时钟**压缩长跑，见下）：(i) 排队 2 分钟 → 转执行：日志两条「已进入节点队列：排队中」/「排队结束、开始生成（排队 1 分钟）」，`queueMs=81000 > draft 超时 60000` 仍成功（**排队不计入生成超时**）；(ii) 生成 2 分钟 > draft 超时 1 分钟 → 按**该档**失败「生成超时（已生成 2 分钟，超过 1 分钟）」（不是 final 的 999 分钟），且**不含 externalFailure**（超时不归外部故障）；(iii) 进队 1 分钟后从队列消失且无 `/history` → **真实墙钟 1.6 秒内**立刻失败「任务已从节点队列消失且无产出…」，归类 `externalFailure.kind=queue-lost`。
    - ③ `final.timeoutMinutes=240` → 虚拟时钟跑 **90 分钟**仍成功、未被误判（旧写死 60 分钟会砍）。
    - ④ `maxTurns` 默认 40/可配；同一外部故障（queue-lost@mock 节点）重复第 2 次 → `escalated=true, turns=2 < 40`，事件原文含「哪台节点/什么现象/已试过/可选出路」。
    - ⑥ 真实节点只读探测 `GET /queue`（前后）：`127.0.0.1:8188` → **running 0/pending 0**、`100.114.128.1:8188` → **running 0/pending 0**（全程未 `POST /prompt`，mock 用法见脚本头）。
    - 回归：`flutter analyze`＝`No issues found!`；`flutter test` **96/97**（唯一 1 条失败＝既有 live 测试 `url_encoding_test.dart ②`，依赖已不存在的 `t5-live` 夹具，**非本次引入**）；`verify_v064_switches`/`verify_v071_assets`(14/14)/`verify_update`(17/17)/`verify_agent_context`(10/10)/`verify_settings`(25/25) 全过；`verify_v062_media` 1 条红、`verify_v062_tools` 2 条红、`verify_v07` 3 条红、`verify_t7_server` 12 条红 —— **全部因磁盘 `image.upscale=false` 或 `t5-live` 夹具已不存在**（数据/环境相关，非本次改动引入，详见交付报告）。版本提到 **0.8.1** 并打出安装包 `installer_output/H3剧情工作台_v2_Setup_0.8.1.exe`（24.04 MB）。
  · **未做到/存疑（如实）**：① "排队 10 分钟 / 生成 90 分钟"这类长跑用**虚拟时钟**（覆写 `Date.now`，由 mock 每次 `GET /queue` 推进固定步长）压缩成几秒，**断言的是计时口径而非真实墙钟**；真实 GPU 出片时长仍需真机验证。② 运行 `verify_settings.mjs` 会**把 `settings.json` 重置为迁移初值**（该脚本既有的破坏性收尾）——本次跑完后已**据运行前快照把用户配置原样恢复**（两算力节点、`image.upscale=false`、`draft-then-final` 等），并保留新增的 4 个键。③ "长时间零进度"仅在节点**确实上报过 progress** 后才判（避免误杀不报进度的节点），阈值 30 分钟，未经真机长跑验证。④ 外部故障熔断窗口固定 2 小时（常量，未做成设置项）。

- [x] 用户参考图：**回到「agent 能看到 → 只改提示词」的口径，撤掉程序化的登记/配对/裁决** —— 2026-10-05 **本次零提交 ComfyUI**：
  · 起因（用户原话）：「不要又往程序化的方向去……要确定的是 **agent 能不能看到**，能看到就要告诉他……**只要是出现人物，就一定要用我给的图**；不是全部都要用，是**出场人物**……如果程序能正常看到就只需要改提示词就行了」。
  · **先证实「agent 能看到」（wire 级证据，不是"代码里写了"）**：新增 `test/verify_user_refs_vision.mjs`，起本地 mock LLM（`/v1/messages`）**拦截真实请求体**，用真实 `data/job-93a68a/uploads/` 的 3 张图（半大小女孩 / 宗馨薇-骨架义体 / 雾港街道）做输入。结论：**agent 能看到用户给的图**——`roles`/`scenes`/`props`/`enrich` **四个 agent 的请求里各挂 3 张 anthropic `image` 块**（base64），wire 解出字节 149880 / 178315 / 227039，与程序 `imageMeta` 逐张一致、其原图字节 5057172 / 4430802 / 16101634 与磁盘 3 张逐一一致。挂图通路**未改**（唯一实现 `lib/llm.js` 的 `prepareImage/attachImages` + `state.js:listUploadedImages`，四 agent 每轮最多 4 张；本任务 3 张全部挂上，无遗漏）。
  · **撤掉程序化层（用户明确要求，回退上一会话的未完成改动）**：删除 `lib/userRefs.js`（`userRefs.json` 登记 `syncUserRefs`、表采用映射 `applyUserRefsToTable`、名字匹配/裁决 `unmatchedUserRefs`、跳过生成 `isUserProvided`）；`tools.js`/`enrich.js`/`conductor.js`/`server.js`/`media.js` 里对它的调用与返回字段一并移除。改为**只读事实** `lib/userRefFacts.js`（`listUserRefFacts`/`userRefFactsText`：现读 `uploads/` + `uploads/_library-refs.json` 列出「名字/类别/文件」，**无中间文件、不配对、不裁决、不跳过生成**）。
  · **只改提示词（"该用哪张图"交 agent 判断）**：`prompts/agents/roles.content.txt`、`scenes.content.txt`、`props.content.txt`、`enrich.txt`、`prompts/conductor.txt` 各写清同一口径（注：2026-10-10 起角色/场景/道具改两步式，规则落在 `*.content.txt`；旧单步 `characters.txt`/`scenes.txt`/`props.txt` 已于 2026-10-11 审计删除）——① **用户提供了图的人物/场景，只要出场就必须用用户那张**（该条 `image.file` 指向清单路径 + `source:"user"` + `prompt` 留空，不另生成）；② **不是所有图都要用**（没出场就不用，如实说明"本段没有该人物出场"**不算错**）；③ **唯一需要判断的**是"同一人物/场景在**同一段内**装束或状态变化"时选哪张，其余一律用用户图；④ **不对已采用用户图的条目重复出图**（**仅提示词口径**，无程序跳过）。enrich 的 `unusedUserRefs` 程序字段删除（改在 `notes` 里如实说明）。
  · **验证（`node test/verify_user_refs_vision.mjs` → 22/22 通过；全程零提交 ComfyUI）**：① 四个 agent 请求图片明细见上（张数/字节 vs 磁盘对照）；② mock 模型按新提示词返回 → `roles.json` 宗馨薇 `image.file=uploads/宗馨薇-骨架义体.png`+`source:"user"`、`scenes.json` 雾港街道同理、`segments/1/refs.json` 解析到这两张用户图（**全程无任何程序化配对/裁决**）；③ 反例：`tools.js` 已无 `applyUserRefsToTable/unmatchedUserRefs`、`lib/userRefs.js` 已删除。
  · 回归：`verify_t1_t2` 五项全过、`verify_t3` 五项全过（均真跑真实 LLM）、`verify_v071_assets` 14/14、`verify_agent_context` 10/10；`flutter analyze`＝`No issues found!`；`flutter test` **98 通过 / 1 失败**——唯一失败＝既有 live 测试 `url_encoding_test.dart ②`（依赖已不存在的 `t5-live` 夹具，**非本次引入**，且本轮**零 client 改动**）。
  · **版本**：本轮只动服务端 `v2/lib/` 与 `v2/prompts/`，**无 client 改动 → 未提升版本、未打包**（客户端仍 `0.8.2+1`）。
  · **未做到/存疑（如实）**：① "同一人物多张装束图、某段该选哪张"是**内容判断**，mock 只证明"链路走得通"，**真实效果要真机跑一段才能确认**；② 第①项 wire 证据用的是**本地 mock LLM**（请求体组装走的是与真实端点同一份 `lib/llm.js`，差异仅在响应）；③ 真实算力节点 `100.114.128.1:8188` 探测时 `running=1/pending=0`——**非本轮提交**（本轮未 `POST /prompt`，全程 mock），疑似既有僵尸任务，未处置。

- [x] 0.8.3 废掉"固定轮数硬上限"，改为**无进展熔断**（长任务不再被轮数掐死）—— 2026-10-05 **本次零提交 ComfyUI**：
  · 起因（用户原话）：「操了，**30 多段的你给我 20 轮决策**？？？」——事故日志 `data/job-93a68a/log.ndjson` 实证：某任务 **32 段**，总控只跑 **20 轮**就撞上限被程序停（`job | stopped | 达到最大轮数 20 仍未 done`）。每段至少要 `enrich → qc:segment → 出图 → 出片(草稿/正片)` 若干步，**20 轮根本不可能跑完 32 段**；v0.8.1 把默认从 20 提到 40 仍是**错误的修补**（40 也远不够）——本版把"固定轮数硬上限"整个废掉。
  · **① 停止口径改为"无进展熔断"（唯一解析处 `lib/agentContext.js`）**：设置 `agent.conductor.stallTurns`（**连续无进展轮数**，默认 **6**，范围 2~100）+ `agent.conductor.maxTurns`（**可选绝对值保险，默认 0＝不限制**，范围 0~5000；仅 >0 时作硬上限）。**写死的 20 已彻底移除**（grep 全仓 `达到最大轮数 20`/写死 20 无残留）。`resolveConductorTurnLimit({agentSettings, override, segmentCount})` 是**实际轮数上限的唯一解析处**：`maxTurns=0` → `unlimited`（只要有进展就一直跑）；`maxTurns>0` → 上限＝`max(maxTurns, floor)`，**floor = 12 + 6×段数**（段数多时按段数放大的下限，公式写死在这一处、注释与文档一致、**日志 `conductor:turn-limit` 里如实打印"本轮上限按段数放大为 N"**）。`resolveTurnLimit`（`lib/job.js`）退化为"轮数基线"口径（CLI `--maxTurns` 优先）；`server.js`/`conductor.js`/`job.js` 一律走上面这唯一处。
  · **② "有进展"＝结构性事实，唯一判定处 `lib/progress.js`**：指纹＝**任务目录里产物的 `相对路径 → 字节数`**（出现新文件 / 已有文件字节数变化 / 文件被删除＝有进展），**排除 `log.ndjson` 与 `sessions/` 这两类每轮都写的簿记**（否则每轮都会被误判）。程序**只判"有没有新东西落地"、不读内容、不判好坏**；**失败的调用不算进展**（失败不落产物 → 指纹不变；同一种失败重复出现 → 连续无进展照常累计）。总控**每轮**落一条 `conductor:progress`（含 `progressed` + `evidence`「本轮有/无进展：新增 3 项（…）；累计无进展 0/6」）。**连续 `stallTurns` 轮无进展 → 如实停下 + 升级**（沿用 `conductor:escalated` 口径，标题 `reason:"连续无进展"`，正文含**已完成/总段数**、**卡在哪（哪几轮连续无新产物、未出片的段号）**、**已试过（最近各轮的调用与失败计数）**、**可选出路**）——**不判 failed、不弹人工确认门、程序不代跑**。
  · **③ 成本口径纠正（为什么不再用固定轮数）**：出片一次十几分钟，**真正的成本是 GPU 时间、不是总控轮数**。总控轮次只花一点 LLM 调用；用固定小轮数限制去"省成本"，实际是在**牺牲长任务的正确性**（32 段必被拦腰砍断）。所以本版改成：**只要每轮产生新的结构性进展，就让总控一直跑**（32 段给足几百轮也无妨），只有**连续若干轮毫无进展**时才停——那时停是有据可依的（卡住了），不是"轮数到了"。
  · **实跑证据（`npm run v083` → `test/verify_v083_progress.mjs`，23/23 通过；全程零提交 ComfyUI，只用本地 mock LLM）**：
    - ① mock"每轮都写一份新产物"的长任务 → **跑到 131 轮才 done**（`done=true turns=131`），`conductor:progress` 131 条全 `progressed=true`，**无任何 `max-turns` 事件**（不被轮数停）；`turn-limit` 事件原文「轮数不限制（agent.conductor.maxTurns=0）：只要有结构性进展就继续跑，连续无进展才熔断」。
    - ② mock"连续什么都不产出"（`calls:[]`）→ **第 6 轮如实停+升级**（`escalated=true stalled=true turns=6`），事件原文含「已完成 0/0 段（正片档成片）」「卡在哪：第 1~6 轮连续无新产物」；把 `stallTurns` 改成 **3** → **第 3 轮就停**（行为跟着设置变）。
    - ③ mock"同一失败重复"（`call_media` 对一个表里没有的条目，确定性 `ok:false`、非外部故障）→ 6 轮全 `progressed=false`、`evidence:"无新产物落地"`，**第 6 轮如实停下**；升级事件「已试过」如实带每轮调用与「其中 1 个调用失败」。
    - ④ 32 段 + `maxTurns=50` → 日志如实打印「本轮上限按段数放大为 **204**（基线 50，段数 32，公式 max(基线, 12+6×段数)）」；`maxTurns=0` → `unlimited=true`（不限制）。
    - ⑥ 真实节点只读探测 `GET /queue`（前后）：本机 `127.0.0.1:8188` → **0/0**；远端 `100.114.128.1:8188` → 前后均 `running=1/pending=0`（**非本次提交**：全程只发 GET，未 `POST /prompt`）。
    - 回归：`flutter analyze`＝`No issues found!`；`flutter test` **98 通过 / 1 失败**（唯一失败＝既有 live 测试 `url_encoding_test.dart ②`，依赖已不存在的 `t5-live` 夹具，**非本次引入**）；服务端回归 `v081`(26/26)、`v083`(23/23)、`verify_agent_context`(10/10)、`verify_settings`(25/25)、`v064`、`v071`(14/14)、`verify_update`(17/17) 全过。版本提到 **0.8.3** 并打出安装包 `installer_output/H3剧情工作台_v2_Setup_0.8.3.exe`。
  · **未做到/存疑（如实）**：① "进展"按**字节数**判——**内容变了但字节数恰好相同的改写会被漏判为"无进展"**（例如把某表里等长的两个字段互换顺序）；覆盖的是"新文件 / 字节数变化 / 删文件"，未做内容哈希（避免对几十 MB 的图/片逐轮哈希）。② 只有在 `maxTurns>0` 时才有硬上限，`maxTurns=0`（默认）下若总控**每轮都恰好产出一个无关紧要的新文件**，熔断**不会触发**（会被判为"有进展"）——这是"程序不判内容好坏"的必然代价，靠总控提示词自律；已覆盖"毫无产出 / 失败重复"两类，**未覆盖"低质但持续的产出"**。③ 长跑用 mock LLM（真 LLM 不可控），断的是**控制流与判定口径**，不是真机 32 段的墙钟耗时。④ upgradeSettings 会把"未在 `_meta.editedKeys` 记为用户改过的 `maxTurns=40`"一次性纠正为 `0`（识别 v0.8.1 写下的程序默认值）——**手改过文件、没走面板的用户**若恰好填 40 也会被纠正为 0（走面板改的已记 `editedKeys`，不受影响）。

- [x] 0.8.4 正文起始时间入口 + 用户图必须被引用 + 命名漂移收口 + 续跑/介入 —— 2026-10-05 **本次零提交 ComfyUI**：
  · ① **正文起始时间（任务级设置，用户指定）**：唯一事实来源 `v2/data/<jobId>/jobSettings.json` 的 `storyStartTime`；唯一实现 `lib/jobSettings.js`（`loadJobSettings`/`saveJobSettings`/`resolveStoryStartTime`/`storyStartTimeFactText`）。**用户不填就如实标「未指定」——绝不默认昼夜**。入口：新建任务可填（客户端 `widgets/new_job.dart`）＋ 运行中/停下后可改（`PUT /api/jobs/<id>/settings`，客户端任务视图「修改起始时间」）。该事实进了 `scenes`(提取)/`enrich`/`qc:segment` 的输入与总控开局事实（`POST /api/jobs` 带 `storyStartTime`）。
  · ② **时间线随正文变（不程序推算）**：起始时间只用用户那一项；此后以**各段原文描述**为准（原文写"天亮了/入夜了"就跟着变）；原文无依据如实标「原文未写明」。口径写进 `enrich`/`scenes`/`qc:segment`/`conductor` 提示词；**无任何程序化时间轴**。
  · ③ **用户图必须被引用**：`enrich` 对"用户给了图的人物/场景"出场即必须引用（人物/场景**同一强度**）；`qc:segment` 增加判据"用户给了该主体图、该主体出场却没引用 → 判需修正/如实升级"，输入带上【用户参考图清单】。场景图夜景即由**用户图**承载（非程序默认）。
  · ④ **命名漂移收口**：`enrich` 输入改为"段表场景名 + **完整场景表**"，由它**按内容**对齐（用表里的名字引用）或如实写进 `missing`；**程序不做任何名字匹配**（agent 不引用时 refs 不会自动补）。`segment` 提示词写明场景表并行未就绪时的口径。
  · ⑤ **续跑**：`POST /api/jobs/<id>/resume`（`lib/job.js:resumeJob`）从当前状态接着跑（不重写 `story.txt`；**已完成产物不重做**——总控依据启动时 state 快照决定）；正在跑 → **409 如实拒绝**（不启第二个总控）；不存在 → 404。
  · ⑥ **人工介入**：`POST /api/jobs/<id>/directives`（`lib/directives.js`，落 `directives.json`）；总控**每轮**读未消费指令注入本轮输入、LLM 成功后标记消费（失败不消费，下一轮重带）；任务没在跑时先存着，续跑第一轮带上。只读视图 `GET /api/jobs/<id>/directives`；`GET /api/jobs` 汇总含 `storyStartTime`/`directives`/`stopReason`/`attention`（停止原因与待处置事项**复用既有 log 事件**，`lib/jobSummary.js`；任务列表/详情汇总拆到 `lib/jobList.js` 以守住单文件行数）。
  · **客户端**（`widgets/segments_view.dart` + `widgets/job_actions.dart` + `models.dart`/`api.dart`）：新建任务填「正文起始时间」；任务视图顶部状态条显示 **停止原因** + 正文起始时间（+修改）+ 待处置事项（只读）+「继续任务」+「介入」；结果**如实提示**（服务端原话直接显示）。日志人话新增 `resume`/`directive`/`settings`/`conductor:directives`（`log_mapper.dart`）。
  · **实跑证据（`npm run v084` → `test/verify_v084.mjs`，30/30 通过；全程零提交真实 ComfyUI，只用本地 mock LLM）**：① 指定"夜晚" → `scenes`/`enrich`/`qc:segment`/总控开局事实四路输入均含【正文起始时间（用户指定）】夜晚；不指定 → 四路均为「用户未指定（请勿自行假定昼夜）」且无任何具体昼夜值。② 起始=夜晚 + 本段原文「天亮了」→ 输入同时含两者、处理结果按原文写白天；原文无依据 → 如实标「原文未写明」。③ 用户给场景图+该场景出场 → `refs.json` 含该场景且 `file=uploads/夜景巷子.png`、`source=user`（夜景依据来自用户图）；该场景出场却没引用 → `qc:segment` 如实升级（`qc-escalation` 落盘）。④ 段表「西区巷子」vs 场景表「酸雨下的巷子」→ 按内容对齐到表里名字；agent 不引用时 refs 不自动补（无程序硬配）；真新场景 → 如实进 `missing`。⑤ 续跑 200 + 重复 409 + 不存在 404；turn-1 事实含已完成产物 `segments/3/video.final.mp4`。⑥ 指令落盘 → 下一轮总控输入含指令原文 + 标记消费 + `conductor:directives` 日志。
  · **版本**：客户端提到 **0.8.4**（`client/pubspec.yaml` + `client/lib/update.dart:kClientVersion`）。
  · **未做到/存疑（如实）**：「时间随正文变」「场景名按内容对齐」「该不该用用户图」都是**内容判断**，wire 测试证明的是"事实与规则确实到了 agent 输入"与"链路走得通"，**真实效果要真机跑一段才能确认**。

## 6. 设置项清单（v2/settings.json，唯一一份）

> 分五组（模型 / 出图 / 出片 / 算力节点 / 其他；另有一组 `agent` 为 agent 运行参数，不在客户端主分组里）。
> 「真生效」栏如实标注；**不生效的项一并写明原因**，不假装生效。
> 来源：`迁移` = 首次运行从旧 `data/settings.json` 迁来的初值；`v2 新` = v2 新增项的默认值。

### 模型（`llm`）
| 名字（UI） | 设置键 | 默认值 | 作用 | 真生效 |
|---|---|---|---|---|
| 接口地址 | `llm.baseUrl` | 迁移 | LLM 请求基址 | ✅ 下一次 LLM 调用实际打到该地址（日志 `endpoint`） |
| 接口密钥 | `llm.apiKey` | 迁移 | 鉴权 | ✅ |
| 接口格式 | `llm.apiFormat` | 迁移（anthropic） | OpenAI / Anthropic 二选一 | ✅（也决定传图用 image 块还是 image_url 块） |
| 主模型 | `llm.model` | 迁移 | 主调用模型名 | ✅ 日志 `requestedModel` 即它 |
| 质检·逻辑模型 | `llm.logicModel` | 迁移 | 逻辑/质检用模型 | ⚠️ **暂不单独生效**：v2 所有 agent 调用都走 `llm.model`（`role` 只区分思考开关），没有单独用 logicModel 的调用路径 |
| 请求超时 / 最大并发 / 温度 / token / 思考预算 | `llm.timeoutMs` / `maxConcurrency` / `temperature` / `maxTokens` / `thinkingBudgetTokens` | 迁移 | 采样与并发参数 | ✅ |
| 全局关闭思考 / 主模型开思考 / 逻辑模型开思考 | `llm.disableThinking` / `llm.mainReasoning` / `llm.logicReasoning` | 迁移 | 思考开关 | ✅ |

> **没有单独的视觉模型设置**（用户明确不要）：所有模型都支持视觉，**传图机制见 `lib/llm.js`**。
> 调用链（`agentSession.askAgent` → `llm.callLlm`）传 `images:[本地图片路径]`：本地图先用 ffmpeg 缩放/压缩成 JPEG（长边 ≤1536px、单张压到 ≤3.5MB）再按 `apiFormat` 组装（Anthropic `image` 块 / OpenAI `image_url` base64 块）；**图片读不到/处理失败如实抛错**。
> 实际挂图处：`roles`/`scenes`/`props`/`enrich` 子 agent 自动带上该任务 `uploads/` 里最多 4 张用户上传参考图。

### 出图（`image`）
| 名字（UI） | 设置键 | 默认值 | 作用 | 真生效 |
|---|---|---|---|---|
| 启用放大 | `image.upscale` | v2 新（true） | 走不走放大链路 | ✅ 关＝摘掉放大链、VAE 解码直出（成图尺寸＝设定尺寸） |
| 生图步数 | `image.steps` | v2 新（8） | 出图采样步数（三类图统一） | ✅ 真写进模板 KSampler.steps（角色 `image_role_sheet.json` 节点 307、场景/道具 `image_scene.json` 节点 121）；**注意：场景/道具模板原为 6 步，现在统一用该值** |
| 角色定妆图 宽/高 | `image.sizes.character.width/height` | v2 新（1920×1024） | 基础生成尺寸 | ✅（模板 297/310 常量节点） |
| 场景底图 宽/高 | `image.sizes.scene.width/height` | v2 新（1920×1024） | 同上 | ✅（模板 95/96） |
| 道具单品图 宽/高 | `image.sizes.prop.width/height` | v2 新（1920×1024） | 同上 | ✅（模板 95/96） |

> 出图走哪台机器：见「算力节点」（`roles` 含 `image`）。旧字段 `imageComfyui.baseUrl` 仅作**默认节点**兼容（迁移时已并进 `compute.nodes`），不再从面板单独改。

### 出片（`generation`）
| 名字（UI） | 设置键 | 默认值 | 作用 | 真生效 |
|---|---|---|---|---|
| 默认每段时长（秒） | `generation.defaultDuration` | 迁移（15） | 分段**没给** `estSeconds` 时的兜底时长 | ✅ 优先级：分段 `estSeconds` **优先**，没有才用它 |
| 画幅 | `generation.aspectRatio` | 迁移（16:9） | 分辨率选择器的画幅 | ✅（模板 26/27 `aspect_ratio`） |
| 草稿档 宽/高/步数 | `generation.draft.{width,height,steps}` | v2 新（832×480 / 10 步） | 出片草稿档（只跑粗采）的分辨率+采样步数 | ✅ 真写进模板：步数→节点 22；分辨率→节点 26（`megapixels = 宽×高/1e6`），条件节点 960 直接吃 26。**注：分辨率节点是 `ResolutionSelector`（吃 aspect_ratio+MP），实际像素由画幅决定、宽高按乘积生效，非逐像素精确** |
| 正片档 宽/高/步数 | `generation.final.{width,height,steps}` | v2 新（1024×576 / 2 步） | 出片正片档的**基础分辨率** + 二次采样步数 | ✅ **真生效**：分辨率写进精修分辨率节点 27、并让条件节点 960 的 width/height 吃 27（**基础分辨率由 `final.*` 决定**）；步数写进节点 23。正片档跑**完整两步**（潜空间放大 → 二次采样），见下面两条。**注：实际像素由画幅决定、宽高按乘积生效；成片像素 ≈ 基础分辨率 × 放大倍率** |
| 草稿档 生成超时（分钟） | `generation.draft.timeoutMinutes` | v2 新（40） | 草稿档**生成**墙钟上限（排队另算） | ✅ **真生效**：`resolveTier().timeoutMinutes` → `media.js` 传给 `waitForHistory` 的 `timeoutMs`（**只计"生成中"的时长**） |
| 正片档 生成超时（分钟） | `generation.final.timeoutMinutes` | v2 新（240） | 正片档**生成**墙钟上限（排队另算）；240 ≥ 用户实测 90 分钟＋留余量 | ✅ **真生效**：同上（原写死 60 分钟已删） |
| 排队等待超时（分钟） | `generation.queueTimeoutMinutes` | v2 新（240） | **排队等待**的独立上限（与生成超时分开计时） | ✅ **真生效**：`resolveQueueTimeoutMs()` → `waitForHistory` 的 `queueTimeoutMs`（只在"排队中"计时；超了如实报"排队等待超时"） |
| 正片档 潜空间放大开关 | `generation.final.useLatentUpscale` | v2 新（true） | 是否做潜空间 3D 放大（节点 810 + 811 合并） | ✅ 关＝811 的 `video_latent` 直接吃 809（不放大）；此时倍率项不生效。见下方「四种组合」 |
| 正片档 潜空间放大倍率 | `generation.final.latentUpscale` | v2 新（1.5） | 潜空间 3D 放大倍率 | ✅ **仅当 `useLatentUpscale=true` 时生效**：真写进节点 810 的 `mode="scale by multiplier"` / `mode.scale`；放大后的潜空间经 811 合并 → 精修 45 → 解码 46，**成片像素 ≈ 基础分辨率 × 倍率**（见验证 ffprobe）；开关关掉时该项置灰、不生效 |
| 正片档 精修二次采样开关 | `generation.final.useSecondPass` | v2 新（true） | 是否做精修二次采样（节点 23 调度 + 45 采样） | ✅ 关＝解码 46/47 直接吃上游（跳过后 45/23）；此时步数/denoise 项不生效。见下方「四种组合」 |
| 正片档 二次采样 denoise | `generation.final.denoise` | v2 新（0.2） | 二次采样（精修）去噪强度 | ✅ **仅当 `useSecondPass=true` 时生效**：真写进节点 23 的 `denoise`（23 喂精修采样器 45）：0.2＝只轻微重采样、不推翻粗采结果；开关关掉时该项置灰、不生效 |
| 启用转场 | `generation.transitions` | v2 新（true） | 是否做转场环节（转场设计 + 需要时出转场图） | ✅ 每轮作为【转场环节】事实注入总控（`conductor.js` 的 `transitionsFactText`）；关掉则总控不起 `transitions` 子 agent、不出转场图 |
| 出片计划 | `generation.renderPlan` | v2 新（`final-only`） | 逐段出哪几档：`final-only`＝只跑正片档；`draft-then-final`＝先草稿档预览、再正片档成片 | ✅ 每轮作为【出片计划】事实注入总控，由总控据此发 `call_media(video, tier)`；两档产物分开落盘（草稿→`video.draft.mp4`，正片→`video.final.mp4`） |
| fps | `generation.fps` | v2 新（24） | 帧率 | ✅ 真写进模板 4 处（150/72/48/970）；⚠️ **实验性**：H3 原生 24fps，非 24 会同时改帧数与播放帧率，不保证画面质量 |

> 出片走哪台机器：见「算力节点」（草稿档→`roles` 含 `draft`；正片档→含 `final`）。旧字段 `comfyui.baseUrl` 仅作**默认节点**兼容。

#### 正片档「潜空间放大 / 精修二次采样」两个独立开关的四种组合（v0.6.4）

档位 → 支路 → 节点 的映射**唯一实现在 `lib/media.js` 的 `buildVideoWorkflow`**；启停**只改接线/引用、不删模板节点**（不用的支路不再被下游引用，ComfyUI 只执行输出可达的节点）。草稿档行为不变（本来就不含这两步）。

| `useLatentUpscale` | `useSecondPass` | 接线 | 效果 | 产物差异 |
|---|---|---|---|---|
| true（默认） | true（默认） | 809 → 810（×`latentUpscale`）→ 811 → 45（← 23）→ 解码 46/47 | 完整两步：先潜空间放大、再在放大后的潜空间上精修二次采样 | 成片像素 ≈ 正片档基础分辨率 × 倍率（默认 1024×576 × 1.5 ≈ 1536×864） |
| true | false | 809 → 810（×`latentUpscale`）→ 811 → 直接解码（46/47 ← 811） | 只放大、不精修 | 成片像素 ≈ 基础 × 倍率；**少一次 2 步/0.2 的精修采样** |
| false | true | 809 → 811（`video_latent` 吃 809，不放大）→ 45（← 23）→ 解码 | 只做精修二次采样、不放大 | 成片像素 ≈ 正片档基础分辨率（不放大）；仍有精修采样 |
| false | false | 809 → 直接解码（46 ← 809[0]、47 ← 809[1]） | **不放大、不精修，等同直出**（按正片档分辨率粗采直出） | 成片像素 ≈ 正片档基础分辨率；**日志与设置面板会如实标注"等同直出"** |

> 出片日志的 `pipelineNote`（唯一实现在 `lib/videoWorkflow.js:describeVideoPipeline`，`media.js` 再导出，客户端 `log_mapper.dart` 原样展示；v0.9.5 改口径）**先写正片定义、再逐项标两个可选增强的开/关**，例：`正片档：1024×576、10 步；潜空间放大＝未启用；二次采样＝未启用`、`正片档：1024×576、10 步；潜空间放大＝已启用（1.5×）；二次采样＝已启用（denoise 0.2）`。**绝不把可选增强写成正片的固有描述**（见 §15）。
> 迁移兼容：旧 `settings.json` 缺这两键 → 默认 `true`（`resolveTier` 的唯一口径：`t.useLatentUpscale !== false`），构建出的工作流与开启前完全一致。

### 算力节点（`compute.nodes`）
> 每项：`{id, name, baseUrl, roles:["draft"|"final"|"image"], enabled, maxConcurrency}`。**节点选择只有一份实现（`lib/nodes.js`）**：组内优先空闲（`/queue` running/pending 为空 && `/system_stats` 能通＝结构判断）；组内都忙→选队列最短并如实标注"排队中"；组里有离线节点→只用在线节点并写明谁离线；**组为空→回退任意可用节点并如实标注"已回退到 X，原因 Y"**；组内全离线/全盘无可用→如实报错（不瞎切）。
| 接口 | 说明 |
|---|---|
| `GET /api/compute/nodes` | 每节点**实测**：`online` / `idle` / `queueRunning` / `queuePending` / `error`（只读） |
| `PUT /api/settings` 的 `compute.nodes` | 节点增删改（结构校验在 `settings.js`：id 唯一、baseUrl 合法、roles ⊆ draft/final/image、maxConcurrency 1~16） |
> 旧字段 `comfyui.baseUrl` / `imageComfyui.baseUrl` 作为**默认节点**兼容，迁移时已并进 `compute.nodes`（地址相同则合成一个多角色节点），**不丢**。
> 每轮总控输入里会**刷新注入**「当前可用算力节点（名字/用途/是否空闲/队列长度）」事实（`conductor.js`，节流 3 秒；同时落 `compute:facts` 日志）。

### 其他
| 名字（UI） | 设置键 | 默认值 | 作用 | 真生效 |
|---|---|---|---|---|
| 固定随机种子 | `other.seed` | v2 新（null＝随机） | 图/片固定种子 | ✅ 真写进种子节点（图 KSampler / 片 19，`null`＝随机） |
| 日志级别 | `other.logLevel` | v2 新（info） | 日志级别 | ⚠️ **暂不生效**：v2 `log.ndjson` 是全过程如实记录、暂无级别过滤；仅登记、可配 |
| 更新：自动检查 | `update.autoCheck` | v2 新（true） | 客户端启动后 + 每 6 小时是否自动查新版本 | ✅ 客户端 `main.dart:_checkUpdate` 每次检查前先读它；关掉则跳过（手工「检查更新」入口不受影响） |

### 上下文（客户端「上下文」分组；内部键不进主分组逻辑）
| 名字（UI） | 设置键 | 默认值 | 作用 | 真生效 |
|---|---|---|---|---|
| 导演上下文上限 | `agent.context.conductor` | 131072 | 导演（id=`conductor`）上下文上限 | ✅ 唯一解析处 `settings.js:resolveAgentLimits`；`agentSession.js:askAgent` **按「当轮总量」判定**（见下） |
| 导演压缩起点 | `agent.compressAt.conductor` | 100000 | 导演**当轮总量**达此字符数 → 由它自己写摘要 | ✅ 同上 |
| 子 agent 上下文上限 | `agent.context.default` | 65536 | 其余子 agent 的上下文上限 | ✅ 同上 |
| 子 agent 压缩起点 | `agent.compressAt.default` | 50000 | 子 agent **当轮总量**达此字符数 → 由它自己写摘要 | ✅ 同上 |
| 当轮事实预算降级开关 | `agent.trimFacts` | v0.9.2 新（true） | 当轮输入仍超上限时，允许把带路径的大块结构化产物降级为「摘要+路径」（不静默丢弃）；关掉则超限直接如实停下升级 | ✅ 唯一判定 `agentSession.js:askAgent`，降级实现 `agentBudget.js`；关掉即不做降级 |
| 导演连续无进展轮数 | `agent.conductor.stallTurns` | v2 新（6） | 连续这么多轮**没有结构性进展**（没有新产物落地/状态前移）→ 总控**如实停下 + 升级** | ✅ 唯一解析 `agentContext.js:resolveConductorStallTurns`；判定在 `progress.js`（唯一处），停与升级在 `conductor.js` |
| 导演轮数上限 | `agent.conductor.maxTurns` | v2 新（0） | **0 = 不限制（推荐）**；>0 时作为可选绝对保险，且段数多时按公式放大下限 `max(值, 12+6×段数)` | ✅ 唯一解析 `agentContext.js:resolveConductorTurnLimit`（含按段数放大的下限，日志 `conductor:turn-limit` 如实打印）→ `job.js`/`conductor.js`/`server.js`/`run.js`（`--maxTurns` 仍可显式覆盖为基线） |
| 按 agent 覆盖 | `agent.context.byAgent` / `agent.compressAt.byAgent` | {} | 按 agent id 覆盖（缺省落该角色值） | ✅ 同上 |

> 【单位口径，如实】以上一律按**字符**近似：1 汉字 ≈ 1 token 的**保守估计**（英文/数字更少），**不是**精确 tokenizer 计数（本仓库不引 tokenizer）。旧单值键 `agent.compressAtChars` 已废弃（`upgradeSettings` 一次性转换后删除）。
>
> 【当轮输入总预算（v0.9.2）】判定**唯一在 `agentSession.askAgent`**，口径/降级实现**唯一在 `lib/agentBudget.js`**：
> **当轮总量 = system + 会话历史（含最新摘要，按实际发出的 messages 计） + 本轮 newFacts 拼接字符数**。判定顺序：
> ① 总量 ≥ `compressAt` → **该 agent 自己**写摘要压缩历史（程序不截断）；
> ② 压缩后仍 ≥ `contextLimit` → 对**当轮 facts**做预算处理：只把**带 `path`**的事实从「内联全文」换成「**结构摘要 + 落盘路径**」（结构摘要只统计条数/字段名/类型，不改写内容），省略一律**明写 + 留痕**（事件 `facts-trimmed`），并在事实文本里写清「完整内容请用 read_file 读取 &lt;path&gt;」；
> ③ 处理完仍 ≥ `contextLimit` → **如实停下并升级**（错误写清"需要 N 字符 / 上限 M 字符 / 各部分占用"），**不把超限请求发出去**。
> 不能读文件的 agent（`roles`/`scenes`/`props`/`segment` 等纯生成类）**不做**「摘要+路径」降级（否则等于让它读一个它读不到的文件）——超限即如实停下升级。
> 带 `path` 的事实来源：`pipelineFacts.js`（`script.json`/`style.json`/`sound.json`/`dialogue.json`）与总控开局「用户原文」（`story.txt`）。

## 7. 资产集＝全局素材库（**与任务解耦**）＋ 任务参考图（两个概念）

> 用户原话：「资产集和任务为什么他妈要绑定，那只是**方便我新建任务的时候一次性选图**的东西」。所以：
> **资产集是用户自己的素材库**——跨任务、独立存在、**不属于任何任务**；任务是**引用**它（新建时多选，把选中的素材**复制**进任务 `uploads/`）。
> 与它相对的是**任务参考图**（某任务 uploads/ + 各表 `image` 引用；属于那个任务、随任务生死）——两者**分开显示、别混**。

### 7.1 目录与 meta.json（唯一一份实现：`v2/lib/assets.js`）

```
v2/data/_assets/<assetId>/   资产集（全局素材库；**与任务目录 v2/data/<jobId>/ 平级、互不隶属**）
  <filename>                 素材原图（上传/收纳进来的图）
  meta.json                  该素材的元数据（**唯一一份**）
v2/backups/deleted-assets/<时间戳>/<assetId>/   **【已撤销，见 0.7.5】** 删除素材时的旧归档位置（曾整目录 + _deleted.json、可恢复）；现改为**直接删除、不归档、不可恢复**，目录已清理
```

`meta.json` 字段：`id` / `name`（素材名，可改） / `kind`（`character|scene|prop|transition|other`，可改） /
`note`（用途备注，可改） / `filename`（库内原图文件名） / `width` / `height`（从图片字节真读；读不出＝0） /
`bytes`（上传时的字节数；读取时以磁盘真实大小为准） / `createdAt` / `updatedAt` / `sourceJobId`（可空：从哪个任务收纳来的，**不隶属**那个任务）。
读取时另补 `kindLabel / ready / usedBy`（不落盘）。旧图库只读导入的条目另带 `legacyId`（幂等去重用）。

### 7.2 接口（服务端 `v2/lib/assetsHttp.js`；库逻辑在 `v2/lib/assets.js`）

| 方法/路由 | 作用 |
|---|---|
| `GET /api/assets?kind=&limit=` | 素材库列表（可按类型过滤、可截断）；每条带 `name/kind/kindLabel/note/filename/width/height/bytes/createdAt/updatedAt/sourceJobId/ready/usedBy` |
| `POST /api/assets` | **上传素材**（multipart，可多文件；可带 `kind/name/note` 字段）→ 每张一个目录 + `meta.json` |
| `PATCH /api/assets/<id>` | **改名 / 改类型 / 改用途备注**（JSON `{name?,kind?,note?}`）；`kind` 非法 → 400 说清（不静默改成 other） |
| `DELETE /api/assets/<id>` | **删除素材**：**直接删除、不归档、不可恢复**（不再复制到 `backups/deleted-assets/`）；不存在 → 404，失败如实 500 |
| `GET /api/assets/<id>/file` | 素材原图流式读取（`?download=1` 走附件）；只允许 `v2/data/_assets/` 之内（防目录穿越） |
| `POST /api/jobs/<id>/assets/collect` | **显式**把该任务产出的参考图（角色/场景/道具/转场）复制进素材库（按 `sourceJobId+filename` 去重，绝不自动偷偷塞） |

- 只读写 `v2/data/_assets/` 之内；路径穿越拒绝；错误如实（404/403/400/500 + 原因）。
- 客户端「资产集」窗口（`client/lib/widgets/assets_view.dart`）：缩略图/名字/类型/用途备注/尺寸/时间/**被哪些任务引用**（无则「暂无引用记录」）/**上传（多选）/改名/改类型/改用途（编辑）/下载/删除（二次确认）**。
- 客户端「新建任务」：**选本地文件 + 从资产集多选**（缩略图卡片 + 名称 + 类型 + 用途备注；按类型筛选 + 关键字搜索）。

### 7.3 任务与素材库的关系（**引用，不耦合**）

- 新建任务时把选中的素材 **id** 交给服务端；服务端用 `attachLibraryAssetsToJob` 把素材**复制**进 `v2/data/<jobId>/uploads/`，
  并把引用记录写进 `uploads/_library-refs.json`。**选择「复制」的理由**：任务目录**自包含**——素材日后被删/改名都不影响已完成任务的可复现性（代价只是多占一份磁盘）。
- 缺失的素材 id **如实**列在响应 `missingAssets` 与任务引用记录 `missing` 里，不假装用了。
- 「这张素材被哪些任务引用」＝扫各任务 `uploads/_library-refs.json`（`usedBy`）。
- **删任务不影响素材库**：任务里是副本，素材库里的素材仍在（除非用户自己删）。
- 任务产出的参考图要进素材库，**必须显式**调 `collect`（或客户端「收纳进素材库」按钮）。

### 7.4 资产集 vs 任务参考图（语义分明）

| 视图 | 接口 | 目录来源 | 语义 |
|---|---|---|---|
| **资产集**（全局素材库） | `GET /api/assets` | `v2/data/_assets/<id>/` | 跨任务、独立存在、不属于任何任务；条目**不带** `jobId`，带 `sourceJobId/usedBy` |
| **任务参考图** | `GET /api/jobs/<id>/assets` | 该任务 `uploads/` + 各表 `image` | agent 产出的定妆图/场景图/道具图/转场图 + 该任务上传/引用的素材；条目**都带** `jobId`；返回带 `kind:"task-references"` / `isAssetLibrary:false`；**不是资产集** |

> 客户端顶栏入口叫「资产集」，窗口内两个页签：`资产集`（默认）/ `任务参考图`。
> 旧把后者叫作「资产集」（按任务聚合）——已改名并重新定位；本文档早期版本里的 `v2/assets/` + `index.json` 结构**已废弃**，改为 `v2/data/_assets/<id>/` + `meta.json`。

## 8. 客户端在线升级（发现新版本 → 提示 → 一键更新）

> 口径与旧系统一致：**客户端能自己发现新版本 → 提示 → 一键更新（下载安装包并静默安装）**。旧实现见 `server/lib/clientUpdate.js` + `client_flutter/lib/core/client_update.dart`（只作参照，不改）。

### 8.1 服务端（唯一实现：`v2/lib/update.js`）

- 安装包目录 `INSTALLER_DIR` = `v2/client/installer_output/`（由 `client/build-installer.ps1` + `client/installer.iss` 打出）。**只读**，绝不写。
- 命名口径：`H3剧情工作台_v2_Setup_<版本>.exe`（与 `installer.iss` 的 `OutputBaseFilename` 同源；版本唯一来源＝`client/pubspec.yaml`）。
- **版本比较唯一实现** `compareVersions(a,b)`：按 `.` 分段**数字**比较（`0.10.0 > 0.9.9`、`1.10 > 1.9`；字符串比会错判）。`hasUpdate` 只有「最新包版本 **严格大于** 当前版本」才为 true（只升不降）。

| 接口 | 作用 |
|---|---|
| `GET /api/update?current=<版本>` | 挑最新安装包 → `{ ok, latest:{version,file,bytes,mtime,downloadUrl}, current, hasUpdate, note }`。`latest` 为 `null`＝**没有可用的安装包**（如实说，不编版本号）。`current` 缺失/非法 → 如实提示原因，**不 500**、不假装有更新。 |
| `GET /api/update/download` | 流式下发**最新**安装包：带 `Content-Length`（== 磁盘真实大小）与 `Content-Disposition: attachment`（文件名＝磁盘真实文件名，与版本对得上）。 |

- **安全**：只扫/只读 `INSTALLER_DIR` 之下的 `.exe`；下载路径由本目录内的 `readdir` 得出，仍再校验一次（必须在本目录内、必须是 `.exe`）→ 防目录穿越；**安装包二进制绝不塞进 JSON**（只回元数据，实测 JSON 仅几百字节）。
- 无参数注入：`/api/update/download` 不接受任何文件路径参数（`?file=../../settings.json` 无效，仍只下发最新 `.exe`）。

### 8.2 客户端（`v2/client/lib/update.dart` + `lib/widgets/update_banner.dart`）

- 客户端版本常量 `kClientVersion`（**唯一一份**，须与 `pubspec.yaml` 的 `version:` 一致；旧系统用 `package_info_plus` 读 exe 版本资源，v2 不引入该依赖）。
- **检查时机**：启动后检查一次 + 之后每 `kUpdateCheckInterval`＝**6 小时**一次；顶栏还提供手工「检查更新」入口。每次检查前先读设置 `update.autoCheck`（默认开），关掉则跳过自动检查。
- **有新版本** → 顶栏一条**不打扰**的提示：「有新版本 x.y.z（24.0 MB）」+「一键更新」/「以后再说」。判据唯一实现 `shouldPromptUpdate(info, dismissedVersion)`：`hasUpdate && latestVersion != dismissedVersion`。
- **「以后再说」记忆**：按**版本号**存到 `%APPDATA%/H3剧情工作台_v2/update_state.json` 的 `dismissedVersion`——同一版本不再提示，**版本变了才再提示**。
- **「一键更新」**：下载到临时目录 `%TEMP%/h3v2_update/`（`LinearProgressIndicator` **显示进度**）→ **校验**（字节数 == 服务端声明大小；且是有效 PE，含 `MZ` 头）→ **静默启动安装器** `Process.start(installer, ['/SILENT','/NOCANCEL'], detached)` → **本客户端 `exit(0)`**（让安装器完成覆盖；下次启动即新版本）。
- **失败一律如实**：下载失败 / 校验不过 / 安装器起不来 → 对话框就地显示原因，并给两个兜底动作**「打开安装包所在目录」**（资源管理器打开 `%TEMP%/h3v2_update/`）与**「手动下载」**（浏览器打开 `/api/update/download`）。**不静默失败、不摆假按钮**。

### 8.3 与旧系统口径的异同

| 维度 | 旧系统 | v2 |
|---|---|---|
| 服务端接口 | `GET /api/client/update` + `/api/client/update/download` | `GET /api/update` + `GET /api/update/download` |
| 版本比较 | `compareVersions` 数字分段（严格大于才算更新） | **同一口径**，唯一实现落在 `lib/update.js` |
| 是否编造 | 没有包如实说没有 | **同一口径**（`latest:null` + `note`） |
| 客户端版本来源 | `package_info_plus` 读 exe 版本资源 | `kClientVersion` 常量（须与 pubspec 同步；避免引入依赖） |
| 静默安装参数 | `/SILENT /CLOSEAPPLICATIONS /RESTARTAPPLICATIONS`（装完自动重启客户端） | `/SILENT /NOCANCEL`（客户端**先自己退出**，不自动重启；下次手动启动即新版本） |
| 落盘/进度 | 临时目录 + 进度回调 | 同（`%TEMP%/h3v2_update/` + 进度条），并**新增 MZ 头校验** |
| 检查频率 | 启动时检查 | 启动 + **每 6 小时**（`kUpdateCheckInterval`） |

### 8.4 存疑（如实列）

- **`?current=0.7.1` 实际回 `hasUpdate=false`**：磁盘上真实最新安装包就是 `0.7.1`（与 current 相等），按「严格大于才算更新」如实回「已是最新」。任务书期望此处为 true，前提是「存在 > 0.7.1 的安装包」——当前仓库没有（最新真实包＝0.7.1）。**不伪造包、不谎报**。要让该断言为 true，需服务端存在更新版本的安装包（例如下次打出 `0.7.2`）。
- **「真装」未执行（按任务要求）**：为避免替换正在运行的客户端，本次**没有**真正运行安装器完成覆盖安装。已执行的完整命令行见交付报告；`/SILENT` `/NOCANCEL` 是 Inno Setup 6 的标准参数，但**未通过执行证明**其被接受（Inno 安装器无 CLI `--help`；实测 `/?` 会拉起安装向导、不打印帮助）。

## 9. 客户端本地「服务端地址」持久化（0.7.3 新增）

> 背景：以前地址写死在 `main.dart`（`String _base = 'http://127.0.0.1:8790'`），用户改了下一次启动就丢。0.7.3 把它改成**客户端本地持久化**，并如实区分「默认 / 已保存」。

### 9.1 落盘位置与口径（**唯一一份实现**：`v2/client/lib/server_address.dart`）

- **文件**：`%APPDATA%/H3剧情工作台_v2/server_address.json`（与在线升级的 `update_state.json` **同目录**）。格式：`{ "current": "<地址>", "recent": ["<最近使用…>", …], "at": "<ISO 时间>" }`。客户端本地的事，**不进**服务端 `settings.json`，也**不引入新依赖**。
- **默认地址** `kDefaultBase = 'http://127.0.0.1:8790'`（唯一一份）。读不到文件 / 文件损坏 / 保存值非法 → 一律回默认，并给出 `note` **如实说明**（如「未保存过地址，使用默认 …」），**不崩**。
- **校验唯一实现** `validateServerAddress(raw)`：必须以 `http://` 或 `https://` 开头（端口可省）、主机名非空。非法返回**具体原因**，合法返回 `null`。
- **保存唯一实现** `saveServerAddress(raw)`：先校验（非法抛 `ServerAddressException`，**拒绝保存**、不写脏数据），再规范化（去尾部 `/`）写 `current`，并把该地址并入 `recent`（最近优先、去重、最多 `kMaxRecentAddresses=5` 条）。
- **删除单条** `removeRecentAddress(base)`：只从 `recent` 移除该条，**不影响** `current`。
- **来源口径** `source`：`default`（没保存过/回退） / `saved`（已保存）；`sourceLabelOf()` 翻成「默认 / 已保存」。

### 9.2 界面与行为

- **入口只有两处，实现同一份**：顶栏「服务端地址」按钮（`main.dart#_editServer`）与设置面板「服务端地址」卡片（`ServerAddressCard` 的「修改」）→ 都调 `showServerAddressDialog()`（`lib/widgets/server_address_dialog.dart`）。
- **启动时** `main.dart#_initAddress()`：先读本地地址 → 生效 → 再拉数据（不再按默认地址白连一次）；读到就用它连，未保存过用默认并如实提示。
- **改地址**：非法 → 对话框当场显示原因、**不保存、不关闭**；合法 → 保存后**立刻**用新地址重连（`#_applyBase`：换 `Api`、清旧地址数据、重拉）。
- **最近使用**：对话框里可下拉选择 + `InputChip` 点选填入，`×` 可删单条。
- **连不上如实** `widgets/connection_notice.dart`：显示「正在连的地址 —— 错误原因」+「换地址重试」。**绝不自动偷偷换地址**（地址只在用户点保存时变）。
- **设置面板**里的卡片显示「当前地址 + 来源（默认/已保存）」，并注明与服务端设置互不影响。

### 9.3 存疑 / 已知边界（如实列）

- **地址存于 `%APPDATA%`，多用户/多机不共享**：同一台机器同一 Windows 用户下才生效；换机器需重新填写（这是「本地配置」的应有之义，非缺陷）。
- **保存成功即认作可用**：仅做**格式**校验，不在此步做连通性探测；能否连上仍由随后的 `_loadJobs` 如实反馈（连不上走上面的提示条）。
- **`http://` 明文**：本次未强制 `https`（用户本机/Tailscale 内网场景多），校验只区分协议白名单。

## 10. 拍法技能（`v2/prompts/skills/`）与接线表

> 起因（用户原话）：「**我之前给你了很多套技能，都有人物位置关系理解的技能，你他妈都没用**」「**场景设计不达标**」。
> 旧仓库 `server/prompts/skills/` 里整套"拍法规则库"（镜头语言 / 场次预算 / 剧本打磨 / 一致性锁 / 表演 /
> 段内镜头设计（旧称"常规分镜"）/ 静图微动 / 打斗动作链 / 连续性）**程序级接进了旧流水线**；v2 重写时这一套没搬、也没接。
> 本次把它们**只读复制**进 v2，并按 v2 的环节重新接线。

### 10.1 技能清单（10 份，自旧仓库**只读复制**，内容一字不改）

| 文件 | 中文名 | 字节数（与旧仓库 SHA256 一致，逐字节相同） |
|---|---|---|
| `00-lens-language.md` | 镜头语言 | 8807 |
| `04-scene-budget.md` | 场次预算与场景功能 | 9123 |
| `05-script-polish.md` | 剧本打磨 | 9232 |
| `06-consistency-lock.md` | 一致性锁（人物/场景/衔接） | 7997 |
| `07-acting.md` | 表演 | 14962（旧仓库 14245 + v2 末尾「附：动作与原文事实（v2）」，见注） |
| `08-shot-design.md` | 段内镜头设计（旧称"常规分镜"） | 6768 |
| `08f-still-motion.md` | 静图微动 | 9497 |
| `08h-combat.md` | 打斗动作链 | 9062 |
| `09-continuity.md` | 连续性 | 7732 |
| `index.md` | 技能索引（**一行一个技能**的真索引；§22 重写） | 6153 |

- 唯一实现：加载与映射只在 **`v2/lib/skills.js`**（读文件 + 拼接，不重写一字）；技能正文只存一份（就是上面这 10 份）。
- **例外（§17 收敛后）**：`07-acting.md` 是本清单唯一被 v2 改动过的一份——末尾有「**附：动作与原文事实（v2）**」，
  写「动作只来自原文 / 主次不得颠倒 / 方向与原文一致」三条**通用原则**；其余 9 份与旧仓库逐字节相同。
  这三条是这个口径的**唯一一份实现**（`agents/enrich.txt`、`agents/script.txt`、`qc/segment.txt` 不再各写一份，见 §17）。
- **`index.md` 的"按需读"已接上（见 §22）**：`read_skill(name)` 只读工具已实现（唯一入口在 `lib/agentTools.js:readSkillTool`），
  索引 `index.md` 也重写成"一行一个技能"的真索引。**本节 10.2 的接线表已被 §22 取代**（静态内联 → 索引 + 按需读）。

### 10.2 接线表（v2 环节 → 挂哪几份；对齐 index.md 的旧接线表）

| v2 环节（对应旧阶段） | 挂哪几份 | 怎么进 |
|---|---|---|
| `roles` 角色提取（旧 A9 图提示词/一致性锚点） | 06 | 每轮进 **system** |
| `scenes` 场景提取（旧 A4 剧本场景 + A9 图提示词） | 05 + 06 | 每轮进 **system** |
| `props` 道具提取（旧 A9 图提示词） | 06 | 每轮进 **system** |
| `segment` 分段（旧 A8） | 04 + 08 | 每次进 **system** |
| `transitions` 转场设计（旧 A6；含转场图提示词＝A9） | 06 + 09 | 每次进 **system** |
| `enrich` 段内细化（旧 A10 设计 + P0 参考图绑定） | 06 + 07 + 00 + 08 | 每段进 **system** |
| `enrich` 武戏段（`seg.mode="武戏"`） | 08h | 按段条件进本轮 **facts** |
| `enrich` 纯环境段（`seg.mode="环境"`） | 08f | 按段条件进本轮 **facts** |

- **为什么条件技能走 facts 而不是 system**：`agentSession.askAgent` 的 **system 只在会话首条写一次、跨段复用**
  （缓存铁律）；按段变化的技能若进 system，会被"第一段"写死、污染其余段。所以静态技能进 system、
  按段条件技能（08h/08f）进本轮 facts——这是 v2 与旧仓库（`shotScriptSystem` 按段重拼 system）在实现上的必然差异。
- **模式枚举 `seg.mode`（文戏/武戏/环境）的唯一一份**在 `lib/validate.js:SEGMENT_MODES`（`lib/skills.js` re-export）。
  分段提示词要求逐段标；结构校验只做"给了就必须合法"（旧任务/旧夹具无 `mode` 不报错）。
  **旧任务/已存在的会话**：system 已写死在会话首条，新技能对它们**不生效**（要新任务或删 `sessions/<agent>.jsonl` 重来）。
- `qc:segment` / `qc:extract` **不挂技能正文**：它们的判据直接写在 `prompts/qc/*.txt` 正文里（见 10.3 的走位判据）。

### 10.3 三条内容口径（只改提示词，不程序化替 agent 决定内容）

1. **无实体说话人＝独立角色 + 画外音**（`prompts/usage_instructions.txt` + `prompts/agents/enrich.txt` + `prompts/agents/roles.content.txt`）：
   - "脑内声音 / 通讯 / 广播 / 只闻其声的叙述者"这类**没有实体但会说话的角色，是独立角色**（角色表 `voiceOnly=true`），
     占用**独立的 `<Subject N>` 与独立声线 `(SN)`**，与画面里实体角色分开编号；其台词**一律以画外音三行格式**呈现：
     `画外音` / `<Subject N> (SN) says:` / `<d>[Chinese]台词</d>`。
   - **"单人场景禁止画外音、OS/内心声/独白改低声自语"只适用于"画面里只有一个人、且原文没有第二个（含无实体）说话者"**；
     只要原文存在无实体对话者就**不套用**这条——**不许**把它的台词并进实体角色的低声自语，**更不许整段丢掉**。
2. **复杂场景可拆段**（`prompts/agents/segment.txt`）：一个复杂空间/复杂调度允许、鼓励拆成多个**单一目的**的段
   （"冲进箱子躲"一段、"追击者从巷口追过"另一段）；**该段只表现这一部分**，段内不放无关人物与场景元素；
   每段可各自有自己的场景与角色集合（下游按该段实际引用的参考图）；拆分后**每段自身逻辑自洽**、相邻段因果承接不破。
3. **走位 / 位置关系必须达标**（`prompts/agents/enrich.txt` + `prompts/qc/segment.txt`）：藏身要在**容器/遮挡物之内或之后**
   （不是站在旁边"就近面壁"）；朝向要**朝外观察威胁方向**（不许对着墙）；威胁与主体的**相对位置 / 视线关系 / 轴线**写清且不矛盾。
   `qc:segment` 第 9–11 条据此**判需修正或如实升级**（判据要求引提示词原句作证据）：藏身/朝向/相对位置不合理 → 判需修正；
   无实体说话人台词被丢 → 判需修正；复杂场景切错（两件事塞一段、第二件需要新图新角色）→ 如实升级 `needs:"rerun:segment"`。

### 10.4 验证（真跑，mock 模型，零提交 ComfyUI）

`npm run skills` → `test/verify_skills.mjs`（**§22 已重写为渐进式加载口径**）：① 索引与真实文件一致性（skills/ 每个技能在索引里有且只有一行；索引每行指向的文件存在；三份规范也在索引里）；
② 装配：开工具的环节 system＝【技能索引+硬条款】（**不含技能正文**）、不开工具的环节（roles/scenes/props/segment/transitions）仍内联；条件技能只按 `mode` **点名**（武戏→08h、环境→08f、文戏→不点名）；
③ `read_skill`：合法逐字节一致 / 不存在如实报错+列可用名 / 越界拒绝+日志 / 无入口环节被拒；④ 端到端（真实原文段）enrich **自己调 read_skill** 后产出 prompt.h3.txt + 改造前后 enrich system 字节数对比；
⑤ 三条内容口径（无实体说话人/拆段/走位）仍在提示词里。**全部通过。**

---

## 11. v0.9.0：补齐「小说→成片」链路缺口（用户 2026-10-05）

用户点名："其他的也一起做啊，都知道缺陷了还不做？"——本版把前几轮审计出的全部缺口一次补齐。**两条口径**先立死：
**①「一遍闭环」质检**（质控指出问题 → 质控就地改 → 改完不再质检）；**② 模型做内容决定、程序只做结构**（不新增"编译"环节、不拆 enrich）。

### 11.1 新环节接线图（与代码一致）

```
原文 ─► script（编剧定稿剧本=内容事实来源） ─┐
原文 ─► style（全片视觉圣经=视觉锚点）      ├─► segment（切段，吃 script 事实）
原文 ─► roles/scenes/props（吃 style 事实） ┘
                                          │
段列表 ─► sound（声线绑定） / dialogue（台词归属，剧本为权威） / transitions（转场设计）
                                          │
每段 ─► enrich（吃：script+style+sound+dialogue+转场+上一段尾帧；system＝enrich.txt+技能+三份硬约束+工具协议）
     ─► qc:segment（一遍闭环；可就地改六节/refs/mode，也可提结构变更 ops）
     ─► call_media(image…) ─► call_media(video…)
     ─► qc:video（ffmpeg 抽过程帧 → 帧级校验；抽帧正片档优先、无正片回退草稿档；判出问题只标「需处置」交总控）
        · 出片计划 draft-then-final：video(draft) → qc:video(草稿档早筛) → 改 prompt → video(final) → qc:video(正片档)
```

- 新子 agent 全部登记在 `lib/tools.js` 的 `SUB_AGENTS`（`script`/`style`/`sound`/`dialogue`，其中 `style/sound/dialogue` 是**整份对象产物**，故无数组 `key`）；`sound:patch` 由 `lib/soundPatch.js` 专属处理（合并进 `sound.json`）；`qc:video` 登记在 `lib/qc.js` 的 `QC_AGENTS`，实现拆到 `lib/qcVideo.js`。
- 上游定稿产物作为**事实**注入下游：唯一实现在 `lib/pipelineFacts.js`（`scriptFact/styleFact/soundFact/dialogueFact`），缺产物＝返回空串（不推、不造）。接线：`styleFact`→roles/scenes/props（buildExtractFacts）+ enrich + qc:extract/qc:segment；`scriptFact`→segment + enrich + qc:*；`soundFact`/`dialogueFact`→enrich + qc:segment。

### 11.2 任务1：段结构变更 + 程序自动重排（`lib/segmentRestructure.js`，**唯一一份执行器**）

- 质检 `qc:segment` 可输出**结构变更 ops**：`add` / `merge` / `split` / `delete`（每条带 reason、影响的旧段号、内容来源：`sections` 就地给 或 `contentSource:"enrich"` 由 enrich 重做）。口径写死在 `prompts/qc/segment.txt`：**只在确有必要时提、改完即闭环不反复**。
- 执行器负责**自动重排一切与序号绑定的东西**：`segments.json` 编号重排 1..N、`segments/<n>/` 目录改名、各段 `prompt.h3.txt`/`refs.json`/`video.final.mp4`/`video.draft.mp4`/`tail.png` 归属。段字段结构不变，故结构校验 `validateStructure` 无需改。
- **产物如实处置**：能 1:1 对应的改名沿用（`split.keepFrom` / `merge.keepFrom` 指定的那段）；合并/拆分导致对应不成立的**如实标失效**——整目录进 `segments/_stale/<旧段号>`（去向进 ledger 与日志），或改名到新号并写 `_invalid.json`；新段无产物＝需 enrich 重做（ledger 的 `needsRerender`）。**绝不错挂、绝不造假**。
- **原子性**：执行前把 `segments.json` + `segments/` 整树备份到 `v2/backups/<时间戳>/restructure/<job>/`；执行用**两阶段改名**（先全改临时名再改目标名，避免新旧段号碰撞）；任一步失败 → 从备份回滚（回滚结果如实入日志）。ops 形状/计划不合法 → **整批不动**。
- **幂等**：幂等键＝**这一批 ops 本身**（sha1）；已应用过的同批 ops 重放 → 跳过（`restructure.json` 台账记 signature；before 指纹仅入日志供追溯）。
- **不越权（有成本交总控）**：若结构变更会让**已出片的段需重出**（或删除已出片），执行器**默认不执行**，如实回 `needsConductor` + `costSegments` 文本；只有总控带 `confirmCost:true` 重发才执行。**程序绝不静默重出**。总控工具：`restructure_segments(ops, confirmCost?)` / `read_restructure()`（见 `conductor.txt`）。

### 11.3 任务2：子 agent 文件编辑权限（工具循环）

- **同一份工具实现复用**：子 agent 的工具执行器 `lib/subAgentTools.js` 直接调 `lib/agentTools.js` 的 `read_file/list_dir/write_file`（不复制一套），只把**读写根收窄到 `v2/data/<job>/`**（`ctx.fileRoot`；越界/旧仓库/仓库外一律拒绝）；`write_file` **写前备份到 `v2/backups/<时间戳>/<原路径>`**、diff 进 `log.ndjson`（`by:"subagent:<agentId>"`）。另给 `read_state`/`list_state`；**不给** `run_command`/`read_log`/`read_session`。
- **工具循环**在 `lib/agentSession.js` 的 `askAgent` 里（可选）：调用方注入 `toolRunner` 才走循环；模型输出 `{"tool_calls":[…]}` → 程序执行 → 结果作为新消息回喂 → 直到输出最终结果。**轮数上限**由 `lib/agentContext.js` 的 `resolveSubAgentToolRounds`（设置 `agent.toolRounds`，**默认 16**，可配 1~50）解析；**超限如实停**（`error` 写明，不静默）。
  > **2026-10-06 收窄（见 §18.3）**：不是每个子 agent 都开工具循环——只有 `enrich` 与 `qc:*` 有工具；`script/style/sound/dialogue` 等的产物由程序从它们返回的 JSON 直接落盘，**不再给工具**（实测给它们工具会让模型只调工具、撞满轮数上限而不给结果）。
  > **再修订（见 §22，渐进式加载）**：`script/style/sound/dialogue` 恢复**只读**工具循环（含 `read_skill`）——因为技能正文不再内联进 system，它们必须能自己按需读；`sound` 由"无工具"改为"只读工具"。
- **边界铁律**：只动自己任务目录内、先读再改、只改有问题的那部分、改完说明改了什么、**不许改别人的产物**（提示词 `subAgentToolsDoc()` 里写死）；**一遍闭环**（改完不再质检）。
- **哪些 agent 开工具**（`TOOL_CAPABLE_AGENTS`，v0.9.7 后收窄）：**只有** `enrich` + `qc:extract/qc:segment/qc:video`。其余（`roles/scenes/props/segment/transitions/script/style/sound/sound:patch/dialogue`）**一律不开**——它们的产物由**程序**从 JSON 落盘，工具循环对它们有害无益（真跑实测：撞满轮数上限、不给最终结果）。

### 11.4 任务3：链路补齐逐项

1. **剧本化**：`script` 子 agent（搬 `server/prompts/agents/script.txt`）→ `script.json`（内容事实来源；台词逐字来自原文；mode 三分类）。放在 roles/scenes/props/segment **同轮并行**（互不依赖），其事实注入 segment/enrich/qc:*。
2. **全片风格圣经**：`style`（搬 `style.txt`）→ `style.json`（字段按旧文件：genre/tone/palette/lighting/materials/eraTexture/cameraLanguage/cameraMode/characterStyling/locationMoods/atmosphereSuffix/negativeStyle）；作为事实注入各表提取（写 image 提示词用）与 enrich/qc。
3. **声线绑定**：`sound`（搬 `sound.txt`）+ `sound:patch`（搬 `soundPatch.txt`；只改缺陷清单点到的说话人，合并进 `sound.json`）→ 注入 enrich（配合"无实体说话者＝独立角色+画外音"）。
4. **台词归属**：`dialogue`（搬 `dialogue.txt`）→ `dialogue.json`（别名/代词归位、无实体声音给固定标签、**剧本为权威**）；注入 enrich/qc:segment。
5. **成片帧级校验**：`qc:video`（搬 `check.txt` → `prompts/qc/video.txt`）——程序用 **ffmpeg 抽过程帧**（`continuity.extractProcessFrames`，1 帧/秒，落 `segments/<n>/frames/f_*.png`，幂等复用）连同参考图/上段尾帧作为视觉输入交给质检；校验**肢体数量硬检、跨段跳变、本段进度不得越过原文**；结论如实（**模型能力限制不算失败**）；能就地改的由它用工具改（改完标「需重出」），改不动/需重出**如实升级**。**不许自动重出**（成本交总控）。
6. **打戏闭环**：`mode` 必须有值——`qc/segment.txt` 第 12 条**校验 mode 与段内容一致**（武戏段没标武戏 → `target:"segment"` 就地改；缺失且判不了 → 升级）；`qc.js` 的 `applySegmentFixes` 新增 **`target:"segment"`**（只允许改 `mode`）落回 `segments.json`。配合 08h（enrich 按 `mode=武戏` 挂 `08h-combat.md`）与 11.5 的帧级校验形成闭环。
7. **段内分镜明确**：只改提示词口径（不新增环节、不拆 enrich）——`enrich.txt` 要求 `detailed_description` 按 **`[Shot N]`** 逐镜组织，开头先写"本段共 N 个镜头"，每镜写清"怎么运 / 演什么 / 在哪切"。
8. **三份"死件"接线**：`prompts/usage_instructions.txt`、`director_skill.txt`、`h3_shooting_rules.txt` **接进 enrich 的 system**（`skills.enrichHardConstraintNotes()`，显式挂上、避免内联遗漏）。**选"接线"不选"归档删除"的理由**：这三份是**硬约束/规则正文**（无实体说话者、导演口径、H3 拍摄规则），enrich 是最需要它们的环节；删掉会丢规则，内联进 enrich.txt 会让单文件过长且难维护——统一由 `skills.js` 读文件拼接（单一来源）。
  > **已被 §22 取代（渐进式加载）**：三份规范改为"**索引一行 + 按需 `read_skill`**"（`enrichHardConstraintNotes` 已删；属铁律的要点进了 `skills.js:HARD_CLAUSES`）。

### 11.5 技能去重表（v0.9.0 精选吸收，`docs/refs/` → `prompts/skills/`）

从 `docs/refs/` **只挑对 H3 有用的**（约 13 件）并入 v2 技能；其余跨模型素材（约 90 件）**不接**（本项目只用 MiniMax H3）。

| 新技能文件 | 并入来源 | 并进哪几份 / 去重说明 |
|---|---|---|
| `10-camera-terms.md` | image-prompts `camera-language.md`、lanshu `05-运镜词典`、`02 §5`、`storyboard-prompts.md`（镜头类型） | 只保留**中英术语对照 + 灯光/风格/色彩分级词表**（00-lens-language 没有的）；**与 00 重叠的规则一律不搬**；storyboard 的 5000 条示例只留"镜头类型词表" |
| `11-script-craft.md` | image-prompts `script-principles.md`、lanshu `02-进阶公式`、`04-情绪外化表` | 结构/人物情感/8 要素/情绪外化表；与 05-剧本化重叠的台词规则不重复 |
| `12-art-design.md` | image-prompts `art-design.md`、lanshu `20`（写实=反 AI 塑料感） | 判据与做法；字段级口径仍以 `style.txt` 为准（不重复字段清单） |
| `13-character-consistency.md` | char-consistency `README`、cinematic-prompts `character-bible-template.md`、lanshu `20 §1/§2`、反同质化三源（promptdexter/versely/dynamicduniya） | 角色圣经/逐镜重复识别特征/一次出一张多视角设定图（旧"禁三视图"已过时，H3 可用）/常见失败/写实人像 5 段/反同质化（把长相故意拉开）；与 06 重叠的单一职责不重复 |
| `14-prompt-debugging.md` | lanshu `06-约束词清单`、`08-避坑12问`、`seedance-debugger` | 约束词 + 矛盾约束清单 + 12 类问题根因→修复（只留 H3 相关） |

接线（`lib/skills.js`）：`roles`+13；`scenes`+12；`segment`+10；`script`+11；`style`+12；`dialogue`+11/13；`sound`+14；`qc:segment`+14/10；`qc:video`+14/13；`enrich` 静态技能再补 10/11/13/14。**未接**：lanshu `15/17/18/19`（Seedance/HappyHorse/Kling 单模型公式）与其它跨模型素材。

### 11.6 验证（真跑，全程 mock/干跑，零提交 ComfyUI）

`npm run v09` → `test/verify_v09.mjs`：任务1（增/合并/拆分/删除各一次 → 编号连续、目录与产物归属、沿用+标失效、_stale 去向、失败批次整批不动、同批重放幂等、非相邻 merge 拒绝、**有成本回总控并贴文本**）；任务2（真跑一个子 agent → 贴 `agent-tool` 日志与 diff、写前备份、越界写被拒、轮数超限如实停）；任务3（script/style/sound/dialogue/qc:video 各真跑一次 → 贴"请求带上了该提示词与技能"、产物落盘结构；mode 缺标升级/就地修正；三份死件进 enrich system；技能在册并接线）。抽帧用 **ffmpeg 合成小视频**（`lavfi testsrc`），不向 ComfyUI 提交任何任务。**全部通过。**

回归：`flutter analyze` = No issues found!；`flutter test` 全过（104）；`v2/test/*` 中非 fixture 依赖的脚本全过（t0/t1/t3/settings/skills/v06/v062/v064/v071/v081/v083/update/v084/v09）。版本提升到 **0.9.0**（`client/pubspec.yaml` + `installer.iss`，由 `build-installer.ps1 -Version 0.9.0` 同步）。

## 12. v0.9.1：整片连播 + 整任务一键打包（用户 2026-10-05）

用户原话：「**那个预览的地方不是所有已经出的片子的预览**吧，还是**一段一段**的……**下载的话**……也还是**一段一段的要分别下载，不是整个任务打包的**」。

### 12.0 查清的现状（改动前）
- **预览**：`preview_panel.dart` 原为**按档过滤的播放列表**（`tierFilms(segments, _tier)`）——某段只有草稿、而当前档是正片时，会被当成"缺段"跳过（**没有**"只有草稿就播草稿"的兜底），也没有"播到末尾停下"的提示。
- **打包**：服务端 `GET /api/jobs/<id>/download/all?tier=` 原本只接受 `draft|final|both`，**默认 `final`**（`lib/mediaRoutes.js` 原第 106-107 行）；且「说明.txt」**只在该档存在缺失时**才附。后果：一个"1 段正片 + 多段草稿"的任务，默认打出来只有那 1 段正片——**正是用户感觉"打出来没东西、只能逐段下"的根因**。

### 12.1 预览：整片连播（唯一口径 `wholePlaylist`）
- 顶部预览面板新增/明确「**连续播放整片**」入口（整片模式 + 该按钮）：
  - **播放列表＝任一档有片的段**（按段号升序）——唯一口径 `media_facts.wholePlaylist(segments, preference)`；
  - **档位规则**：正片优先；某段只有草稿 → **照样播草稿**，状态行如实标「第 N 段 · 草稿档」；两档都有时默认正片、可切草稿，**切档后播放列表成员不变（保持连播）**，只改两档都有时取哪档；
  - **缺段如实**：两档都没出的段**不入列表**，并在面板顶部红字列「第 N 段未出片，已跳过」（不静默跳过）；
  - **从当前段连播**：点段/「下一段」/下拉「跳到」均同步整片位置；上一段/下一段到头禁用、不越界；指示为「第 n/N 片（第 X 段 · 场景：…）」（N＝**已出片数**，故称"片"；总段数另在标题+缺段提示里体现）；
  - **末尾停下**：`_onCompleted`（播放器 `completed` 的唯一入口）到列表末尾 → 停下并显示「已播完全部已出片子（N 段）」；
  - **单段点播保留**：顶部「整片 / 单段」切换，单段＝点某段看该段（能力不删）。
- 播放器仍**只此一处**（`PreviewPanelState`：Player + VideoController + Video）；文件行数已按铁律拆分（`parseAspect`/`aspectRatioOf`/`wholePlaylist`/`packSummary` 收口到 `media_facts.dart`，`preview_panel.dart` 593 行）。

### 12.2 下载：整任务一键打包为**主入口**（默认＝全部已出片子）
- 服务端 `handleDownloadAll`：`tier=auto|draft|final|both`，**默认 auto**。
  - `auto`＝**全部已出片子**：每段正片优先（含老任务 `video.mp4` 回退）、**只有草稿的段含草稿**；文件名带段号与档位（`segN_final.mp4` / `segN_draft.mp4`）。
  - 包内**总是**附 `清单.txt`（列出每段文件的**档位 + 大小**，并**如实列出缺失段**"未出片"）；「一段成片都没有」→ **404 如实说明（不给空包）**。
  - `Content-Length` 仍为 store 模式精确值（`lib/zip.js` 未改，只有一份实现）。
- 客户端 `PackagingBar`（**唯一一处**打包下载）：主按钮＝「**打包下载全部成片**」，档位选择＝`默认（全部已出） / 仅正片 / 仅草稿 / 两档都要`（只在真有该档时才出现），默认落在 `auto`；汇总行如实写明将打包的段数/体积/缺段。
- 逐段下载**降为次要入口**：段卡片里的小按钮 + 预览面板「下载本段」（均在，但不占主入口）。

### 12.3 实跑证据（零提交 ComfyUI；`npm run v091`）
`node test/verify_v091.mjs`（临时端口 8796，自建夹具：第 1 段只有草稿 / 第 2 段两档都有 / 第 3 段无 / 第 4 段只有正片）**20/20 通过**：
- **⓪ 默认（auto）**：`zip 内清单 = ["seg1_draft.mp4","seg2_final.mp4","seg4_final.mp4","清单.txt"]`，`Content-Length=80971 == 实收 80971`；清单：`seg1_draft.mp4（草稿档 · …）`、`seg2_final.mp4（正片档 · …）`、缺失 `第 3 段：成片（… 未产出）`；`seg1_draft.mp4` 数据 == 磁盘 10000 字节。
- **①只草稿**：`["seg1_draft.mp4","seg2_draft.mp4","清单.txt"]`，CL=30780==实收；缺第 3、4 段草稿。
- **②只正片**：`["seg2_final.mp4","seg4_final.mp4","清单.txt"]`，CL=70804==实收；缺第 1、3 段正片。
- **③两档都要**：`["seg1_draft","seg2_draft","seg2_final","seg4_final","清单.txt"]`，CL=101256==实收；`Content-Disposition=…_两档_全部3段.zip`；逐段缺档列明。
- **④空任务**：`HTTP 404 {"error":"该任务没有任何可打包的成片（第 1 段成片、第 2 段成片 未产出）"}`（不给空包）。
- **⑤单段回归**：`/download?segment=1&tier=draft` → 200 + CL=10000 + attachment；未产出段 → 404 如实。
- **零提交**：`GET /queue` 前后 `running/pending` 均 **0/0**。

### 12.4 客户端测试
`flutter analyze` = **No issues found!**；`flutter test` = **111/111 全过**（`test/preview_panel_test.dart` 12 条，新增：`wholePlaylist` 纯口径〔正片优先 → 只有草稿播草稿 → 两档都缺入 missing〕；连播只有草稿的段标「第 2 段 · 草稿档」且切档后列表不变；第 2 段缺→"第 2 段未出片，已跳过"+下一段直达第 3 段+"第 n/N 片"+`debugOnCompleted()`→「已播完全部已出片子（2 段）」；打包默认档 `auto` 三条 + 空任务禁用）。

### 12.5 为通过而改的旧断言（逐条理由）
1. `test/url_encoding_test.dart`：`downloadAllUrl` 默认值由 `tier=final` → **`tier=auto`**（打包默认档已按用户诉求改为"全部已出"）。
2. `test/preview_panel_test.dart` 三条打包默认档断言：由"只有草稿→仅草稿 / 只有正片→仅正片 / 两档都有→仅正片"改为**统一默认「默认（全部已出）」**，并断言摘要含"全部已出 N 段（正片优先，只有草稿的段含草稿）"——因用户明确要"默认包含全部已出片子"。
3. `test/verify_v091.mjs`：清单文件名 `说明.txt` → **`清单.txt`**、并**总是**附带（原为仅有缺时附带）；新增 ⓪ 默认 auto 用例。

### 12.6 未做到 / 存疑（如实列）
1. **真机播放器连播手感未验证**：`flutter test` 不加载 libmpv，测试只断言**播放列表/标注/指示/末尾提示**；"一段播完真的自动接下一段、画面是否顺滑"需**用户在真机点「连续播放整片」确认**。连播的"自动接下一段"回调正是播放器 `completed`；测试用**同一入口** `debugOnCompleted()` 验证"到末尾停下并提示"（不触发原生播放）。
2. **"第 n/N 片"用"片"不用"段"**：N＝**已出片数**（缺段已跳过，可能与总段数不等），用"段"会与总段数混淆；每片的真实段号仍在标题里（"第 X 段"）。若坚持要"第 n/N 段"字样可再改。
3. **zip 文件名未零填充**（`seg1_final.mp4` 而非 `seg-001.final.mp4`）：段号与档位已能一眼看出；如要固定宽度可再改。
4. `v2/test/` 中 `verify_t0/t1_t2/t3`、`verify_settings`（1 条）、`verify_v06`（2 条）**失败**，原因均为**外部 LLM 端点不可达**（`connect ECONNREFUSED 100.115.82.53:8123`）或缺少 `t3-live` 夹具，**与本次改动无关**；其余非 fixture 脚本（skills/v064/v081/v083/v084/v09/update/v071/v091）全过。

版本：**0.9.1**（`client/pubspec.yaml` + `installer.iss`，由 `build-installer.ps1 -Version 0.9.1` 同步）。

## 13. v0.9.2：当轮输入总预算（含 facts）＋超限如实停（用户 2026-10-06）

用户原话：「**1MB 是多少上下文，为什么之前都没压缩呢，不是应该 124k 的上下文吗，100k 开始压缩？**」

### 13.0 查清的缺口（改动前，证据）
- 上下文额度是**按角色**的（`agent.context.conductor=131072` / `agent.compressAt.conductor=100000`；子 agent 65536/50000），单位是**字符近似**。
- **压缩判定只统计"会话历史"**（`agentSession.js`：`sessionChars(conversationEntries(entries))`）——**每轮注入的 facts（`newFacts`）完全不参与任何预算**，直接拼进本轮 user 消息。实测续跑首轮把「多段全量 state + `script.json`/`style.json`/`sound.json`/`dialogue.json` 全量 JSON」一次性塞进去 ≈ 数十万字符（>上限），而"历史"没超 → **压缩不触发、也没有任何裁剪**。
- 且**超过上下文上限原本只"如实记一条 overContext"**，**不截断也不拦** → 超限请求真被发出去（表现为推理端 400 / 算到超时）。

### 13.1 修法（**同一个判定只有一处**；程序只判结构/预算，内容取舍仍交给 agent）
- 新增 `lib/agentBudget.js`（**唯一一份**预算/降级实现）；判定唯一在 `lib/agentSession.js:askAgent`：
  - **当轮总量 = system + 会话历史（含最新摘要，按实际发出的 messages 计） + 本轮 newFacts 拼接字符数**（唯一口径函数 `messagesChars` + `factItemsChars`）。
  - ① 总量 ≥ `compressAt` → 该 agent **自己**写摘要（沿用既有自摘要机制，未新造）。
  - ② 压缩后仍 ≥ `contextLimit` → **当轮 facts 预算处理**：只对**带 `path`**的事实做「内联全文 → **结构摘要 + 落盘路径**」（`trimFactsToBudget`，按省得多的优先、尽量少替换；结构摘要只统计条数/字段名/类型/`index` 范围）。**不能读文件的 agent 不做此降级**（避免"让它读一个它读不到的文件"）。
  - ③ 仍 ≥ `contextLimit` → **如实停下并升级**（`overBudgetMessage` 写清"需要 N 字符 / 上限 M 字符 / system·历史·facts 各占多少 / 事实明细 / 可选出路"），**不把超限请求发出去**（`askAgent` 在调用 `callLlm` 前 return）。
- **省略必须可见**：被替换的事实文本里明写「**已省略…完整内容请用 read_file 读取 &lt;path&gt;（相对本任务目录）**」；同时落 **`facts-trimmed`** 事件（`trims:[{path,omitted,charsBefore,charsAfter,omittedChars}]` + 前后字符数 + `stillOver`）。**不许静默丢**。
- 带 `path` 的事实在 `lib/pipelineFacts.js`（`script/style/sound/dialogue.json`）与 `conductor.js` 开局「用户原文」（`story.txt`）处标注；`normalizeFactItems` 兼容字符串与 `{text,path}`（小任务行为逐字节不变）。
- 开关进设置面板：`agent.trimFacts`（默认 true；关掉则超限直接如实停下升级）；客户端日志新增 `facts-trimmed` 人话（`log_mapper.dart`），`session-turn` 增加「本轮输入 X 字符 / 上限 Y」「达到压缩起点」「已降级 N 处」等。

### 13.2 实跑证据（`node test/verify_facts_budget.mjs`，**16/16 通过**；只起本地 mock LLM，**零提交 ComfyUI / 不碰用户推理端**）
- **①总量含 facts → 触发压缩**：历史 612 + system 18 + facts 188924 = **189554 ≥ 50000** → 触发自压缩（`compressTriggered=true, summarized=true`）。
- **①压缩后仍 ≥ 上限 → 裁剪**：压缩后总量 **189000 ≥ 65536** → 把 `script.json`（100242→164 字符，省 100078）与 `segments.json`（37055→167，省 36888）降级为「摘要+路径」。
- **②降级后落回上限内**：裁剪后总量 **52034 < 65536**（facts 188924 → 51958）。
- **③省略如实可见**：发给 agent 的事实文本含「已省略…完整内容请用 read_file 读取 script.json（相对本任务目录）」；日志含 `facts-trimmed` 原文（含每项 `omittedChars`）。
- **④仍超限则如实停**：facts 巨大且**无路径**（不可降级）→ `ok=false, budgetStop=true`，错误原文含"需要 300107 字符 / 上限 65536 字符 / 各部分占用：system 18 + 会话历史（含摘要）58 + 本轮新增事实 300031"，且**没有任何请求体含该巨大事实**（唯一新增请求是压缩用的摘要请求）。
- **⑤正常场景不受影响**：小任务（facts 48 字符）实际发出的 user 文本**逐字节 === `facts.join("\n\n")`**，未触发压缩/裁剪、无 `facts-trimmed` 事件、`addedChars` 不变。
- **⑥agent 能取回全文**：`readFileTool({path:"script.json"})` → `ok=true`，与磁盘**逐字节一致**（290745 字节）。
- **⑧零提交**：全程 4 次 LLM 请求全部指向本地 mock（`127.0.0.1:8796`）；脚本从不 import/调用 `comfy.js`，真实节点队列恒 0/0；**未向任何真实推理端发请求**。

回归：`v2/test/*`（默认清单，含新增 `verify_facts_budget.mjs`）全过 + 零残留自检通过；`flutter analyze` = `No issues found!`；`flutter test` 全过。

版本：**0.9.2**（`client/pubspec.yaml` 的 `version: 0.9.2+1` + `installer.iss`，由 `build-installer.ps1 -Version 0.9.2` 同步；`update.dart` 兜底常量同步为 `0.9.2`）。

## 14. v0.9.4：会话默认看最新 + 「介入」改聊天窗（用户 2026-10-06）

用户原话：「**agent 会话，改成默认显示最新消息**；还有那个**介入的也很麻烦，你就给我搞个聊天窗口，让我能直接对话就行了**」。

### 14.1 会话滚动口径（`client/lib/widgets/sessions_panel.dart`，**唯一一份**）
- 打开某个 agent 会话 **默认停在最新一条（底部）**；有新消息时**自动跟随到底部**。
- 用户手动往上翻 → **停跟随**，浮出「↓ 回到最新」按钮；用户自己回到最底部、或点该按钮 → **恢复跟随**。
- 判定「贴底」的容差 `_kBottomEpsilon=24`（像素）；跟随用 `jumpTo(maxScrollExtent)`（非动画，避免抖动）。
- 「换 agent」重置为跟随并跳到最新；只在**有新消息**（结构签名＝条数+末条角色/时间/长度）时跟随跳底。
- **不退化**：消息条的 key（条数+内容长度）不变 → 未变分区不重建、不闪；system 省略提示、「导演/用户/工具结果/历史摘要」来源标签、人话渲染（`session_mapper.dart`）、原始内容折叠**照旧**。

### 14.2 「介入」＝聊天窗（`client/lib/widgets/intervene_chat.dart`，**唯一一份**）
- 入口不变（任务视图顶部按钮 → `job_actions.dart:interveneFlow`），交互从「填指令 → 下达」**表单**换成**聊天窗**：输入框 + 回车/发送，直接给总控（导演）说一句话，并看得到对话。
- **复用既有写入口径**：发送仍走 `POST /api/jobs/<id>/directives`（落盘一条指令，**下一轮**总控输入带上）；**未新造任何写接口**。
- **读侧不新增服务端接口**（现有接口足以渲染对话）：`GET /api/jobs/<id>/directives`（「你」侧）＋ `GET /api/jobs/<id>/sessions/conductor`（「导演」侧），在**客户端**按 `at` 时间合并成对话列表（`buildConversation`）。理由：两侧数据都已按既有只读接口给全，服务端只做写、不做合并，避免多一处口径漂移。
- 气泡区分 **「你」/「导演（总控）」**；导演的「做了什么决定/调用了什么」**用人话**呈现——直接复用 `session_mapper.renderSessionEntry`（不在聊天窗另写一套翻译）。
- **如实**：发送成功只说「**已送达，将在下一轮交给总控**」（≠已完成）；总控没在跑时**也能发**，如实说「**总控当前未运行：指令已记录**，将在下次「继续任务」后第一轮交给总控」。
- 窗口顶部常显任务当前状态（总控是否运行 + 停止原因 + 待处置事项）——原「介入」的信息不丢；「继续任务」按钮未动。

### 14.3 实跑证据（本地临时数据目录起服务端，**零提交 ComfyUI**）
- `node test/run_all.mjs` 全过 + 零残留自检；`flutter analyze` = `No issues found!`；`flutter test` = 118 全过（含新增 `test/v094_test.dart`）。
- 会话滚动（`flutter test`，实测 `pixels/maxScrollExtent`）：初始 `1807/1807`（在底部）→ 追加新消息 `2227/2227`（仍跟随）→ 用户上滚 `1727/2227`（停跟随、「回到最新」出现）→ 点它 `2227/2227`（恢复跟随）。
- 聊天窗：回车发送断言命中 `job-1|把第 2 段改成雨夜`（走 `api.addDirective`）；成功出现「已送达…下一轮交给总控」、且**不含**「已完成」；未运行时出现「当前未运行…指令已记录」；真起本地 HttpServer 命中 `POST/GET /api/jobs/<id>/directives` 与 `GET /api/jobs/<id>/sessions/conductor`。
- 服务端真跑：临时 `V2_DATA_DIR` 起服务 → `POST /directives` 落盘一条 → `GET /directives`（用户指令侧）与 `GET /sessions/conductor`（总控回应侧）读回 → 客户端口径合并出两侧对话（贴返回 JSON）。

版本：**0.9.4**（`client/pubspec.yaml` 的 `version: 0.9.4+1` + `installer.iss`，由 `build-installer.ps1 -Version 0.9.4` 同步；`update.dart` 兜底常量同步为 `0.9.4`）。

## 15. v0.9.5：出片事实口径收口 + 两处「放大」讲清 + 时间显示精简 + 草稿档早筛（用户 2026-10-06）

用户原话（四件事）：①「潜空间放大 1.5 那个模板是不是搞错了，出图那个放大应该是 **SeedVR 放大**」；②「**出图那个放大开了，让导演认为是正品应该放大 1.5**，这就不对了吧」；③「**时间显示的能不能精简一点**，都看不出来是几点了」；④「**草稿生成之后并没有质检**，那出草稿的意识是什么」。
根因（真实任务 `job-ea7257`）：出片日志的 `pipelineNote` 把**可选增强**写成了**正片的固有描述**（`正片档：放大 1.5× → 精修 2 步/0.2`）；总控据此以为"正片就该放大 1.5×" → 在显存不够的节点上出片 OOM（`SamplerCustomAdvanced`：已占 6.78 GiB + 请求 5.98 GiB > 上限 11.99 GiB）。

### 15.1 事实口径：正片的定义 ≠ 可选增强（唯一实现 `lib/videoWorkflow.js`）
- `describeVideoPipeline(settings, tier)` 改口径：**先写正片定义（分辨率 + 步数），再逐项标两个可选增强的开/关**。例：`正片档：1024×576、10 步；潜空间放大＝未启用；二次采样＝未启用`；`正片档：1024×576、10 步；潜空间放大＝已启用（1.5×）；二次采样＝已启用（denoise 0.2）`。
- 新增 `finalTierFactText(settings)`（复用上面的唯一句子）：把【正片档定义】+ 两个增强的开关状态作为**每轮事实**注入总控；`conductor.js:renderPlanFactText` 把它拼进【出片计划】（两档计划都拼）。
- 出图侧 `media.js:buildImageWorkflow` 的 `sizeNote` 点名链路：`SeedVR 放大已启用（参考图超分链路）` / `SeedVR 放大已关闭，按设定尺寸直出`。

### 15.2 两处「放大」讲清（不是同一个东西）
- **出图放大＝SeedVR2 超分**（角色模板 `401→402 SeedVR2VideoUpscaler`；场景模板 `346→351`；关＝整条摘掉走 VAE 直出）。设置面板：出图组 →「出图 · SeedVR 放大」。
- **潜空间放大只属视频正片档**（810/811/45）。设置面板：出片组 →「正片档 · 潜空间放大（可选增强）」「正片档 · 二次采样（可选增强）」，并注明"不是正片的定义"。
- 日志人话（`client/lib/log_mapper.dart`）：出图行原样展示 `sizeNote`（`…｜SeedVR 放大已关闭，按设定尺寸直出…`）；出片行原样展示 `pipelineNote`（`…潜空间放大＝未启用…`）。

### 15.3 时间显示精简（唯一实现 `client/lib/log_mapper.dart:formatStamp`）
- 同一天 → `HH:mm`；跨天 → `MM-DD HH:mm`；去掉毫秒/ISO 原串/时区后缀；ISO 带 `Z` 的换算成本地时间；认不出的原样返回（不编假时间）。
- 使用处：`segments_view.dart`（停止原因 / 待处置事项）、`assets_view.dart`（加入时间）。**注**：`sessions_panel.dart` / `intervene_chat.dart` 由另一并行任务占用、本轮**未改**，其 `at` 仍为原串（待那侧收口）。

### 15.4 草稿档出片后也质检（＝草稿的用途：便宜早筛）
- 修前证据：`continuity.extractProcessFrames` 只认正片档（`resolveSegmentVideo` 的 `video` 只在有 `video.final.mp4` 时非空）→ 草稿档根本抽不出帧、`qc:video` 对草稿档直接失败；提示词也没写草稿档要质检 ⇒「草稿白出了」。
- 选方案 a（草稿也过 `qc:video`）理由：`qc:video` 判的是**结构性缺陷**（肢体数量/在场/跨段跳变/进度越界/身份外观），这些在低分辨率草稿档上照样可判；先校草稿档、把提示词缺陷在"便宜"的一档修掉，再拿正片去烧 GPU——**这才是草稿档存在的意义**（帧级校验不该等烧完正片才发现提示词写错）。
- 实现：`extractProcessFrames` **正片档优先、无正片回退草稿档**，两档帧分开命名（正片 `f_*.png` / 草稿 `d_*.png`，避免拿草稿帧冒充正片帧）；`qcVideo.js` 回传并如实标注 `tier`，草稿档判出问题＝**改本段提示词、正片按新提示词出**（不是"重出成片"）；`prompts/qc/video.txt` 与 `prompts/conductor.txt` 同步写明用途与逐段流水顺序。
- 证据（临时数据目录，零提交）：只造草稿档 → `extractProcessFrames` 返回 `tier=draft`、帧 `d_001..003.png`；再补正片档 → 返回 `tier=final`、帧 `f_001..003.png`（不复用 `d_`）。

### 15.5 验证
- `node test/run_all.mjs` = **12/12 全过** + 零残留自检 exit=0；真实 ComfyUI 队列全程 **0/0**（未提交、未向推理端发大请求）。
- `flutter analyze` = `No issues found!`；`flutter test` = **120 全过**（新增/改：`log_mapper_test.dart` 时间格式化 + SeedVR/新 pipelineNote 断言；`render_test.dart` 新面板标签断言）。
- 改动的旧断言（逐条理由）：`render_test.dart` 的 `潜空间放大（1.5×）` / `精修二次采样` → 新标签（对应 ②）；`log_mapper_test.dart` 的 pipelineNote 样例串 → 新口径（对应 ①）。均为**跟随口径变更**，非放松断言。

版本：**0.9.5**（`client/pubspec.yaml` 的 `version: 0.9.5+1` + `installer.iss`，由 `build-installer.ps1 -Version 0.9.5` 同步；`update.dart` 兜底常量同步为 `0.9.5`）。

## 16. v0.9.7：表演「加戏/方向错」硬规则 + 四条遗留收尾（用户 2026-10-06）

用户原话（表演逻辑）：「酸雨打下来……宗馨薇没命地往前跑……她伸出右手扶住旁边湿漉漉的墙，右手那三根金属指头扣住墙面，指缝勾下几片旧广告……**应该是重点表现跑路动作不稳，然后马上要摔倒了，扶到墙上，义体的金属手在墙上扣住，顺势扫掉了几个旧广告**……但**现在的视频提示词就变成了，跑到小广告之前专门撕掉，揣起来接着跑**……而且**居然又往回跑**……剧本化的技能到底接好没有啊。」

### 16.1 接线复核（先给证据）
- **script（剧本化）接线是接上的**：`lib/tools.js:36` 在 `SUB_AGENTS` 注册 `script = { prompt:"agents/script.txt", output:"script.json", key:"scenes" }`；`lib/pipelineFacts.js:21 scriptFact()` 读 `script.json` 并把它作为**内容事实来源**注入；注入点：`lib/tools.js:75`（`buildSegmentFacts` → segment）、`lib/enrich.js:77`（`buildEnrichFacts` → enrich）、`lib/qc.js:74/122`（qc:extract / qc:segment）；技能映射 `lib/skills.js:58`（script → 05-script-polish + 11-script-craft）。真实任务 `v2/data/job-ea7257/script.json` 已落盘并含对应动作行（`△ 她伸出右手扶住湿墙，三根金属指头扣住墙面，指缝勾下几片旧广告`）。
- **表演/分镜技能确实挂在 enrich**：`lib/skills.js:70 ENRICH_STATIC_SKILLS` = 06 + **07-acting** + 00 + 08（+10/11/13/14）→ 由 `lib/enrich.js:212` 拼进 enrich system；按段条件技能 `lib/skills.js:89 MODE_SKILLS { 武戏→08h, 环境→08f }` → 由 `lib/enrich.js:51 enrichModeSkillNotes(seg.mode)` 拼进**当轮 facts**（走 user 侧，避免 system 首段写死污染其余段）。
  > **已被 §22 取代（渐进式加载）**：`ENRICH_STATIC_SKILLS` 已删；enrich system 改为常驻【技能索引 + 硬条款】，技能正文按需 `read_skill`；按段条件技能改为**点名**（程序只按 `mode` 说"该读哪个"）。
- **诚实结论（根因证据）**：真实任务 `v2/data/job-ea7257/segments/1/prompt.h3.txt` 现存的提示词里**没有**「撕 / 揣起来 / 往回 / 回头跑」这些词（全库 `*.txt` 检索无命中；只有 `props.json` 某道具 `trajectory` 写了「兜里揣着」）。也就是说：**用户描述的那一版坏提示词在当前 v2 产物里已经不在（应是更早版本/已被 0.9.5–0.9.6 批次的改动覆盖）**，程序侧无法据此定位到"是哪条规则缺失"的**运行时**证据。因此本轮按用户口径把规则**写死**为可核判据（见 16.2），并**造等价违规夹具**在质检链路里真触发验证（见 16.3）。
- 根因判断（按规则覆盖面，非运行时实锤）：旧提示词的「走位与位置关系」只覆盖 藏身/朝向/相对位置/轴线/位置变化路径，**没有"移动方向不得与原文相反"**；通用铁律里**没有"不许新增原文没有的动作/动机/道具操作/目标"与"次要结果不得升格为主动作"**；于是模型把「顺势勾下旧广告」这一**次要结果**升格成了主动作（停下专门撕、揣起来）并给了它一个走位（往回）。→ 对应补 4 条硬规则 + 2 条质检判据。

### 16.2 写死的硬规则（只改提示词与技能，程序不替 agent 判内容）
- `prompts/agents/enrich.txt`：新增「表演与动作：不许加戏 / 主次分明 / 方向一致」四条（①不许加戏 ②主次不得颠倒 ③方向一致 ④表演落到身体）；「走位与位置关系」补一条「**移动方向必须与原文一致**」。
- `prompts/agents/script.txt` 硬规则：动作行只外化原文已有事实，**不得新增原文没有的动作/动机/道具操作与目标**；移动方向/走位以原文为准。
- `prompts/skills/07-acting.md`：末尾追加「**附：v2 补充段（表演必须服从原文事实）**」（四条：加戏/主次/方向/身体）。旧仓库原文不改；v2 的 06–09 其余正文一字不改（`lib/skills.js` 头注已注明此唯一例外）。
- `prompts/qc/segment.txt`：新增两条可核判据 13（**原文没有的动作/道具操作/动机** → 判需修正或如实升级，引原文句）与 14（**移动方向与原文矛盾** → 判需修正或如实升级）。
- 「同一口径只写一处」：正文规则只在上述提示词/技能里各写一份；程序侧不新增任何内容判定（`lib/qc.js` 只搬运 agent 结论、不动内容）。
  > **已被 §17 收敛**：本节 16.2 里带「撕 / 揣 / 往回」例子、且在 enrich / script / 07 / qc 各写一份的这批条款，已**去掉特制例、合并为 07 里的一段通用原则（唯一一份）**——以 §17 为准。

### 16.3 四条遗留收尾
1. **「介入」按钮 → 「对话」**：`client/lib/widgets/segments_view.dart:158`（行为不变，仍打开聊天窗）；相关注释（`segments_view.dart` / `job_actions.dart`）同步。旧断言 `client/test/job_actions_test.dart:73` 由 `find.textContaining('介入')` 改为 `'对话'`（理由：本条文案就是任务要求的改动，断言跟随文案，非放松）。
2. **聊天窗轮询自适应**（唯一实现 `client/lib/widgets/intervene_chat.dart`）：基准间隔＝设置 `ui.intervenePollSeconds`（默认 4）；连续无新内容逐级降频（基准 → 2×基准 → **15 秒封顶**），一旦有新内容**立即恢复基准**；窗口**不可见**（`WidgetsBindingObserver` 生命周期非 resumed）或**已关闭**（dispose）时**不轮询**。设置项落在服务端 `lib/settings.js`（`NEW_DEFAULTS.ui` / `SCHEMA.ui` / `upgradeSettings` 补默认，新增组 `ui`）与客户端设置面板「其他」组（`client/lib/widgets/settings_fields.dart`）。
3. **会话条头部窄宽 overflow 修复**：`client/lib/widgets/sessions_panel.dart` 的 `_MessageTile` 头部 Row，来源标签改 `Flexible + TextOverflow.ellipsis`（320px 不报 RenderFlex overflow）。
4. **四件事复核（上一批 0.9.5/0.9.6 已完成，本轮只复核、未重做）**：①放大命名——`settings_fields.dart`「出图 · SeedVR 放大」/「正片档 · 潜空间放大（可选增强）」+ `lib/media.js` sizeNote；②时间精简——`client/lib/log_mapper.dart:48 formatStamp`（同天 `HH:mm`、跨天 `MM-DD HH:mm`）；③草稿档质检——`lib/continuity.js:65 extractProcessFrames`（正片档优先、无正片回退草稿档，帧名 `f_*`/`d_*`）+ `qcVideo.js` 回传 `tier`；④正片档事实口径——`lib/videoWorkflow.js:250 describeVideoPipeline` / `:261 finalTierFactText`（先写正片定义再标两个可选增强）。均在位、无半成品。

### 16.4 验证
- 新增 `test/verify_v097.mjs`（已并入 `test/run_all.mjs` 默认清单）：`node test/run_all.mjs` = **13/13 脚本通过 + 零残留自检 exit=0**；真实 ComfyUI 队列全程 **0/0**（一律 mock/干跑，未向推理端发大请求）。
  - A/B：script 接线（注册/提示词/产物/注入 segment+enrich）与 enrich 技能映射（静态 06/07/00/08+10/11/13/14；条件 08h/08f）逐条断言通过。
  - C：用**用户那段真实原文**端到端一次（mock 模型）→ 产出 `prompt.h3.txt` 含「跑不稳 / 几乎摔倒 / 扶墙 / 金属指头 / 扣住墙面 / 顺势勾下」，**不含**「专门 / 揣 / 往回 / 回头」。
  - D：两条质检判据真触发——造「停下专门撕下广告揣进兜里」→ `qc:segment` 判升级；造「往回跑 / 回头跑」（原文「没命地往前跑」）→ 判升级；两例质检材料里同时有违规句与原文句（可核判据）。
  - F：设置 `ui.intervenePollSeconds` 结构校验（接受 4、拒绝 0/601/4.5）+ 缺键补默认 4（幂等）。
- `flutter analyze` = `No issues found!`；`flutter test` = **126 全过**（新增轮询 5 条 + 窄宽 1 条；改 `job_actions_test.dart` 文案断言 1 条）。
- 打包：`build-installer.ps1 -Version 0.9.7` → `installer_output/H3剧情工作台_v2_Setup_0.9.7.exe`（24.07 MB）。
- 服务端重启：`scripts/stop-v2.ps1` → `scripts/start-v2.ps1 -NoClient`，`GET http://127.0.0.1:8790/api/jobs` = `ok=true count=1`；`GET /api/settings` 的 `settings.ui = {"intervenePollSeconds":4}`（来源 default）。

版本：**0.9.7**（`client/pubspec.yaml` 的 `version: 0.9.7+1` + `installer.iss`，由 `build-installer.ps1 -Version 0.9.7` 同步；`update.dart` 兜底常量同步为 `0.9.7`）。

## 17. 提示词收敛：去掉特制化条款、规则单一化（提示词层；未动客户端版本，用户 2026-10-06）

用户原话：「**我不要特质化规则，我想知道之前的技能是否能覆盖到这一点**」。即：上一轮为修「表演加戏（把"顺势勾下广告"演成"专门去撕、揣起来"）」与「方向错（居然往回跑）」往提示词里加的那批条款，本来就该先查**既有技能是否已覆盖**；覆盖了不该再加，没覆盖的只该用**通用原则**补，不许举例式特制。

### 17.1 审计：既有技能对六个要点的覆盖情况（逐条可核）
| 要点 | 判定 | 依据（文件:行号 + 原句摘录） | 缺什么 |
|---|---|---|---|
| ①只写原文动作，不添加原文没有的动作/道具操作 | 部分覆盖 | `agents/script.txt:54`「不得新增骨架/原文没有的事件」；`:57`「不得改写剧情事实与人物关系」；`skills/05-script-polish.md:118`「不擅自改剧情事实」；`director_skill.txt:3`「剧情事实…铁律不得改动」；`agents/enrich.txt:40`「原文的事件照演…不改因果」 | 覆盖的是**事件/剧情事实**层；"动作/道具操作"这一粒度没有点名条款 |
| ②不添加原文没有的动机/目标 | 部分覆盖 | 同上（"不得改写剧情事实/人物关系"可包住） | 无任何条款点名"不得添加动机/目标/意图" |
| ③动作主次（次要结果不得升格主动作、不得围绕它设计镜头/走位/时长） | 未覆盖（通用层） | 只有专项：`skills/08f-still-motion.md:43`「1 主动作+1 物理伴随运动+1 观察层」（无人物段）、`skills/08h-combat.md:48` 打斗动作链 | 人物段的**通用**主次判据没有 |
| ④移动方向/朝向与原文一致（含禁反向；越轴/方位一致） | 部分覆盖 | 镜间方位/越轴/出入画一致：`skills/08-shot-design.md:79-81`、`skills/09-continuity.md:55,77,88`、`skills/06-consistency-lock.md:118` | "移动方向必须与**原文**一致、不得反向"没有 |
| ⑤表演落到可见身体细节（不许抽象情绪词/旁白） | 覆盖 | `skills/07-acting.md:33,79-91,100-107,140-141`；`skills/05-script-polish.md:92`；`skills/11-script-craft.md` §五；`director_skill.txt` §一；`h3_shooting_rules.txt:120` | —— |
| ⑥并发动作用（顺势/同时）的主次 | 未覆盖（通用层） | 仅 `skills/08f-still-motion.md:43-49` 对无人物段定义"主动作/伴随运动同源" | 人物段"顺势层"的主次没有 |

**结论句：既有技能对这件事的覆盖情况是——⑤完全覆盖；①②④在「不得新增原文没有的事件 / 不改剧情事实 / 镜间方位一致」这一层已有笼统基础（部分覆盖，缺"动作·动机"粒度与"方向与原文一致"）；③⑥在通用层确实空白（只有 08f 无人物段与 08h 打斗段是专项）。**

### 17.2 收敛（去特制例，规则只留一份）
- **删（已被既有覆盖 / 属重复）**：
  - `prompts/agents/enrich.txt`：删掉整块「表演与动作：不许加戏 / 主次分明 / 方向一致」四条，与「走位与位置关系」里那条「移动方向必须与原文一致」——07 技能已含且 07 就在 enrich 的 system 里（`lib/skills.js:71 ENRICH_STATIC_SKILLS`）。
    > **§22 起已变**：07 **不再内联进 enrich 的 system**（改"索引 + 按需 `read_skill`"）；本节这条"07 就在 system 里"只在 v0.9.7 语境成立。**注意**：本条也是"字幕/夸张"类硬口径的来源之一，§22 的 `HARD_CLAUSES` 已把"不加戏/外化/字面化"三条重新常驻，口径未丢。
  - `prompts/agents/script.txt`：删掉「动作行只外化原文已有的事实，不许加戏…」（带"指缝/专门撕/揣起来"例）与「移动方向/走位以原文为准…」——前者与同文件 `:33` 的动作示例重复、且被 `:54/:57` 既有通用条覆盖。
  - `prompts/skills/07-acting.md` 里"表演落到身体"那条（⑤已被 07 正文 §五/§十一覆盖）。
- **改写为通用（去掉本例具体词，唯一一份）**：`prompts/skills/07-acting.md` 末尾「**附：动作与原文事实（v2）**」＝「动作只来自原文 / 主次不得颠倒 / 方向与原文一致」三条，**不含**"广告/撕/揣/往回"等本例措辞。
- **保留为校验层（去例词）**：`prompts/qc/segment.txt` 第 13/14 条（质检是校验层，与既有第 9 条镜像"走位"同一格局）——只留通用判据，删掉"指缝勾下几片旧广告 / 往回跑 / 回头跑 / 折返"这些例子。
- **程序侧**：`lib/skills.js` 头注同步（说明 07 的唯一例外与唯一实现）；不改任何内容判定（`lib/qc.js` 照旧只搬运 agent 结论）。

### 17.3 验证
- `test/verify_v097.mjs` E 段整体改写为"收敛后落位"断言：E1/E2（07 是唯一一份且不含本例特制词）、E3（enrich 不再重复）、E4（script 既有通用条仍在、例式条已删）、E5（qc 判据去例词）、E6（扫 `prompts/` 12 个规则文件，`指缝/专门撕/揣/回头跑/往回跑` **零命中**）、E7。B3、D0 断言同步改为通用措辞。
- `node test/run_all.mjs` = **13/13 脚本通过 + 零残留自检 exit=0**；`GET http://127.0.0.1:8188/queue` → running=0 pending=0（全程 mock/干跑，未向推理端发大请求）。
- `flutter analyze` = `No issues found!`；`flutter test` = **126 全过**（本轮未改客户端，属回归）。
- **未打包、未提客户端版本**：本轮只改提示词/技能、验证脚本与文档，`v2/client` 无改动 → 按口径不提版本、不打包（版本仍为 0.9.7）。
- 服务端重启：`scripts/stop-v2.ps1` → `scripts/start-v2.ps1 -NoClient`，`GET /api/jobs` = `ok=true count=1`。

## 18. v2 用户实测任务 job-f95990 报的四类 bug 修复（2026-10-06；**未改客户端，故不提版本、不打包**）

用户用真实任务 `v2/data/job-f95990`（只读参考，全程未改它）实测后报：出片报"无参考图"、台词超长没被拦、子 agent 撞满工具轮上限、看不到转场。逐条查清根因并修（**同一个东西一份实现**）。

### 18.1 ① refs.json 形状不统一 → 出片报"无参考图"
- **现象/证据**：`segments/1、2、4、6/refs.json` 是**裸数组**，`segments/3、5` 是**对象** `{segment,scene,refs,missing,notes,issues,continuity}`。出片读端 `lib/media.js:345` 只认 `data.refs` → 裸数组段读到 0 → 日志 `call_media/video/notice:"该段 refs.json 为空：将以纯文本条件出片（无参考图）"`（seg1/2/4/6 各一条；seg3/5 正常带图）。
- **根因（钉死）**：**不是时序问题**，是**写端有两处**——① 程序写端 `lib/enrich.js`（对象形状，现抽成 `lib/continuity.js:writeSegmentRefs`）与 `lib/segmentRestructure.js`；② **总控 agent 用 `write_file` 手写产物**（它没有 refs.json 的形状契约，自造了裸数组）。`log.ndjson` 实证：`turn 16` 总控 `write_file` 把 `segments/1/refs.json`、`segments/2/refs.json` 覆盖成裸数组（diff 的 `firstRemoved` 正是旧的对象形状 `{"segment":1,"scene":"酸雨巷子"…}`）、`turn 17` 总控 `write_file` 新建 `segments/4/refs.json`（裸数组）。seg3/5 是 enrich 正常产出的对象，故带图成功。
- **修法（一处实现 + 读端兼容 + 不静默）**：
  - 形状口径唯一放 `lib/tables.js`：`refsListOf`（读，兼容裸数组/对象）、`refsShapeIssue`（诊断，异常如实报）、`canonicalRefsPayload`（写，唯一形状）、`normalizeRefsFileText`（把 agent 手写的裸数组规范成对象，refs 逐条保留）。
  - 写端唯一实现 `lib/continuity.js:writeSegmentRefs`；`enrich.js`、`segmentRestructure.js` 都改走它。
  - **堵根因**：`lib/agentTools.js:writeFileTool` 在落盘前，对 `segments/<n>/refs.json` 一律规范化（含 `refs-shape-normalized` 留痕）——总控再手写裸数组也会落成对象。
  - 读端唯一实现 `lib/continuity.js:readSegmentRefs`（兼容两种形状；形状异常写 `refs-shape-mismatch` 日志，**不静默当空**）；`media.js`、`continuity.js`、`state.js`、`assets.js`、`qcVideo.js` 全部改走它/`refsListOf`。
- **验证**：`test/verify_refs_dialogue_tools.mjs` ① 段四条断言（裸数组→2 条 / 对象→2 条 / `[]`→0 条且无异常 / `{foo:1}`→0 条且**如实报形状异常**)＋写端唯一实现＋`write_file` 规范化留痕＋源码实证。

### 18.2 ② 台词时长硬上限没被当判据
- **现象/证据**：`prompts/agents/enrich.txt:34` 写着"15 秒约 40—46 字，**46 字为硬上限**"，但 `segments/4/prompt.h3.txt` 的台词行 **177 汉字**（超上限 3.5 倍），**既没拆、qc 也没拦**（`qc/segment.txt` 没有这条判据）。且原口径自相矛盾：同样写"2.4—3.4 字/秒"（15 秒应 36—51），却把硬上限固定成 46（**与时长无关**，20 秒段软上限 68 > 硬上限 46）；`prompts/usage_instructions.txt:78`"46 字是所有时长的硬上限"、`prompts/agents/segment.txt:6`"≤ 约 46 字"是同一根因的另两处。
- **口径（唯一一处，写进 `lib/sentences.js`）**：预算**随本段时长线性缩放**，速率 **2.4—3.4 字/秒**，**硬上限＝3.4 字/秒 × 时长**（15 秒 → 36—51、硬上限 51）。时长取 `segments.json` 的 `estSeconds`（缺则设置 `generation.defaultDuration`，再缺 15）——与 enrich 事实的取法一致。
- **判据（程序结构计数，允许）**：`qc.js` 的 `buildSegmentFacts` 数 `<d>…</d>` 里的汉字数（`sentences.extractH3Dialogue`）vs 硬上限，超了就在材料里写清"实装 N 字、超过硬上限 M 字、**判需修正**（拆到相邻镜头、不删改台词）"；`qc/segment.txt` 新增判据 15。提示词里"46 字硬上限"的数字一律删掉、改为以程序给的为准（`enrich.txt` / `usage_instructions.txt` / `segment.txt` 三处同步）。
- **验证**：`test/verify_refs_dialogue_tools.mjs` ② 段——用 `job-f95990` 真实 seg4 台词跑：计数 **177 汉字 > 硬上限 51**，材料注入"173…超过硬上限 126 字"，`qc:segment` 判 `escalated`；短台词（25 字）判 `pass`。

### 18.3 ③ 子 agent 撞满 8 轮工具上限（真机复现 6 次）
- **现象/证据**：`log.ndjson` 里 `script ×3`、`sound ×1`、`dialogue ×2` 均为"工具调用轮数达到上限 8 轮，仍未给出最终结果"；`script` 从 01:28 折腾到 01:57 才落盘。
- **根因**：`TOOL_CAPABLE_AGENTS` 把 `script/style/sound/sound:patch/dialogue` 也算作"有工具"，但这些 agent 的产物**由程序从它们返回的 JSON 落盘**（`tools.js:callAgent`、`soundPatch.js` 合并），根本不需要工具；弱模型拿到工具协议就"只调工具、不给最终 JSON"，一路烧到上限。
- **修法（收窄＋提高＋如实停）**：① `TOOL_CAPABLE_AGENTS` **收窄到 `enrich` + `qc:*`**（最小必要），`soundPatch.js` 同步不再注入工具；② 轮数上限默认 **8 → 16**（`agentContext.js` 的 `AGENT_TOOL_ROUNDS_DEFAULT`；`v2/settings.json` 的 `agent.toolRounds` 也由 8 改 16 使其对本机立即生效），可配 1~50；③ `subAgentToolsDoc()` 写死"收尾硬要求：用完工具必须只回最终 JSON、不得再带 tool_calls"；④ 超限**如实停**（`askAgent` 原行为保留：`ok:false`、`error` 写明上限、`toolLimitReached=true`，无静默重试）；⑤ 提示词 `prompts/conductor.txt` 同步写明"只有 enrich/qc:* 有工具、其余由程序落盘"。
- **验证**：`test/verify_refs_dialogue_tools.mjs` ③ 段——mock 模型连续调工具 → `ok:false` 且写明上限、本轮 LLM 调用次数＝上限（有界、不空转）；调一次后收尾 → `ok:true`；收窄后 `script` 请求 system **不含工具协议**、单次调用、产物由程序落盘。

### 18.4 ④ 转场是否进了段 refs（查清 / 报告）
- **结论：转场链路是通的**：`type:"transition"` 条目**能写进段 refs、出片时也真被带上**。证据：`transitions.json` 里 `index:2`（`蓝色垃圾桶/雨棚下→巷子→市场口过渡段`，`bridgeNeed:需要`，`image.file:transitions/…png`）→ `segments/3/refs.json` 的 `refs[2]` 正是这条（`type:transition`）→ `log.ndjson` 的 `call_media/video segment:3 phase:done` 的 `refsUsed` 第 3 条 `uploadedAs:"v2ref_job-f95990_3_2.png"`（作为 `<Picture 3>` 真喂给了模型）。
- **为何用户"看不到"**：本任务 15 处换场里只有 4 处 `bridgeNeed:需要`（有转场图），其余是硬切/同场景延续（**按设计就不生成转场图**）；这 4 处中，`toSegment:3` 那处正常进了 seg3 的 refs，而 `toSegment:6` 那处（`雾港下环西区市场→水摊`，已出图）**没进 seg6 的 refs**——因为 **seg6 的 refs 被总控手写覆盖（同一根因①）**，手写时漏了这条。故"看不到转场"＝①的形状/手写根因的一个表现 + 客户端展示（本任务不改客户端）。**修**：① 的规范化只保证形状，不替 agent 补条目；要减少这类"手写丢条目"，靠 §18.3 收窄工具后总控更少地手写段产物（本任务未改客户端展示，如实报告）。

### 18.5 验证（真跑，贴实际输出）
- `node test/run_all.mjs` = **14/14 脚本通过 + 零残留自检 exit=0**；真实 ComfyUI 队列全程 **0/0**（全程 mock/干跑）。
- `flutter analyze` = `No issues found!`；`flutter test` = **126 全过**（本轮未改客户端，属回归）。
- 服务端重启（`node lib/server.js`）→ `GET /api/settings` 的 `agent.toolRounds=16`、`GET /api/jobs` = `ok=true count=1`。
- 改动的旧断言：`test/.data-baseline.json` 由旧夹具 `job-ea7257` 刷新为当前真实任务 `job-f95990`（**理由**：基线口径就是"当前真实 data 目录清单"，旧夹具已不存在、用户真实任务已新增；按 `verify_no_residue.mjs --update` 的既定说明刷新，非放松断言）。
- **未打包、未提客户端版本**：本轮只改后端 `lib/`、提示词、测试与文档，`v2/client` **零改动** → 按口径不提版本（仍为 0.9.7）、不打包。

## 19. v0.9.8：台词口径改「每秒 3 字」+ qc:video 乱码根因 + QC 人话 + 写权限白名单 + 正片耗时排查（用户 2026-10-06）

### 19.1 ① 台词口径统一为「每秒 3 字」（唯一一处实现）
- 用户原话：「**台词改成每秒 3 个吧，15 秒 45 个也好算**」。
- 实现（`lib/sentences.js`）：`DIALOGUE_RATE = 3`；`dialogueBudget(d)` → `{duration, rate:3, min, max, hardCap}`，四值皆为 `round(d × 3)`（**预算＝硬上限**）。**15 秒 → 45、20 秒 → 60、10 秒 → 30**。旧的 `DIALOGUE_RATE_MIN/MAX`（2.4/3.4）已删除。
- 时长口径不变（**唯一**）：`segments.json` 的 `estSeconds` → 缺则 `generation.defaultDuration` → 再缺 15。
- 提示词同步（不再写死 2.4/3.4/51 这类数字）：`prompts/agents/enrich.txt:34`、`prompts/agents/segment.txt:6`、`prompts/usage_instructions.txt:79`。
- 判据同步：`lib/qc.js:124-128`（用 `dialogueBudgetText` + `超过硬上限 N 字`，N 由**同一个** `hardCap` 算，不再有硬编码）。
- 断言：`test/verify_refs_dialogue_tools.mjs` ②-1（15/20/10 三档 + rate=3）、②-1b（`sentences.js` 里 2.4/3.4 零命中）、②-2（30 字通过）、②-3（**真实 seg4 台词 177 汉字仍被拦**，超 132）、②-5/②-6（提示词同步）。

### 19.2 ② qc:video「乱码」：三层定界 + 修法（**文件本身乱码，根因在读端把二进制当文本读**）
- **文件层（`node -e` 实证）**：`v2/data/job-f95990/sessions/qc_video.jsonl`（1,051,283 字节）**是合法 UTF-8**——头部 hex `7b22726f6c65223a2273797374656d22...`＝`{"role":"system","at":"2026-10-06T02:54:52.004+08:00","text":"你是 H3 视频过程检查员…`，214 行逐行 `JSON.parse` 全部成功；但**内容里含 104,957 个 U+FFFD 替换符**，集中在 **21 条 `role:"user"` 的【工具结果】消息**。
- 那 21 条的解析片段：`{"tool":"read_file","ok":true,"result":{"ok":true,"tool":"read_file","path":"data/job-f95990/segments/3/tail.png","bytes":613659,"text":"\uFFFD PNG\r\n\u001a\n\u0000\u0000\u0000\rIHDR"…` → **PNG 二进制被当成 UTF-8 文本读**后落进了会话。
- **接口层**：`GET /api/jobs/<id>/sessions/qc:video` 走 `lib/httpUtil.js:sendJson`（`Content-Type: application/json; charset=utf-8`），客户端 `api.dart` 用 `res.body` 解码 → **传输正常**（不是接口问题）。
- **客户端层**：原 `session_mapper` 原样展示该 user 文本（非 JSON 形状，故未走"结构化数据"提示）→ 用户看到的乱码。
- **根因**：`lib/agentTools.js:readFileTool` 原先 `fs.readFile(abs, "utf8")` 读 **PNG/MP4**（qc:video 实测 `read_file segments/3/tail.png`、`segments/6/frames/d_005.png`）→ 二进制 → 10 万+ U+FFFD 写进会话文件。**修写端**＝修"产生这段文本的那一方"。
- **修法**：`readFileTool` 增加**二进制拦截**（扩展名白名单 + 前 8KB NUL 字节嗅探双判，`lib/agentTools.js:20-30`）；命中 → 如实拒绝（`binary:true`、**不返回 text**）并记 `agent-tool read_file binary:true` 日志；`subAgentTools.doc()` 写明"read_file 只读文本，图片/视频读不了，别 read_file 读 png/mp4"。
- 客户端顺带（见 19.3）：`【工具结果…】` 的 user 消息翻成人话逐条，**不再把工具结果原文/二进制铺在主视图**。
- 断言：`test/verify_refs_dialogue_tools.mjs` ⑤-1..⑤-4（PNG 拒绝／进日志／文本照常／内容嗅探）；客户端 `render_test.dart`（工具结果不含 U+FFFD）。
- **历史数据保持不变**：`v2/data/job-f95990` 只读，那 21 条历史乱码**保留原样**（可在「查看原始内容」里核对），不做就地清洗。

### 19.3 ③ 那两个 QC 的结论翻成人话（唯一一份映射 + 主视图零 JSON）
- 新文件 `client/lib/qc_mapper.dart`（**唯一一份实现**；session_mapper 与 log_mapper 都取它）：
  - `renderQcConclusion`（fixes/escalations 形状）→`段质检／提取质检：自己修好了 N 处：· 小节「…」→ 已改为：…`、`…：改不动，已升级 N 条：· …（原因…）`、无问题→`…：通过（未发现问题，无需修改）。`；
  - `renderQcVideo`（ok/confident/issues/promptFeedback 形状）→`成片校验：判定合格/不合格｜问题：…｜提示词需修正：…｜图片记忆 N 条｜…`；
  - `renderToolCalls`→`要调工具（N 个）：读文件 …`。
  - **如实说明**：qc:video 的结论 JSON **没有段号/档位字段**，故**不编**"第 N 段（正片档）"，只按它真给的字段说。
- 调用点：`client/lib/session_mapper.dart`（会话消息）+ `client/lib/log_mapper.dart: _qc` 的 done 分支（运行日志）——**同一映射只写一处**。
- 主视图零 JSON：`renderSessionEntry` 改用**配平 JSON 提取**（新 `_balancedSlice`：容忍前后分析文字、``` 围栏、字符串内括号）；**被截断的 JSON**（真实会话里确有一条少一个 `}`）不再裸放；`{"tool_calls":[…]}`、`【工具结果…】` 都翻人话；原始内容一律「查看原始内容」可核。
- 断言：`client/test/render_test.dart` 新增 3 条（qc:video 人话、映射只写一处、截断 JSON/工具调用/工具结果都不裸 JSON）。

### 19.4 ④ 写权限白名单（唯一一处实现，数据驱动）
- 新文件 `lib/writeScope.js`：`WRITE_SCOPES`（各写手**自己负责的产物**）+ `PRODUCT_PATTERNS/PRODUCT_DIRS`（登记产物）+ `decideWrite/isProduct`。
  - `enrich`→`segments/*/prompt.h3.txt`、`segments/*/refs.json`；`qc:segment`→再加 `segments.json`；`qc:video`→`segments/*/prompt.h3.txt`；`qc:extract`→`roles.json/scenes.json/props.json`。
  - **总控（conductor）无自己的产物**：只许写**非产物**路径（任务簿记、仓库代码/提示词/设置）；任何登记产物一律拒绝（要改 → `call_agent` 交给对应 agent，或走 `restructure_segments`）。**给理由（文档在此）**：总控手写段产物是 job-f95990 的真实事故——`log.ndjson` 实证总控 `write_file` 把 `segments/1、2、4、6/refs.json` 覆盖成裸数组，并在 `v2/` 根手写 `script.json`/`dialogue.json`（那本是 script/dialogue 子 agent 的产物）。
- 落地点：`lib/agentTools.js:writeFileTool`（**越权一律拒绝**：不写盘 + `event:"write-denied"` 日志，含请求路径 `path` 与允许清单 `allowed`）。子 agent 身份由 `ctx.agentScope`（`subAgentTools.js` 注入）。
- 断言：`test/verify_refs_dialogue_tools.mjs` ④-1（合法产物可写）、④-2/②b/②c（越权拒绝＋write-denied 日志＋未落盘）、④-3（**总控写段产物被拒**）、④-4（总控簿记仍可写）、④-5（唯一实现）。

### 19.5 ⑤ 正片耗时异常（夜里有一次跑了 4 小时）排查：还原比对 + 只读证据 + 结论
**还原（零提交）**：v2 **不落盘**提交的 workflow（`lib/media.js` 只记 `tierInfo` 回读值）→ 用 `buildVideoWorkflow` **离线重建**同一参数的计算图比对。ComfyUI `/history` 现为 `{}`（服务已重启）→ **无法从节点侧还原当时提交的完整 prompt 图**（如实说明）。**全程未提交任何 ComfyUI 任务**（`GET /queue` 前后 running/pending 均 0/0）。

比对表（`job-f95990` 正片档，全部同一台节点「默认算力节点」＝`http://127.0.0.1:8188`，`maxConcurrency:1`）：

| 段（final） | 时长 | 帧数（离线重建） | 分辨率/步数 | 潜空间放大/二采（实际接线） | 生成耗时 |
|---|---|---|---|---|---|
| seg1 | 15s | 362 | 1024×576 / 10 | 关 / 关 | 14.8 min |
| seg3 | 15s | 362 | 1024×576 / 10 | 关 / 关 | 15.6 min |
| seg1′ | 15s | 362 | 1024×576 / 10 | 关 / 关 | 13.8 min |
| seg2 | 15s | 362 | 1024×576 / 10 | 关 / 关 | 15.8 min |
| seg4 | 18s | 430 | 1024×576 / 10 | 关 / 关 | 20.9 min |
| **seg5** | **20s** | **481** | 1024×576 / 10 | 关 / 关 | **240 min（超时被停）** |
| seg5′ | 20s | 481 | 同上 | 同上 | 52.6 min（用户取消） |

- **逐项比对结论：参数一致、没有额外支路被误开。** ① `settings.json:59-60`＝`useLatentUpscale:false / useSecondPass:false`；② 离线重建读回：`811.video_latent→809`、`46/47.samples→809`、`active={latentUpscale:false, secondPass:false, concat:false, separate:true}`；③ 模板节点 810（`MinimaxH3LatentUpscaler3D`）**不是 OUTPUT_NODE**（`GET /object_info/MinimaxH3LatentUpscaler3D` → `output_node=false`；ComfyUI 0.38.2 的 `execution.py:1128 validate_prompt` 只把 `OUTPUT_NODE=True` 的节点当 outputs，`execute_async:779` 只跑 outputs 及其依赖）→ 未被引用的 810 **确实不会被执行**，故"只改接线、不删模板节点"的关断方式**成立**，**没有"支路没真关"的 bug**；④ 帧数只差 481/430 ≈ 1.12×，而耗时差 240/20.9 ≈ **11.5×** → **与任务参数无关**。
- 只读证据：`GET /queue`＝running 0 / pending 0（前后皆 0）；`GET /system_stats` → ComfyUI **0.38.2**、`cuda:0 NVIDIA GeForce RTX 4080 Laptop GPU`（vram 12GB）、启动参数 `--dont-upcast-attention --preview-method auto --disable-smart-memory --cuda-malloc`；`nvidia-smi`（**只读**）→ RTX 4080 Laptop、**Current Power Limit＝175W（＝Max，未限功率）**、Default 80W、空闲 26W、SM 1665MHz；日志 `compute/select` → seg5 final 06:13:44 选到该节点时 `idle:true, queueLength:0`（**无排队**，06:13→10:13 全程"生成中"，`queueMs=0`）；草稿档同参数耗时在 **8–24 min** 间大幅波动（seg3 draft 23.9 min 甚至慢于其 final 15.6 min）。
- **结论（强度：中）**：**不是"提交的任务不对"**——参数/帧数/支路与正常段完全一致（有数据）；**指向节点/机器侧**（本机 ComfyUI 在这一轮 GPU 上卡住或极慢），最可能是该次执行在节点侧停滞/掉速（如 `--disable-smart-memory` 反复卸载-装载大模型，或 H3 自定义节点该次卡死）。**但无法 100% 坐实具体原因**：ComfyUI `/history` 已清空、当时的 GPU 利用率/时钟已无法回看。→ 本轮**不改硬件/节点设置**，如实报告。
- **发现并如实报告的看门狗缺口（本轮未改，改动面大、需真机验证）**：`lib/comfy.js:waitForHistory` 只看 `/queue` 与 `/history`，而 `/history` 在完成前为空 → 生成中**收不到采样进度**，`no-progress`（需 `sawProgress`）永不触发 → 卡死只能靠 `generation.final.timeoutMinutes=240` 兜底（本次正是走到 240 分钟）。建议下一步：接 ComfyUI WebSocket 的 `progress` 事件做真实"零进度"看门狗（或至少让 `stallMs` 也覆盖"从未有进度"）。

### 19.6 ⑥ 版本与重启
- 客户端有改动（②③）→ 提版本 **0.9.8**：`client/pubspec.yaml`（打包前原值 **`version: 0.9.7+1`** → `0.9.8+1`）、`client/installer.iss` 的 `MyAppVersion`、`client/lib/update.dart` 的 `kClientVersion` 三处同步。
- 打包：`v2\client\build-installer.ps1 -Version 0.9.8` → `installer_output/H3剧情工作台_v2_Setup_0.9.8.exe`。
- 服务端重启：`scripts\stop-v2.ps1` → `scripts\start-v2.ps1 -NoClient`；`GET http://127.0.0.1:8790/api/jobs`。

### 19.7 验证（真跑）
- `node test/run_all.mjs` = **14/14 脚本通过 + 零残留自检 exit=0**。
- `flutter analyze` = `No issues found!`；`flutter test` = **129 全过**（新增 3 条）。
- 真实 ComfyUI 队列前后 **0/0**（全程 mock/只读；**未提交任何 ComfyUI 任务**）。
- **改动的旧断言（逐条理由，均为跟随口径/白名单，非放松）**：
  1) `test/verify_refs_dialogue_tools.mjs` ②-1/②-2/②-3/②-5/②-6：台词口径由「2.4—3.4 字/秒（15s→36-51、硬上限 51）」**改为「每秒 3 字（15s→45）」** → 跟随用户新口径；②-3 的"超出"由 126 变 132。
  2) 同文件 ①-6：`write_file` 的 ctx 由 `by:"conductor"` 改为 `by:"subagent:enrich", agentScope:"enrich"` → ④ 收窄后**总控已不许手写 refs.json**；该断言本意是验"手写裸数组被规范化"，改由**有权写该产物**的 enrich 验（口径未放松）。
  3) `test/verify_v09.mjs` 任务2：子 agent 写路径 `segments/1/notes.txt` → `segments/1/prompt.h3.txt`（qc:segment 白名单内的产物），断言 `wn === "fixed-by-qc"` → `wn.includes("fixed-by-qc")`（该文件随后会被"小节修正"落地改写，includes 更贴合真实落盘结果）→ 跟随 ④ 白名单。
- 单文件行数：QC 人话映射拆到 `client/lib/qc_mapper.dart`（`session_mapper.dart` 625 → 470 行，`qc_mapper.dart` 180 行）。

## 20. v0.9.9：script 凭空编的根因修复（材料装配唯一一份 + 只读工具 + 结构判据）+ 两个新质检 + 处理链（用户 2026-10-06）

### 20.1 P0 根因（先复核，贴证据）
- **代码层**：`lib/tools.js` 的材料装配**只覆盖两类角色**——`segment`→`buildSegmentFacts`、`roles|scenes|props`→`buildExtractFacts`（原文＋用户图）；**`script`/`style`/`sound`/`dialogue`/`transitions` 什么都不附**，只剩总控的 `scope`。同时 `lib/subAgentTools.js` 的 `TOOL_CAPABLE_AGENTS` 收窄到只剩 `enrich`+`qc:*`，**`script` 已无 `read_file`** ⇒ script **既无原文、也不能读文件**，只能凭空生成。
- **真实任务证据（`v2/data/job-50f94b`，只读）**：`sessions/script.jsonl` 第 2 行 `role:"user"` 仅 **114 字**、只含 `【任务】…`，**没有 `【用户原文】`**（`node` 实测 `hasUserOrig=false`）；第 3 行 `role:"assistant"` 即出现 **“沈清辞”**（原文是雾港赛博雨夜，无此人）。总控随后**手写** 348 字、705 字两轮纠正（“**上一版跑偏了，写成了林间空地/古装武侠（沈清辞、长剑、丹药、黑影）**，与本片完全无关，请丢弃重来”）。`qc:extract` 当时也抓到了这个矛盾。
- 结论：**根因成立**（程序只做结构，这里就是"装配漏了角色"的结构缺陷，不是模型内容判断问题）。

### 20.2 修法（同一个东西一份实现）
- **材料装配唯一一份**：新文件 `lib/materials.js`。`SUBAGENT_MATERIALS` 是**数据驱动的「角色→材料清单」表**（唯一一份声明，注释写明每个角色为什么需要这些）：
  - `script`＝`story`(原文)＋`tables3`(三张表，已产出则附、未产出如实说缺)＋`storyStart`(正文起始时间，口径唯一在 `jobSettings.js`)；
  - `style`＝`story`＋`tables3`；`sound`＝`tables3`＋`script`；`dialogue`＝`story`＋`tables3`＋`script`；`transitions`＝`story`＋`segmentList`(换场清单)＋`sceneTableBrief`(场景表摘要)；
  - **既有角色回归不变**：`roles/scenes/props`＝`storyStart`＋`story`＋`style`＋`userRefs`＋`uploadedImages`（逐字同旧 `buildExtractFacts`）；`segment`＝`segmentUnits`＋`sceneNames`＋`roleNames`＋`script`（逐字同旧 `buildSegmentFacts`）。
  - `tools.js` 的按角色 `if` 已删除（`buildSegmentFacts`/`buildExtractFacts` 移除，改调 `buildSubAgentMaterials`）；`transitions.js` 的换场清单/场景摘要也改调同一份。
- **script/style/dialogue 恢复「只读」工具**（`lib/subAgentTools.js`）：`TOOL_CAPABLE_AGENTS`（读写）＝`enrich`+`qc:*`；新增 `READONLY_TOOL_AGENTS`（`script`/`style`/`dialogue`）＝只给 `read_file/list_dir/read_state/list_state`，`subAgentToolRunner` 对只读 agent 的 `write_file` **直接拒绝**（产物仍由程序落盘）；`subAgentToolsDoc(agentId)` 只读/读写两版。写权限白名单**不放松**（`lib/writeScope.js`）。
- **提示词硬规则**（通用表述、无特制例）：`prompts/agents/script.txt`/`style.txt`/`sound.txt`/`dialogue.txt` 都加了【素材依据（硬规则）】——题材/人物/地点/道具必须来自原文或三张表；不确定就如实说缺什么；禁止虚构。
- **结构判据兜底（可核，不用题材词表）**：新文件 `lib/grounding.js`——`script.json` 里的**说话人/地点**必须能在**原文里出现**、或在**三张表名字/别名**里逐字找到；找不到 → 判「需修正或升级」（日志 `type:"script-grounding"`，带 violations 与 evidence）。段结构：`lib/validate.js` 把"场景名为空"标 `hard:true` → `validateStructure` 回 `hardIssues` → `tools.js` 命中即判需修正或升级（日志 `type:"segment-structure"`）。

### 20.3 Q1 两个新质检（与既有三个同构：独立会话/独立 system/独立提示词/一遍闭环/改不动如实升级）
- 注册在 `lib/qc.js` 的 `QC_AGENTS`：`qc:image`（提示词 `prompts/qc/image.txt`）、`qc:transitions`（`prompts/qc/transitions.txt`）。
- **`qc:image`**：校验某条参考图是否符合**该条目在表里的锚点**、画面有没有**混入不该有的元素**（可读文字招牌、场景元素混进角色定妆图…）。能就地改的＝改该条在表里的**锚点/生图提示词**（修正形状统一 `type/name/field/value`，走 `applyExtractFixes`）；真需重出图 → 如实升级。**不重出图、不提交 ComfyUI**。材料/取图见 `lib/qcImage.js:buildImageQcFacts`（图作视觉输入）。
- **`qc:transitions`**：核对 `transitions.json` 里 `bridgeNeed=需要` 的换场**是否真产出了图**、图与上下游段落**时空是否一致**（场景/时间/光线/方位）；缺图或矛盾 → 判需修正或升级（**不许静默放过**）。材料见 `buildTransitionsQcFacts`（已产出的转场图作视觉输入；缺图在事实里明确标"未产出"）。
- 写权限白名单：`qc:image`→三张表＋`transitions.json`；`qc:transitions`→`transitions.json`（`lib/writeScope.js`）。技能：`AGENT_SKILLS` 加 `qc:image`/`qc:transitions`（`lib/skills.js`）。
- **接线**：`prompts/conductor.txt` 的工具清单/逐段流水/质检位置都写进这两个质检；`lib/conductor.js` 每轮注入事实 `qcAgentsFactText()`（从 `QC_AGENTS` 注册表推，**如实告诉总控现在可用**）；**是否调用由总控决定（程序不强制）**。

### 20.4 Q2 处理链（质检判不通过 → 之后有没有重出）
- 用户原话：「之前的任务我看到有质控说不通过，但是有没有重新出我也不知道」。
- 新文件 `lib/handlingChain.js`（**唯一一份实现，服务端**）：`data/<job>/handling.json` 记录两类事件——质检结论（`recordQc`：status≠pass）与 `call_media`（`recordMedia`，成功/失败都记）。`buildChain` 对每条"需修正/升级"的质检结论，找它**之后**是否发生对应 target 的重出（video/image）→ `reout:{done,ok,count,at,detail}`——**找到＝已重出（带时间）；没找到＝尚未重出（留空 detail，绝不假装完成）**。
- 记录点（调用侧，单一映射）：`tools.js:callMedia` → `recordMediaCall`（**注意**：`handling.json` 在 `lib/progress.js` 里归**簿记**，否则"同一失败重复"会被误判成有进展——见 v0.9.9 修复的挂死）；`lib/qc.js:runQc` 与 `lib/qcVideo.js:runQcVideo` → `recordQc`。
- 曝光：`lib/jobList.js:summarizeJob` → `handling`（随 `GET /api/jobs` 带回）。客户端：`models.dart`（`JobHandling`/`HandlingReout`）+ `client/lib/handling_mapper.dart:handlingPhrase`（**唯一一份人话**：「质检判需修正（第 3 段正片）→ 已于 04:12 重出」/「→ 尚未重出」）+ `widgets/segments_view.dart`（段卡片旁如实显示一行 + 顶部「处理链 N 条」弹窗）。

### 20.5 验证（真跑）
- `node test/run_all.mjs` = **15/15 脚本通过 + 零残留自检 exit=0**（新增 `test/verify_v099.mjs`）。
- `flutter analyze` = `No issues found!`；`flutter test` = **133 全过**（新增 `client/test/handling_mapper_test.dart` 4 条）。
- 真实 ComfyUI 队列前后 **0/0**（全程 mock；**未提交任何 ComfyUI 任务**）。
- v0.9.9 断言（`test/verify_v099.mjs`，摘）：P0-1 script 单次请求**真带原文＋三张表＋起始时间**（贴 fact 片段）；P0-2 造"角色名不在原文/三张表"（沈清辞/林间空地）→ `grounding.ok=false`、判需修正或升级、日志 `script-grounding`；P0-3 段缺 scene → 硬判据命中、`hardIssues`＋日志 `segment-structure`；P0-4 roles/segment 装配**逐字不变**、script/style/dialogue 只读、提示词硬规则在位；Q1-4b qc:image **能就地改**（`image.prompt` 落回、status=fixed）、Q1-5a **改不动升级**、Q1-6a 转场缺图→escalated、Q1-7 有图一致→pass、Q1-4c **无 call_media**（不重出图）；Q2 有重出→「已重出＋时间」、无重出→「尚未重出」、`summarizeJob.handling` 曝光。
- **改动的旧断言（逐条理由，跟随本轮有意变更，非放松）**：
  1) `test/verify_refs_dialogue_tools.mjs` ③-1：`TOOL_CAPABLE_AGENTS` 由「只剩 enrich+qc:*（script/style/dialogue 无工具）」改为「读写＝enrich+qc:*（含新 qc:image/qc:transitions）；**只读**＝script/style/dialogue」——**本任务明确要求给 script 恢复只读工具**（同类给 style/dialogue）。
  2) 同文件 ③-6：由「script 请求 system **不含**工具协议」改为「带**只读**工具协议（不含 `write_file` 行）」；并新增 ③-6b 断言"只读 agent 调 `write_file` 被拒"（守住"不给写"）。
  3) `test/.data-baseline.json`：真实 `v2/data` 目录由旧基线 `["_assets","job-f95990"]` 刷成现状 `["_assets","job-50f94b"]`（旧任务名已变，非测试残留；`--update` 刷新）。
- **未做到 / 存疑（如实列）**：`qc:image`/`qc:transitions` 的**真机效果未验**——只跑了 mock（模型能力/画质判断依赖真实视觉模型，本机未跑真 LLM 出图链路）；转场质检对"时空一致"的判断是**内容判断**，mock 只复现了链路，真机上够不够用需真机跑一轮确认。`transitions` 子 agent **未给**只读工具（本任务只点名 script/style/dialogue），它现在靠程序附上的原文，缺材料时不能自己读——若真机发现它也编，按同一口径补 `READONLY_TOOL_AGENTS` 即可。处理链的"重出"只认 `call_media`（视频/图片），enrich/segment 的重跑不算重出。

## 21. v0.9.10：agent 名称一次收口（唯一一份表 + 会话文件名形态还原；用户 2026-10-06）

用户原话：「**好几个 agent 名称也没有汉化呢，你这是非要我一个个点吗？**」
→ 凡显示 agent 标识处一律走**唯一一份**名称表 `client/lib/names.dart:agentName()`；不再有第二份映射、不再露裸 id。

### 21.1 全量审计（改前 → 改后）
- **会话面板**（`widgets/sessions_panel.dart`）：agent 列表项与「谁发的」来源标签**早已走 `agentName()`**，但仍漏一种形态——服务端会话文件名把 id 里的 `:` 安全化成 `_`（`lib/paths.js:safeName`），`GET /api/jobs/<id>/sessions` 回的是 `qc_extract`/`sound_patch` 这种 id，`agentName('qc_extract')` 于是**原样返回裸 id**（真实任务 `job-50f94b/sessions/qc_extract.jsonl` 即此形态）。→ 修：`names.dart` **从同一张表派生**登记「`:`→`_`」形态（不另立第二份表）。改前显示 `qc_extract`，改后 `提取质检`。
- **`client/lib/qc_mapper.dart`**：自带第二份 QC 名称表 `_qcShortLabels`（`'qc:segment': '段质检'`，与 names.dart 的 `'段产物质检'` **两种译名**）。→ 删表，`renderQcConclusion` 改调 `agentName()`（同一界面统一为「段产物质检」）。
- **段视图「处理链」弹窗 / 段卡片**（`widgets/segments_view.dart`）：质检名已走 `agentName()`，但只有中文名、无对照 id；「待处置事项」弹窗**直接铺服务端 kind** `conductor-escalated`/`qc-escalation`（裸英文）。→ 处理链头改「中文名 · **淡色小字原始 id**」（如 `段产物质检 · qc:segment`）；kind 走 `names.dart:attentionKindLabel()`（`总控升级`/`质检升级`）。
- **运行日志 / 会话人话**（`log_mapper.dart` / `session_mapper.dart`）：「起「xxx」」、`read_session`、`call_agent` 完成、QC 结论等**全部**已经过 `_agent()`→`agentName()`，无裸 id（本轮回归断言钉住）。
- **其余**（任务列表 `job.id`、算力节点 roles `draft/final/image`、`来源：agent 生成`）**不是 agent 标识**，不动。

### 21.2 唯一口径（铁律：同一个东西一份实现）
- 名称表仍只有 `names.dart` 一处（`_agentNames`）；会话文件名形态由它**派生**。`agentName()` 认不出**原样返回**（不编中文）；新增 `agentLabel()`＝`中文名 · 原始 id`（供有空间处附注）与 `attentionKindLabel()`。
- `qc_mapper.dart` 只保留「字段→中文句子」，不再有任何 agent 名表。

### 21.3 防回归断言（"不用一个个点"的保障）
- 客户端 `client/test/agent_names_test.dart`（8 条）：① 服务端 18 个真实 id 全部 `agentName(id) != id`（贴 id→中文名对照）；② 会话文件名形态（`qc_extract` 等）同样汉化、认不出的仍原样；③ `qc_mapper.dart` 无 `'qc:xx':` 字面量表、无 `_qcShortLabels`、改调 `agentName`；`'段产物质检'` 字面量只出现在 `names.dart`；④ 运行日志行 / 会话列表项 / 来源标签 / 段卡片「处理链」弹窗**均不含裸 id**（widget 断言：`qc_extract`/`enrich`/`conductor`/`qc:video` 都不作为独立文案出现）。
- 服务端 `test/verify_v0910.mjs`（已入 `run_all.mjs` 默认清单）：从**服务端真实注册表**导出 id 集合（`tools.js:SUB_AGENTS`、`qc.js:QC_AGENTS`、`qcVideo.js:QC_VIDEO_ID`、`qcImage.js:QC_IMAGE_ID/QC_TRANSITIONS_ID`、`agentContext.js:CONDUCTOR_AGENT_ID` + `enrich/transitions/sound:patch/media`）→ 断言每个 id 在 `names.dart` 有键；断言 `names.dart` 有「`:→_`」派生；断言客户端除 `names.dart` 外无第二份 `'qc:xx'` 名称表、旧译名「段质检」已绝迹；断言显示层（log_mapper/sessions_panel/segments_view/session_mapper）都调 `agentName/agentLabel`。

### 21.4 验证（真跑）
- `flutter analyze` = `No issues found!`；`flutter test` = **141 全过**（新增 `client/test/agent_names_test.dart` 8 条）。
- `node test/run_all.mjs` = **16/16 脚本通过 + 零残留自检 exit=0**（新增 `test/verify_v0910.mjs`）。
- 真实 ComfyUI 节点（`http://127.0.0.1:8188/queue`）**前后 0/0**（`{"queue_running":[],"queue_pending":[]}`，全程只发 GET，**未提交任何 ComfyUI 任务**）。
- **改动的旧断言（逐条理由）**：`client/test/render_test.dart`「QC 人话映射只写一处」断言由 `段质检：自己修好了 1 处` 改为 `段产物质检：自己修好了 1 处`——本轮**有意统一译名**（`qc:segment` 以 `names.dart` 的「段产物质检」为准，删掉 `qc_mapper` 的「段质检」），非放松。
- 版本：**0.9.10**（`client/pubspec.yaml` 的 `version: 0.9.10+1` + `client/installer.iss` 的 `MyAppVersion`，由 `build-installer.ps1 -Version 0.9.10` 同步；`client/lib/update.dart` 兜底常量同步为 `0.9.10`）。
- **存疑 / 未做到（如实列）**：① 「中文名 + 淡色小字 id」只落在**有空间**处（段视图「处理链」弹窗）；会话列表项 / 来源标签因宽度小（168px / 窄 chip）按既定口径**只显中文名**（任务书允许），未附 id。② 运行日志/会话人话里内嵌的 agent 名是**字符串句子**，无法给 id 做"淡色小字"样式，故只中文名（原始 JSON 可展开对照）。③ 数据里若出现 names.dart 未登记的新 agent id，仍会**如实原样显示**（不编中文）——这是设计口径；补名只需在 `names.dart` 加一行。④ `verify_update.mjs` 在本轮**首次批量跑时偶发失败一次**，单独跑（17/17）与再次批量跑（16/16）均通过；本轮改动只涉及客户端 Dart 与一个只读校验脚本，与之无因果，判为偶发（如实记录）。

## 22. 技能「渐进式加载」：索引常驻 + `read_skill` 按需读（用户 2026-10-06）

用户原话（口径）：「**平时只给索引，需要时才读全文**，而不是把技能/规范全文常驻 system。」（＝ Claude Code 那种渐进式加载。）

**问题（改前）**：技能正文**全量拼进 system**——enrich 一处 = `enrich.txt` + 8 份静态技能正文 + 三份规范正文 + 工具协议 ≈ **46288 字 / 113905 字节**（实测，见 22.5）；`prompts/skills/index.md` 搬进来了却**没有任何工具能读它**（v2 没有 `read_skill`），索引形同虚设；按段条件技能只能靠程序硬拼（走 facts），内容判断与"该读哪份"混在一起。

### 22.1 四件事（同一个东西只留一份实现）

1. **索引变真索引**（`prompts/skills/index.md`，重写）：**一行一个技能** ＝ `文件名 | 一句话作用 | 什么时候该读它`。覆盖 `skills/` 下**全部** 14 份技能 **+ 三份规范**（`usage_instructions.txt`/`h3_shooting_rules.txt`/`director_skill.txt`），逐份读过正文再写（不按名字猜）。`read_skill` 只能读索引里这一份名册。
2. **`read_skill(name)` 只读工具**（**唯一入口**：`lib/agentTools.js:resolveSkillPath` + `readSkillTool`）：
   - 路径白名单＝`v2/prompts/skills/**` 与三份规范；越界 → **拒绝**并记 `read-denied` 日志（口径同 `write-denied`，`lib/agentTools.js` 内）。
   - 返回**与磁盘逐字节一致**的正文；读不到/名字不存在 → **如实报错并列出可用名字**（`availableSkillNames()`，不编、不兜底）。
3. **装配改成"索引常驻 + 按需读全文"**（**唯一入口**：`lib/skills.js:agentSkillNotes`）：
   - **system 只放两样**：①`skillIndexNotes()`＝索引正文；②`hardClauseNotes()`＝`HARD_CLAUSES`（少量铁律，见 22.2）。
   - **不再内联技能正文**：`lib/skills.js` 的 `ENRICH_STATIC_SKILLS` / `enrichStaticSkillNotes` / `enrichHardConstraintNotes` 已删；技能正文只在磁盘一份。
   - 按段条件技能：**程序只按 `mode` 点名**"这一段该读哪个"（`lib/skills.js:enrichModeSkillNotes`，进 enrich 本轮 facts）——例：`【本段模式＝武戏（打斗/动作链）：开始前请先 read_skill("08h-combat.md") 再动手写本段产物…】`；**内容的判断仍由 agent 做**（程序不判内容）。
4. **谁按需读**（**唯一判据**：`lib/subAgentTools.js:TOOL_CAPABLE_AGENTS` ∪ `READONLY_TOOL_AGENTS`）：enrich、qc:*、script/style/**sound**/dialogue（子 agent 工具循环）＋ conductor（总控工具循环，`lib/tools.js:executeCall` 分派）。**roles/scenes/props/segment/transitions 不开**（维持既有取舍，避免弱模型反复调工具）——它们没有 `read_skill` 入口，仍由程序把 `AGENT_SKILLS` 映射的技能正文**内联**进 system（它们是唯一还走内联的一类）。

### 22.2 常驻【硬条款】清单与理由（`lib/skills.js:HARD_CLAUSES`）

| 条款 | 为什么必须每次都在（不能靠读文件才生效） |
|---|---|
| 台词铁律（只来自原文、逐字保留，原文无对白不许编） | 改台词＝改剧情事实，**不可逆**；漏一次就毁了本段。 |
| 事实铁律（不加戏：不加原文没有的动作/道具/动机/事件；不让角色知道尚未获得的信息） | 用户点名过的老毛病（把"顺势勾下广告"升格为主动作）；漏一次即偏题。 |
| 外化铁律（不写裸情绪名词/内心活动，外化成可见信号） | 视频模型读不懂抽象情绪；漏一次画面就废。 |
| 字面化铁律（禁比喻/夸张/抽象形容词与"像/如同/仿佛"） | 扩散模型按**字面**生成（"黄瓜粗细"→画面真出现黄瓜）；漏一次产生实体污染。 |
| 引用与格式（图片只写 `<Picture N>`；不写设备参数，焦段只用毫米） | 格式硬要求，错则下游解析/出片失败。 |
| 机位与朝向**要点**（机位两式二选一；不写"人物看向镜头"；连续剧情不写原有人物位置） | 实测事故项。**只留要点**，细则（`h3_shooting_rules.txt`）按需读——因为 enrich.txt 正文本身已展开这三条，硬条款只做跨环节兜底。 |

> **边界**：除上表外，一切"具体手法"（怎么选景别、怎么拆镜、怎么接尾帧、场次预算、角色一致性做法…）都**不进** system，走按需读——读不对症也只是少一手，不构成硬伤。

### 22.3 装配变化（逐环节）

| 环节 | 改前 system | 改后 system |
|---|---|---|
| `enrich` | enrich.txt + 8 份技能正文 + 3 份规范正文 + 工具协议 | enrich.txt + **索引 + 硬条款** + 工具协议 |
| `qc:*`（extract/segment/video/image/transitions） | qc 提示词 + 技能正文 + 工具协议 | qc 提示词 + **索引 + 硬条款** + 工具协议 |
| `script` / `style` / `sound` / `dialogue` | 提示词 + 技能正文（sound/dialogue 无工具） | 提示词 + **索引 + 硬条款** + 只读工具协议（含 `read_skill`） |
| `conductor` | conductor.txt | conductor.txt + **索引 + 硬条款**（新增 `read_skill` 工具） |
| `roles`/`scenes`/`props`/`segment`/`transitions` | 提示词 + 技能正文 | **不变**（仍内联；无 `read_skill` 入口） |

### 22.4 按段条件技能：只按 `mode` 点名（不替 agent 判内容）

`lib/skills.js:MODE_SKILLS`＝`{武戏→08h-combat.md, 环境→08f-still-motion.md}`（闭集 `SEGMENT_MODES` 在 `lib/validate.js`）。`enrichModeSkillNotes(seg.mode)` 只输出一句**点名**（含 `read_skill("…")` 指令）；`文戏`/缺标 → 空串（不点名）。**"这一段到底缺不缺这一手、内容怎么判"仍由 enrich 自己决定。**

### 22.5 验证（真跑，贴实际输出）

- **索引一致性**：遍历 `prompts/skills/` → 每个技能文件在索引里**有且只有一行**；索引每行指向的文件**真实存在**；三份规范也各有且只有一行。全部 ✅（`test/verify_skills.mjs` ①）。
- **`read_skill`**：合法读取与磁盘**逐字节一致**（07-acting.md 14962 字节；08h-combat.md 9062 字节）；不存在 → 如实报错 + 列出 18 个可用名；越界（`../package.json`、`prompts/skills/../../package.json`）→ `denied:true` + `read-denied` 日志；**无入口的 agent（segment）调它 → 被拒**（`subAgentToolRunner` 兜底）。全部 ✅（③）。
- **装配瘦身（同一套 mock/夹具，改造前后对比）**：enrich system **46288 字 / 113905 字节 → 12180 字 / 27864 字节**（字符降 73.7%，字节降 75.5%）；断言 system **不含**技能正文特征句（`相邻两个节点不得同类型`＝08h、`附：动作与原文事实（v2）`＝07）。全部 ✅（②b/④b）。
- **条件技能**：武戏段点名 `read_skill("08h-combat.md")`、环境段点名 `read_skill("08f-still-motion.md")`、文戏段两者都不点名。全部 ✅（②d）。
- **端到端 mock（真实原文段）**：enrich **自己调了 `read_skill`**（assistant 里可见 + 工具结果与磁盘逐字节一致）→ 产出 `segments/1/prompt.h3.txt`（六段）。✅（④）。
- `node test/run_all.mjs` = **16/16 脚本通过 + 零残留自检 exit=0**；`flutter analyze` = `No issues found!`；`flutter test` = **141 全过**；真实 ComfyUI（`http://127.0.0.1:8188/queue`）前后 **0/0**（全程 mock/只读，**未提交任何任务**）。

- **改动的旧断言（逐条理由；锁旧的非渐进行为 → 改成锁新意图，非放松）**：
  1) `test/verify_skills.mjs` ②（整段重写）：旧断言"各环节 **system 含 `【技能：skills/xxx】` 正文块**"锁的是**旧的静态内联**；改为"开工具的环节 system 含**索引+硬条款、不含技能正文**；不开工具的环节仍内联"。
  2) 同文件条件技能断言：`【技能：skills/08h-combat.md】`（内联块）→ `read_skill("08h-combat.md")`（点名）。
  3) `test/verify_v097.mjs` A4/B1/B2/B3：`system.includes("【技能：skills/")` / `ENRICH_STATIC_SKILLS` / `system.includes("附：动作与原文事实（v2）")` 全部锁旧内联 → 改为"索引常驻 + read_skill 可逐字节读到"（v0.9.7 的三条通用原则**仍在 07 文件里**，只是不再进 system）。
  4) `test/verify_v09.mjs` 任务3：script/style/sound/dialogue 的 `system.includes("【技能：skills/")` → `技能索引`；"三份死件 `【硬约束：xxx】` 进 system" → "索引一行 + 按需 `read_skill` 可读"。
  5) `test/verify_refs_dialogue_tools.mjs` ③-1：只读集合由 `{script,style,dialogue}` 改为 `{script,style,sound,dialogue}`（**本任务明确要求把 `read_skill` 给 sound**，非放松；③-6 仍守住"只读不含 write_file"）。
- **未提版本/不打包（如实说明）**：本轮**只改服务端**（`lib/*`、`prompts/*`、`test/*`），**客户端零改动** → **不 bump 版本、不重新打包**（保持 0.9.10；`client/` 未动）。
- **存疑 / 未做到（如实列）**：① **弱模型拿到索引后会不会忘了读技能**——这是渐进式加载的固有风险（多一步工具调用）。缓解：①硬条款兜底了"最不可逆"的几条；②索引里写死了"什么时候该读它"，且**武戏/环境段由程序在当轮事实里点名并强制"先读再动手"**（不靠模型自觉）；③`read_skill` 只读、白名单窄、失败会如实报（模型读不到会看到明确错误，不会以为读到了）。**但"文戏/常规段该读哪份"仍靠模型自觉**——本机未跑真实 LLM 端到端，无法验证真模型一定会读（`verify_skills.mjs` 的端到端是 mock 模型"调用了 read_skill"的链路证据，不是真实模型行为证据）。② 技能正文不进 system 后，**若某环节既不读技能、其提示词又没写该规则**，该规则就等于失效——本轮已把 enrich 的关键口径留在 `enrich.txt`/硬条款，但 `qc:*`、`script/style/dialogue` 的细则完全依赖按需读（它们此前的内联技能已移除）。③ 三份规范（尤其 `usage_instructions.txt` 22KB）改为按需读后，**若模型不读**，六段格式/参考标签等细则就只剩 `enrich.txt` 里的那份概述——需要真机跑一轮确认产出质量不退化。

## 23. v0.9.11：任务集（可复用的「原文＋图」）＋ 一键复跑（用户 2026-10-06）

> 用户原话：「测试的任务啊，有没有**任务合集**之类的，每次都要**粘贴一遍原文、选图**，测试起来很麻烦，**增加个任务集**呗。」

**问题（改前）**：反复测同一段原文＋同一套图，每次新建任务都要**重贴原文、重选图**；已跑过的任务也没有「用同一套再跑一次」的入口。

### 23.1 任务集＝独立于任务、与资产集同级（唯一一份实现 `lib/presets.js`）

```
v2/data/_presets/<presetId>/  任务集（独立于任务、**与资产集 v2/data/_assets/ 同级**）
  meta.json   id / name / storyStartTime / assetIds[] / notes / createdAt / updatedAt / lastUsedAt / useCount
  story.txt   原文（**与任务目录同口径**；meta.json 不内嵌大文本）
```

- **id 风格**与 `job-`/`asset-` 一致：`preset-<hex>`；**非此形态一律 400**（`isValidPresetId`，防路径穿越）。
- **引用不拷贝**：任务集只记 `assetIds`；新建任务时才由既有 `assets.js:attachLibraryAssetsToJob` 把图**复制**进该任务 `uploads/`（**不新写一份装配**）。
- **素材被删**：id 仍留着，读取时经既有 `assets.js:resolveAssetRefs` 如实给 `exists:false`（列表给 `missingAssetCount`/`thumbAssetId`）——**不静默忽略、不假装还在**。
- 删除任务集＝**直接删、不归档、不可恢复**（与任务/素材口径一致）。
- `lib/jobList.js` 与 `assets.js:scanUsedBy` 均跳过 `_presets`（它不是任务）。

| 方法/路由（`lib/presetsHttp.js`） | 作用 |
|---|---|
| `GET /api/presets` | 列表：id/name/字数/图数/时间/使用次数/缩略图素材/已删素材数；**默认按 lastUsedAt 倒序** |
| `POST /api/presets` | 创建 `{name, story, assetIds?, storyStartTime?, notes?}`（**原文必填、名字必填**，否则 400；**重名允许但返回 duplicateName 如实提示**） |
| `GET /api/presets/<id>` | 详情：**原文全文** + 素材明细（素材名/类型/是否存在）；不存在 404、id 非法 400 |
| `PATCH /api/presets/<id>` | **部分更新**：改名/改原文/改图/改起始时间/改备注（空对象 400；空 name/story 400） |
| `DELETE /api/presets/<id>` | 删除（**直接删除、不可恢复**） |

使用次数：`POST /api/jobs` 带可选 `presetId` → `presets.js:markPresetUsed` 记 `useCount+1 / lastUsedAt=now`（不影响建任务本身；id 不存在如实说明）。

### 23.2 一键复跑（唯一一份实现 `lib/job.js:rerunJob` ＋ `POST /api/jobs/<id>/rerun`）

- 用该任务的 **原文（story.txt）＋ 任务级起始时间 ＋ uploads/ 里的用户上传图** 新建一个任务并开始。
- **不复制旧任务的任何产物**：`segments/`（prompt/成片）、`images/`、`sessions/` 等一概不带；只带 `uploads/`（含 `_library-refs.json`，改 jobId）。
- **任务名口径（先查清再定）**：v2 任务**没有持久化的任务名字段**——新建时的 `name` 只记进 `log.ndjson` 的 `job:start` 事件（任务列表/详情按 `jobId` 展示）。故复跑的 `name` 沿用现有「备注」字段，取值＝`<源 jobId> · 复跑`（不凭空造新概念）。
- 客户端入口：**任务列表**与**任务详情**各一个「用同一套再跑一次」——**同一个实现**（`widgets/job_actions.dart:rerunJobFlow`，由 `main.dart:_rerunJob` 统一调，跑完刷新并选中新任务）。

### 23.3 客户端

- 顶栏新增「**任务集**」入口（与「资产集」并列）→ `widgets/presets_view.dart:PresetLibraryDialog`：列表（缩略图/名字/字数/图数/最近使用/使用次数/已删素材数）＋ **改名 / 编辑原文 / 改图 / 删除（二次确认「直接删除、不可恢复」）** ＋ **「用这个任务集新建任务」**（关掉本窗、打开新建任务并预填）。
- 「新建任务」对话框顶部加 **`PresetBar`**：选任务集 → **自动填入原文、起始时间、并把资产集里那些图勾上**；**列表里已被删除的素材如实标「素材已删除」且不勾选**；「保存为任务集」（要求填名字；重名如实提示）／「更新该任务集为当前内容」（**二次确认「将覆盖原任务集，不可恢复」**）；任务集为空时如实空态。
- 「从资产集选图」抽成 **唯一一份** `widgets/library_picker.dart:LibraryPickerDialog`（新建任务与任务集「改图」共用）；任务集素材引用→`LibraryAsset` 的映射唯一一份（`models.dart:LibraryAsset.fromPresetRef`）。

### 23.4 验证（真跑，贴实际输出）

- **`node test/verify_v0911.mjs`：30/30 通过**（临时数据目录；总控只打**本地 mock LLM**，**零提交 ComfyUI**）。要点：①接口全套 + 非法入参 400 / 不存在 404 / id 非法 400；②`_presets/<id>/` 只有 `meta.json`+`story.txt`、`meta.json` 只含 `assetIds`、`_assets/` 前后**条目与每文件哈希一致**；③被删素材 `exists:false`（缺失数如实）；④复跑新任务 `story.txt`/起始时间/uploads **与源逐字节一致**、**无 `segments/`、`images/`**；⑤删任务集后素材库哈希与任务 id 列表**前后一致**；⑧ComfyUI 队列 **0/0**、mock LLM 命中 1 次。
- `node test/run_all.mjs` = **17/17 脚本通过 + 零残留自检 exit=0**；`flutter analyze` = `No issues found!`；`flutter test` = **144 全过**（含新增 `test/v0911_test.dart` 3 条：空态 / 一键填表真填入＋已删素材如实标注 / 复跑接口真打 `POST /api/jobs/<id>/rerun`）。
- 版本 **0.9.11**，打包 `v2\client\build-installer.ps1 -Version 0.9.11` → `installer_output\H3剧情工作台_v2_Setup_0.9.11.exe`（24.09 MB）；重启 v2 服务端（8790）后 `GET /api/presets` 返回 `count:0`（真实数据目录无 `_presets`，零残留）。

### 23.5 为通过而改的旧断言

- 无（本轮**未改动任何既有断言**；新增 `test/v0911_test.dart` 与 `test/verify_v0911.mjs` 均为新增）。

### 23.6 未做到 / 存疑（如实列）

- **任务集名只记 id 引用**：素材被删后任务集详情里的名字会变空（界面标「素材已删除」），不会回填历史名字（**引用不拷贝**的必然结果）。
- **一键填表/复跑的 UI 真机手感**（下拉展开、按钮位置、二次确认文案长度）**只能由用户在自己机器上确认**——自动化只断言了"值真被填入/接口真被调用"。
- **复跑不带旧产物**是明确口径（用户要的是"反复测同一段原文"）；**若用户想"接着上次进度"应走「继续任务」（resume），不是复跑**。
- 复跑的任务名＝`<源 jobId> · 复跑`（**v2 没有持久化任务名字段**；见 23.2），若用户希望能自定义任务名，需要**先新增任务名字段**（本轮按"不凭空造新概念"未加）。

## 24. 「生图内容必须锚定世界/时代/风格」通用化（用户 2026-10-06；**未改客户端，故不提版本、不打包**）

> 用户原话：「现在是这个图像生成的问题，尤其是个别物体的问题，就比如那个**垃圾桶，为什么是中式的垃圾桶呢，而且是未来呀，一点也不赛博朋克呀**，至少应该是那个铁的大垃圾箱吧。」
> 追问（**决定修法**）：「**不要给我特质化，你是要模型可以理解的通用化，能符合时代背景以及整体风格的。**」

**根因（真实任务 job-9d0324 复核）**：`props.json` 里「蓝色垃圾桶」的 `image.prompt` 完全**没引用世界设定/时代/风格**，只写"蓝色塑料垃圾桶…磨损、雨水痕迹…潮湿、破旧"——**没有材质依据、没有工艺代际**；而同任务的 `style.json`（genre=赛博朋克 / eraTexture=近未来底层工业老旧… / materials=湿沥青、锈蚀铁皮雨棚、廉价塑料贴膜…）写得很足。即：**道具/场景/角色的生图提示词缺一条"锚定世界与风格"的通用要求**，模型只能按现代日常常识补形制。**修法是通用口径，不是给"垃圾桶"加特例。**

### 24.1 通用要求（写进提示词，措辞与具体物品无关；`prompts/agents/`）

- `props.content.txt`：新增「每条的外观描述与 image.prompt 必须锚定『世界设定＋时代技术层级＋全片风格』」硬要求——① 先取锚（有 `style.json` 则逐项对齐 genre/eraTexture/materials/palette/characterStyling；没有则**从原文自证**世界与时代，线索如义体/回收件/锈蚀/旧屏/棚户）；② 必须写清**三类可执行信息**：材质 / 形制·工艺代际（量产民用件 / 工业级 / 自制改装 / 二手回收件…）/ 使用痕迹（锈蚀、油污、磨损、修补、编号被磨…）；③ **禁止只写"蓝色/破旧"这类不含时代信息的形容词**；④ **禁止默认"现代日常常识形制"**（口径＝与该世界时代与技术层级一致）；⑤ 对 `kind=worn`（穿戴部件）同样适用。
- `scenes.content.txt`：同一要求落到 `lighting/palette/materials/visualAnchor` 与 `image.prompt`（场景底图也要三类信息 + 遵守 negativeStyle）。
- `roles.content.txt`：同一要求落到 `wardrobe` 与角色图 `image.prompt`（面料/材质、工艺代际与款式来源、使用痕迹；与 `characterStyling` 一致；**不新增原文没有的衣物**）。
- `transitions.txt`：转场底图 `imagePrompt` 同一口径（与场景表空间/材质/视觉锚点一致）。
- 技能 `skills/12-art-design.md` 增「七、世界锚定」通用判据（对**任意**物件/场景/服装/装备/转场图生效，不针对某一类东西）。
- **全局：不含任何具体物件清单，也不含"某类东西必须是某材质"的特例**（这是铁律；见 24.4 ② 断言的"通用性"检查）。

### 24.2 顺序保障 + 缺失如实（一处实现 `lib/pipelineFacts.js:styleFact`）

- **默认顺序写进总控**（`prompts/conductor.txt`）：`剧本化(script) + 视觉圣经(style) → 提取(roles/scenes/props) → …`；`roles/scenes/props` **必须在 `style` 产出之后再发**（它们的事实要带 `style.json`）；`style` 不依赖三张表（地点清单为空时按原文给最重要的地点），故**不必等提取**。
- **style 缺失时不许静默没有锚**：`styleFact` 由「缺＝返回空串」改为**如实返回事实文本**——「【全片风格圣经 style.json】**尚未产出**…现在**没有可引用的风格锚点**，你必须**从原文自证**…不得套用现代日常常识形制」。这一改**只有这一处**，props/scenes/roles 装配、enrich、qc:* 全部经它拿到同一口径（存在时口径也在此加写"逐项对齐 genre/eraTexture/materials…"）。

### 24.3 质检兜底（改现有 `prompts/qc/image.txt`，不新增环节）

- 增第 3 条**通用**判据：把已产出图与该条目锚点/`image.prompt`、**用户原文**、**已产出的 `style.json`** 一起看；画面**时代感/材质/工艺代际整体不属于该世界**（与时代技术层级明显对不上、或与风格圣经相悖）→ 判**需修正**（改 `image.prompt` 使其锚定世界）；**只需改 prompt 就能修 → `fixes`；整张图必须重出才能修 → `escalations` 且结论里写明「需重抽」**。没有 `style.json` 时以原文自证的世界为准（缺依据如实说缺）。
- 判据**只用通用口径**：**不许罗列具体物件、不许立"某类东西必须是某种材质"的特例**；对**任一**物件/场景/服装/转场图都能同样适用。**边界不变**：qc:image 仍**不重出图**（重出由总控决定）。

### 24.4 验证（真跑、mock、零提交；`node test/verify_style_anchor.mjs`）

用**真实任务 job-9d0324 的真实道具条目「蓝色垃圾桶」**当输入：
1. **端到端 mock**：断言 props 请求的 system 真带上 `props.content.txt` 的锚定硬要求、facts 真带上 `style.json`（含 `赛博朋克`/`eraTexture`/`近未来底层工业老旧`）；mock 产出的 `image.prompt` **含材质/形制工艺代际/使用痕迹三类信息**，且与 style 的 genre/eraTexture/materials **有交集（时代锚命中 9 个：近未来/未来/工业/老旧/回收/金属/铁皮/锈/棚改）**。**前后对照**：真实旧 prompt＝材质✓、形制代际✗、痕迹✓、时代锚∅ ⇒ 未锚定；遵守硬要求后 ⇒ 已锚定。
2. **反例**：把旧「蓝色塑料垃圾桶…破旧」这类 prompt 喂给 `qc:image` → 判 `escalated`（结论中文：「这张图与全片世界/时代不符，**需重抽**」），结论**不含任何具体物件措辞**；并断言 `qc/image.txt` 判据是**通用**的（不含具体物件词、无"某类东西必须是某材质"特例）。
3. **无 style 场景**：装配**如实**写「尚未产出 / 没有可引用的风格锚点 / 从原文自证」（有 style / 无 style 两态都可见），**不是静默缺席**。
4. **顺序断言**：贴 `conductor.txt` 里「默认顺序：先起 `style`」「视觉圣经(style) → 提取(roles/scenes/props)」原文。
5. **零提交**：4 个夹具任务 `call_media` 事件合计＝0（脚本从不 import comfy，只打本地 mock LLM）；`node test/run_all.mjs` 全过 + 零残留；`flutter analyze`/`flutter test` 见下。

### 24.5 为通过而改的旧断言（逐条理由）

- `test/verify_v099.mjs` 的 **P0-4a**：原断言 roles 装配逐字＝`[起始时间, 原文, 用户参考图清单]`。**理由**：本轮把「style 缺失＝如实告知」变成事实注入（24.2 的要求），那个夹具任务**没有 style.json**，故装配里必然多一条「全片风格圣经…尚未产出」事实。断言改为期望 `[起始时间, 原文, await styleFact(jD), 用户参考图清单]`，并**加** P0-4a2 断言该事实是「尚未产出 + 从原文自证」（不是静默缺席）。**这不是放宽断言，是把新口径也纳入逐字比对。**

### 24.6 未做到 / 存疑（如实列）

- **mock 不能证明真实模型会遵守**：④-1/①-4/①-5 断言的是"**锚定硬要求确实进了请求 + 风格圣经确实进了事实**"，以及"一个**遵守了**该要求的产出能过结构化判据"。真实模型是否 100% 照做，**只能由真机跑一次真实出图确认**（本环境按铁律不向用户推理端发请求、不提交 ComfyUI）。
- **"三类信息齐全"在测试里是结构化判据**（材质词 / 工艺代际词 / 痕迹词 + 时代锚词表），不是语义审查；它用来把"旧 prompt / 锚定后 prompt"分开，**不等于**保证画面一定对。真正的语义判断在 `qc:image`（模型侧）。
- **`roles/scenes/props` 与 `style` 的依赖是"提示词层 + 事实注入层"的约束，不是代码硬拦**：若总控仍把它们与 style 挤在同一轮，程序不会报错（本轮按"程序只做结构、内容判断归 agent"的既有边界未加硬拦）。
- `style` 产出时**三张表尚未产出**（按新顺序），故 `style` 的 `locationMoods` 依赖"地点清单为空则按原文给最重要地点"这条既有规则——地点清单与 style 的**全覆盖**仍由后续 qc/总控把关（本轮未改）。

## 25. 两次「任务停摆」的根因：工具结果撑爆总控 + enrich 非法 tool_calls 被当最终结果（用户 2026-10-07）

### 25.1 job-182312：`read_session` 整块回灌把总控**输入**撑爆
- **实测**：总控本轮输入 162,118 字符 > 上限 131,072，其中**单条事实 143,731 字符**——来自 `read_session(enrich)`。
- **改动点（两处，都在结构层）**：
  - `lib/agentTools.js:readSessionTool` 新增 `tail`（**默认 20**，与 `read_log` 同口径）：只回最近若干条，并如实写 note「只返回最近 N 条（共 M 条）。要看更早的用 tail 调大，或 read_file 读会话文件」。
  - `lib/conductor.js` 新增 `TOOL_RESULT_INLINE_CAP = 20000`：回灌给总控的工具结果**先压缩、超限才舍弃**，且**如实标注**（不静默截断）。
- **口径**：超上下文不是"模型上下文不够"，是**程序把 14 万字符当一条事实塞进去**——限制点在"回灌的工具结果"，不是"模型的窗口"（用户明确："实际上应该是限制的是返回的工具大小"）。

### 25.2 job-c20777：enrich 反复不产出（非法 tool_calls 信封被当成最终结果）
- **实测**：enrich 输出 `{"tool_calls":[{"tool":"list_state":{}}]}`——**非法 JSON**（把"无参数"并进了工具名）。旧代码 `catch { /* 当作最终结果 */ }` → 上层判"没有产出 H3 六段正文" → 总控反复重发 / 查会话 → 撑爆上下文 → 停。
- **改动点**：
  - `lib/agentSession.js` 新增 `looksLikeToolCallEnvelope`：信封解析失败时**不当最终结果**，当场纠正并重来一轮，**到上限才如实停**。
  - `lib/subAgentTools.js` 的工具协议**写死**：无参数也必须写 `"args":{}`，并点名 `{"tool":"list_state":{}}` 是**非法**（程序会判「不是可用的工具调用」让你重来一轮）。

### 25.3 算力节点开关「运行中生效」
- **现象（用户报障）**：任务运行中把某节点开关关掉，程序**仍然调用了已关闭的节点**。
- **根因**：`saveSettings` 把进程缓存换成**新对象**，而跑着的任务攥着**启动那一刻的 settings 快照** → 永远看不到开关变化。
- **修（`lib/nodes.js:overlayLiveEnabled`）**：节点清单一律**热读磁盘当前设置**，但**只按 id 覆盖 `enabled`**（不整份替换 —— 整份替换会把离线验证用的 mock 节点踢掉，`verify_v081_timeouts` 当场挂死）。其余设置（模型/分辨率/时长）仍按任务快照走，避免中途改动扰动正在跑的任务。

### 25.4 验证（真跑）
- `node test/verify_v081_timeouts.mjs`：全部断言通过（含"失败事件带 generationMs 且不含 externalFailure"）。
- `node test/verify_node_switch_live.mjs`：⑥ 组断言 —— 旧快照下也能看到"甲机已停用"、选节点不选已停用的那台、两台都停用如实报错不瞎切。

## 26. 处理链「总控裁决」落盘 + 时间戳混格式 + 面部/显著特征判据（用户 2026-10-07）

### 26.1 现象与第一次修（裁决只活在 `say` 里）
- 用户两次报障（配图）：处理链里显示 ⚠️「尚未重出」，**分不清总控是"已经裁决接受了"还是"根本没人管"**。
- **改动点**：新增 `record_decision` 工具（`lib/tools.js` → `lib/handlingChain.js:decideById`）＝**唯一落盘通道**；总控每轮拿一条【待裁决】事实（`pendingVerdictFactText`，带 id，形如 `qc-3｜第 1 段正片｜qc:video 判需修正（时间）｜升级指向｜摘要`）；客户端 `HandlingDecision` 显示「总控已裁决：接受，不重出（依据）」。
- **硬要求**（写进 `prompts/conductor.txt`）：**只在 `say` 里写裁决不算数**——不调它就永远挂在"待裁决"里。

### 26.2 真凶：时间戳混格式，字符串比大小
- 第一次修**机制确实生效**了（`handling.json` 落了 8 条 decision），但处理链仍显示"尚未重出"：判定"裁决在质检之后吗"用的是**字符串比大小**，而老记录是 `Z`（UTC）、新记录是 `+08:00`（北京）→ `08:50Z`（＝16:50 北京）被判成早于 `13:11+08:00` → 挂不上。
- **修**：`isAfter()` 按**解析后的时刻**比先后；写入口径统一 `nowIso()`。
- **同时**：`target` 里带上 `tier`（草稿档/正片档分开），避免"草稿档升级"被"正片档重出"当成已满足。

### 26.3 面部/显著特征不得被"模型能力限制"豁免（判据 6.6）
- 用户定稿原话：「**人物面部细节那个飘逸，尤其是面具这个面部不对是不能接受的；腿的颜色不一致之类的还能接受**」。
- **改动点**：`prompts/qc/video.txt` 新增 **6.6**（**优先级高于 6.5**）——面具/义眼/面部义体/疤痕/发型发色与角色参考图不一致 → **一律 ok=false**；判据边界：面部清晰可见才判，背影/侧影/糊掉 → `confident=false` 交复核；**仍可豁免**：腿/衣物的颜色色偏、材质措辞差异。`prompts/conductor.txt` 同步禁止拿"模型细节还原限制"当万能理由接受。

### 26.4 验证
- `node test/verify_v099.mjs`：全过（Q2-5~Q2-9 覆盖 tier 分开、裁决落盘、混格式时间戳）。
- `verify_v0911.mjs` 30/30、`verify_v071_assets.mjs` 14/14。

## 27. 参考音频（人声固定）全链路：任务集入口 + 最多 3 条 + **必须用 `<Audio N>` 绑定**（v0.9.15 ~ v0.9.17）

### 27.1 入口＝任务集（不是任务级设置）
- 用户两次定稿：①「音频参考**没有给入口**」；②「你这个应该和任务集放在一起，**资产集里面也应该放个音频的参考集**」。
- **资产集新增 `kind="audio"`**（`lib/assets.js` 的 `AUDIO_EXT`：wav/mp3/flac/m4a/aac/ogg/opus；**无宽高**；非图非音一律如实跳过）；客户端资产集加「音频」类型（上传/筛选/条目/试听 `widgets/audio_preview.dart`/编辑），「选图」弹窗**排除音频**。
- **任务集新增 `audioAssetIds`**（`lib/presets.js`；**最多 3 条**，保序去重；被删的如实标 `missingAudioAssetCount`）；新建任务对话框在**任务集栏正下方**加「音频参考」行（多选、带序号＝挂载顺序、可逐条删/清空）；任务集卡片可「改音频参考」。
- 新建任务：逐条 `copyAssetIntoJobUploads`（**不写** `_library-refs.json`——音频不是"参考图"，混进去会被 `userRefFacts` 报成假缺失）→ 写 `jobSettings.audioRefs`；复跑照带（副本真落盘才带）。

### 27.2 出片：按**实际条数**动态建 LoadAudio
- **上限 3 的来源**：算力节点 `/object_info/MiniMaxH3ReferenceToVideo` 的 `ref_audios` 是 autogrow（`prefix=ref_audio_`、`min 0`、**`max 3`**）——用户指出：「这个参考音频怎么只能挂一个？这个工作流支持3个啊」。
- **`lib/videoWorkflow.js`**：不再只认模板里那一个占位 `LoadAudio(18)`——**按实际条数**动态建 `LoadAudio(9100+i)`（与参考图 `9000+i` 对称），接到 `ref_audios.ref_audio_0/1/2`；先摘掉模板自带的占位线，**不残留、不重复**；不给＝一条都不挂。
- `lib/media.js`：逐条上传（文件名带上**素材名**便于排查）、逐条挂；**任何一条文件找不到就如实失败**（不静默少挂）。

### 27.3 根因（用户 2026-10-07 报障）：**挂上了 ≠ 绑上了**
- 现象：「观澜的没有加载到观澜的音频上」——音色串了。
- **根因链（四处，缺一即串）**：①出片只按**数组顺序**挂 → 顺序只是"第几条"，不是"谁"；②上传时**文件名被改成** `v2audio_<job>_1.mp3`，角色名丢了；③**写 `prompt.h3.txt` 的 enrich 完全不知道有参考音频这回事**（`SUBAGENT_MATERIALS` 里没有 audio 单元、`enrich.js` 里没有一处 audio）；④`lib/jobSettings.js` 给总控的事实里竟写着「…**你不用在提示词里写音频参数**」——而 H3 官方规则明明有 `<Audio N>`（`prompts/usage_instructions.txt`：可定义 `<Subject N>`/`<Video N>`/**`<Audio N>`** 表示可复用的音频参考），**全项目没有一处用过它**。
- **修（四处）**：①事实文本改成逐条标出「第 N 条＝`<Audio N>`（文件名）」+ 明确要求 enrich 绑定、总控核对；②新增 `audioRefsBindingFactText` 并接进 **enrich**（它才知道该绑）与 **qc:segment**（它能核绑没绑）；③`prompts/agents/enrich.txt` 加硬规则：要固定谁的音色就用 `<Audio N>` 绑，**只写"声线：低沉沙哑"不算绑上**，`voiceOnly` 角色同样要绑，判断不了就如实写 notes 不许硬绑；④`prompts/qc/segment.txt` 加**结构判据 16**：有参考音频却一个 `<Audio N>` 都没绑 → **判需修正**（能就地补就补）。
- **边界（不变）**：程序**只搬事实**（第 N 条＝哪份文件）；**哪条对应哪个角色一律由 agent 判断**（不做名字匹配、不替 agent 配对——与 `userRefFacts.js` 的铁律一致）。程序另加结构护栏：最多 3 条、只收裸文件名（拒路径穿越）。

### 27.4 验证与存疑
- `node test/verify_audio_ref.mjs` → **35 条全过**（①任务设置 8 ②出片接线 6 ③事实文本/绑定要求 6 ④复跑照带 2 ⑤资产集↔任务集↔新建 8 ⑥接线与提示词硬规则 5）。已加入 `test/run_all.mjs` 默认清单。
- **未做到 / 存疑（如实列）**：`第 N 条＝<Audio N>` 这个编号是**按 H3 官方规则推的 1 起对应**，本轮**未真机验证**其与 `ref_audio_{N-1}` 的实际对应关系；若实测发现对不上，只改事实文案即可（不动结构）。观澜这类 **`voiceOnly` 角色"还有动作"** 属另一条链（角色表 `voiceOnly=true` / `sound` 别名归位 / `dialogue` 的 `mode=off` / enrich 画外音三行格式），**本轮未改**，等实测数据再定判据（设计上是齐的，见 §0.1 与 `prompts/agents/roles.content.txt`、`sound.txt`、`dialogue.txt`、`enrich.txt`、`usage_instructions.txt`）。

## 28. 程序必须认得**自己写的产物**：段参考图清单要认 `type:"file"` 直接引用（用户 2026-10-07）

### 28.1 现象与根因
- 用户报障：「第一段**应该是写的有起始帧**，但是**实际上并没有生成**，这应该是个 bug 吧」。
- **实测（job-0e26c2）**：开场锚 `segments/1/frame.png` **真的出了**（3,669,712 字节、ffprobe 出 1920×1024、20:37:42 落盘），`refs.json` 里也引用了它，出片时也**按这条路径当参考图注入**（`media.js` 对 `type:"file"` 直接注入）。
- **根因**：`lib/state.js:segmentStatus` 组装「本段参考图清单」时**只走三张表**（`TABLES[ref.type]` → 取 `entry.image.file`）。开场锚那条是 `{type:"file", file:"segments/1/frame.png"}`——`type:"file"` **没有对应表** → `file` 永远空、`ready` 永远 false。连锁：界面显示「初始帧没出图」；`refsReady` 永远 false → 段状态卡在「已细化·待出图」（jobList 的 stage 停在 `refined`）；**总控用 `segment_status` 读到的也是 false，可能误判"参考图还没就绪"而重复派图**。

### 28.2 修法与作用域
- **修**：没有表、但 ref 自带 `file` 的，就**按 refs.json 里如实写的路径**确认文件在不在（表里的条目照旧走表）。
- **作用域＝全部段落**（代码在 `for (const seg of list)` 逐段循环里，无"只对第一段"的分支）；现场复核：**段1 与段2 都变成** `refsReady=true`、`stage=images`，清单里「初始帧 → `segments/<n>/frame.png`，ready=true」。

### 28.3 验证与遗留
- 新增 `node test/verify_segment_ref_image.mjs`（9 条全过）：直路径条目 `file` 就是那条路径且 `ready` 如实、表里条目不退化、三条就绪时 `refsReady=true`／step 含「参考图就绪」／stage=images、文件不在盘上时如实标未就绪、没有直路径引用时不凭空多条。已加入 `run_all` 默认清单。
- **遗留（待用户实测后再定，本轮不改代码）**：**"换场"发生在段内还是段边界**——`segment.txt` 明写「一段里可以经过好几个地点，`scene` 只写**起幅地点**」，所以段内**会**换场；而 `sameScene`（`transitions.js` 按相邻段 `scene` 比对）**只看段边界起幅地点，看不出段内换场**。因此"换场时尾帧 / 潜空间接续链（970）带不带"目前仍**无条件带**，缺可靠判据。另：「换场后的合成图」程序里已有对应物（段边界 → 开场锚 `frame`；段内多镜头/段内换场 → 分镜图 `storyboard`，一张 N 格），与**转场图**（两场之间的**过渡过程**画面）职责不同、**不重合**。

## 29. 双机并行：**同轮占位**（同一轮并发的调用不再都抢同一台）（用户 2026-10-07）

### 29.1 现象（实测 job-0e26c2，就是根因的现场证据）
- `20:41:54.665` 选点 `tier=draft role=draft → 备用`；`20:41:54.666`（**同一毫秒段**）选点 `segments/2/frame.png role=image → 备用`——**两个调用都选中了同一台「备用」**（另一台 `100.114.128.1` 全程空闲）。
- 后果：段2 的开场锚**排到了 7 分钟的草稿档后面**（20:48:25 草稿完 → 20:50:52 锚图才完）——正是用户说的「另外一个可以去抽后面的图啊」。

### 29.2 根因与修法
- **根因**：每个 `call_media` **各自**探活选点（`media.js:pickNode` → `listComputeNodes({probe:true})` → `selectNode`），**没有跨调用的占位**；同一轮并发时各自探活、都看到"某台空闲" → 都选它 → 再在 `runExclusive` 里自己排自己（`LANES` 是**按 baseUrl 分道**的，两台才是真并行）。
- **修（最小改动，三处）**：
  - `lib/comfy.js` 新增 `reserveNode(baseUrl)` / `reservedCount(baseUrl)`（**进程内**计数，不落盘）。
  - `lib/nodes.js`：选点的 `queueOf` 加上在途占位数；`idle` 判据改为"节点实测空闲 **且** 本进程没有已派给它的在途调用"；日志文案如实标「在途 N」（都忙时也标）。
  - `lib/media.js`：出图/编辑图/出片**三处**，选完点立刻占位、`finally` 释放（放在 `try` 之前、`mkdir` 之后，避免泄漏）。

### 29.3 验证
- `node test/verify_node_switch_live.mjs` 新增 ⑥-1~⑥-5 全过：两台都空闲 → 选列表第一台；甲机被占位 → 第二个调用**改选乙机**（note：「同组其它节点忙（甲机 队列0+在途1）」）；两台都被占 → 如实标「排队中／在途」；释放后回到甲机；计数归零不残留。
- 回归：`verify_v081_timeouts` / `verify_t5_t6` / `verify_audio_ref` / `verify_v099` 全过。

## 30. 交付纪律与测试基线（2026-10-07 定稿）

### 30.1 改了就必须"生效"，不许留尾巴
- **冷热分界**：`v2/lib/*.js` 只在服务端**启动时加载一次**；`v2/prompts/*.txt` 是**每轮读盘**——会出现"提示词是新的、代码是旧的"（已因此误判过一次）。
- **改了 `v2/lib/` 必须重启**：`scripts\stop-v2.ps1` → **`scripts\start-v2.ps1 -NoClient`**（不带 `-NoClient` 会在本机把客户端拉起来）。
- **重启后必须给证据再叫人测**：①服务端 PID 的 `StartTime` **晚于**所改文件的 `LastWriteTime`；②`GET http://127.0.0.1:8790/api/jobs` 返回 200。**任务正在跑时重启前要先问**（重启会打断，之后可 `POST /api/jobs/<id>/resume` 从当前状态续跑，已完成产物不重做）。
- **客户端**：只**构建出安装包**（`v2/client/installer_output/*Setup*.exe`，在线升级正是从这个目录取包）；**不要在本机安装、不要在本机启动**（用户 2026-10-07 明确：「本地不用再安装了，这个没有意义」）。版本号两处一起改：`v2/client/pubspec.yaml` 的 `version:` 与 `lib/update.dart` 的 `kClientVersion`（打包脚本以 pubspec 为准写 `installer.iss`）。

### 30.2 测试基线
- 默认批量：`node test/run_all.mjs`；**本轮新增进默认清单**：`verify_node_switch_live.mjs`（节点开关热读 + 同轮占位）、`verify_audio_ref.mjs`（音频参考全链路）、`verify_segment_ref_image.mjs`（认 `type:"file"` 直接引用）。
- **已知环境 flake（不是回归）**：`verify_v083_progress.mjs` 的 ⑥「真实节点队列前后一致（全程零提交）」——**本机 ComfyUI 正在跑任务时必挂**（前后 `/queue` 必然不同）。判回归前先看本机节点是否忙碌。
- 需要真实 LLM / 真实历史夹具的脚本在 `run_all.mjs` 的 `LIVE_LIST` 里，按需跑（如 `verify_t5_t6.mjs` 需要先跑出 `t5-live` 夹具任务）。

## 31. v0.9.20：script 纯内容契约 + 台词口径软45/硬50同步（用户 2026-10-09）

### 31.1 ① script 也改成"模型只写内容"（JSON 装配收回程序）
- **背景**：剧本 agent 一次写整章 JSON，5 次都少写最后一个 `}`（整份解析失败）；用户批评「json 这些格式才是应该程序去完成的吧？」
- **试点 segment 已落地（第 30 节）**；本节把 `script` 也改成纯内容契约。
- 实现：
  - `lib/materials.js`：新增 `SCRIPT_PLAIN_FORMAT`（格式说明）＋ `parseScriptPlain(text)`（解析 `@@场`/`@@行 动作`/`@@行 对白` 内容块 → 装配成与老 JSON 逐字段一致的 `{ scenes:[...] }`）。
  - `lib/tools.js`：`SUB_AGENTS.script` 加 `plain:"script"`；`parseAgentOutput` 用 `plainParsers` 映射（segment→parseSegmentPlain、script→parseScriptPlain），统一走"纯内容优先、JSON 兜底"。
  - `prompts/agents/script.txt`：【输出格式】从 JSON 示例改成纯内容块说明；【硬规则】从"只输出 JSON"改成"只写内容"。
  - `test/verify_script_plain.mjs`（30 断言）：基本解析/多场/只动作行/多行正文/缺字段抛错/JSON兜底/开场白忽略/格式注入。
- 铁律：产物文件名与字段名不变（下游 pipelineFacts / grounding / 客户端不受影响）。

### 31.2 ② 台词口径同步软45/硬50
- **背景**：v0.9.8（第 19.1 节）定的口径是"每秒 3 字、15 秒 45 字"（预算＝硬上限）。后续改为软45/硬50（软目标＝模型侧参考值、硬标准＝程序侧硬上限，见 `lib/sentences.js` 的 `dialogueBudget`），但 `usage_instructions.txt:79` 仍是旧口径。
- 同步：`prompts/usage_instructions.txt` 第 79 行改成「软目标每秒 3 字 / 硬标准每秒 10/3 字（15 秒 → 软 45 / 硬 50）」，与 `lib/sentences.js` 的 `dialogueBudget` / `dialogueBudgetText` 一致。

### 31.3 ③ 技能"登记 ≠ 加载"修复：程序点名必读 + agent-tool 日志见人（用户 2026-10-09 报障）
- **报障**：agent 都配了技能（尤其编剧），但看不到加载技能的日志。
- **根因（两层）**：
  1. **显示错**：`read_skill` 日志其实一直有（`agent-tool` 事件，job-9480bb 里 script 读了 director_skill 2 次、style 读了 3 份），但客户端把 `agent-tool` 一律显示成「总控XXX」——`by:"subagent:script"` 没用上，看不出是谁、读了什么。
  2. **真实缺口**：AGENT_SKILLS 登记 ≠ 实际加载——正文按需读全凭模型自觉；实测 job-9480bb：script 有提示词点名就读了，**sound 登记了 14-prompt-debugging.md 却一次没读**（工具纪律"不要为读而读"把点名读也压掉了）。
- **修复**：
  - `lib/skills.js`：新增 `agentSkillDirectives(agentName)`（唯一一份）：对**开了 read_skill 且有登记**的环节（script/style/sound/dialogue/qc:*）生成【技能点名】——"开工前先逐份 read_skill 读完再产出；程序点名的不算为读而读"。内联类（roles/scenes/props/segment/transitions）与 enrich（按段点名）不出文本。
  - `lib/tools.js`（callAgent）与 `lib/qc.js`（runQc）：当轮事实里注入【技能点名】（同一份实现）。
  - `lib/subAgentTools.js`：纪律④改口——"程序点名的技能必须先读（那是对症）"，不再与"不要为读而读"打架。
  - 客户端 `log_mapper.dart`：`agent-tool` 事件按 `by` 显示**真实调用者**（「编剧」「美术总监」…，不再是清一色"总控"）；`read_skill` 专门人话「X 加载技能：<名>（N KB）」；read_state/list_state 也补了人话。
- **测试**：`verify_skills.mjs` 新增 ②a-3（9 断言）：点名文本内容、enrich/roles/conductor 不出文本、callAgent 与 runQc 真实注入。

## 32. 分镜图＝**逐镜多张**（一镜一张、同视角复用）（用户 2026-10-09）

### 32.0 口径（用户原话要如实执行）
- **每一镜肯定是单张图**：一段 15 秒 4 镜 → 4 张；**每切一次镜头就是一张分镜图**。**同视角在段内复用时复用同一张**，不重复出图。
- **环境图可以省略**，用**位置关系图**（工作台既有概念：`conductor.txt`「位置图＝某个地点/位置的整体布局」）代替空间事实。
- 每段再叠加**角色图**；H3 只负责"让图动起来 + 说台词"。
- 落地＝**带对图就行**：出图（Qwen-Image-2.1 摆位+保身份）→ 出片。

### 32.1 真机实测（先证明路能走）
- **摆位+保身份**：以 `悬赏电子屏.png` 为画布 + `阿萤.png` 为角色图，让 Qwen-Image-2.1「在屏幕墙前加一群背对镜头人群、把角色放在人群最后」——**一把出对**：人群半圆围拢、女主在最后、全部背对镜头、身份未串、无三视图残留、透视/雨/倒影连贯。
- **出片**：把该合成图当 `<Picture 1>`＋角色图当 `<Picture 2>` 喂 `MiniMaxH3ReferenceToVideo`（用唯一构建口径 `buildVideoWorkflow`，草稿档）→ 产出 5.17 秒 / 864×480 / 24fps / 124 帧成片，镜头缓慢推进、人群/雨/霓虹/倒影全程一致。
- 结论：**"图 + 角色图 → 分镜图 → 出片"这条在本机成立**（H3 侧 `buildVideoWorkflow` 已支持 `ref_images` 注入，无需改模板）。

### 32.2 实现（程序只做结构）
- `lib/enrich.js`：新增 **`buildAnchorPlans(parsed)`**（纯函数、唯一口径）：`storyboard.json` 形状扩为 `{"storyboards":[{prompt, refs, shots}]}`（逐镜多张）；`frame` 与 `storyboards` 同给 → **优先分镜图**、另一份列进 `dropped`；**旧单张形状 `{prompt, refs}` 仍兼容**。
- `lib/media.js`：`resolveEditTarget` 的 key 扩为 **`storyboard:<段号>[:<第几张>]`**；逐张落 `segments/<n>/storyboard-<k>.png`（旧单张仍落 `storyboard.png`）；每张各发一次 `call_media`。出完**逐张追加**本段 `refs.json`（条目名「分镜图 k」，usage 带 `shots`，程序只搬运、不替 agent 配对）。
- 提示词同步：`agents/enrich.txt`（逐镜多张 + `<Picture N>` 最终编号提醒）、`conductor.txt`（每张各发一次调用）、`skills/15-image-edit.md`（一镜一张写法）、`skills/index.md`。
- **不改**：`frame` 通道、`<Picture N>` 编号规则（分镜图仍**追加在末尾**，避免改号）、视频模板。

### 32.3 测试与生效证据
- 新增 `test/verify_storyboard_shots.mjs`（11 断言：数组→逐镜多张 / frame+storyboards 冲突取舍 / 旧单张兼容 / 空 prompt 丢项 / 取第 k 张与落盘名 / 越界如实失败 / 旧形状落盘名不变），**已进默认清单**。
- 批量回归 **25/25 通过**；零残留自检 `exit=0`。
- 生效证据：服务端 PID 35308 `StartTime=2026-10-09 23:13:00` 晚于所改文件 `LastWriteTime`（≤23:10:53）；`GET http://127.0.0.1:8790/api/jobs` → **HTTP 200**。
- 本节（32.1–32.3）**只改后端与提示词**；客户端改动见 §32.6（新增 `layout` 词表 → 已按纪律打包 0.9.23）。

### 32.4 未做 / 存疑（如实列）
- **出片侧参考图顺序仍是"分镜图追加在末尾"**（不动既有 `<Picture N>` 编号）：H3 是否把末尾那张当**开场锚**，需真机跑一整段确认；若确认不认，再谈"把本段开场锚排到第 1 位 + 重编号"。
- `lib/media.js` 单文件已**远超 600 行硬上限**，属**历史遗留**，本轮未重构（另立任务）。

### 32.5 场景理解：**位置关系图**（`layout`）从"文档里有、代码里没有"补齐（用户 2026-10-09）
- **审计发现的半成品**：`conductor.txt`（§媒体）与本文 §1 一直把「位置图」列为可出参考图种类，但 `tables.js:TABLES` 与 `media.js:IMAGE_TEMPLATES` **都没有 location/layout** → 总控照文档调 `call_media(type:"layout")` 会**直接失败**；`REF_TYPES` 也不含它 → enrich 连引用都写不出来。
- **口径**（用户："环境图可以省略，可以直接用位置关系图代替"）：`layout` ＝**场景表的附加图**（`scenes.json` 每条目的 `layout`），**不是独立表**——跟着场景一起复用/改名，天然不漂。
- 实现（**读端只此一份口径** `tables.js:tableImage(entry, table)`：普通＝`image`，layout＝`layout`）：
  - `lib/tables.js`：`TABLES` 加 `layout: {file:"scenes.json", key:"scenes", imageKey:"layout"}`；新增导出 `tableImage()`。
  - `lib/media.js`：`IMAGE_TEMPLATES.layout`（复用场景模板，label「位置关系图」）；`resolveImageSize` 按**场景**口径；`runImage` 的提示词读取与回写都走 `imageKey`（落 `images/layout-<场景名>.png`）；`resolveRefImages` 走 `tableImage`。
  - `lib/enrich.js`：`resolveRefs` 走 `tableImage`；段内材料里场景表**多带 `layout`**，并写明"该场景有 layout → 优先拿它当 `<image1>` 底图"。
  - `lib/state.js`：`segmentStatus` 走 `tableImage`（界面才能如实显示"位置关系图出没出"）。
  - `prompts/agents/scenes.content.txt`：新增 `layout` 字段与其提示词硬要求（俯视/斜俯视布局视角、写明方位、只画空间不画人、**不要文字/箭头/网格**）。
  - `prompts/conductor.txt`：`type` 加 `layout` 及调用说明。
- **测试**：新增 `test/verify_layout_ref.mjs`（9 断言：表口径/出图构建与尺寸口径/refs 解析到 layout.file/段状态 ready），**已进默认清单**。

### 32.6 qc 判据跟进 + 客户端打包
- `prompts/qc/segment.txt` 判据 14 改口：第 1 段开场锚＝`frame.json` **或** `storyboard.json`（二选一即可）；**新增"分镜图必须逐镜覆盖"判据**——`shots` 合起来要覆盖 `detailed_description` 的每一个 `[Shot N]`（同视角复用＝允许一张覆盖多镜），有镜头没被覆盖 / 指向不存在的镜号 → 判需修正。
- **客户端**：`log_mapper.dart` 的两个词表补 `'layout': '位置关系图'`（否则界面露出裸 key）；版本号两处同改（`pubspec.yaml` 0.9.22+1 → **0.9.23+1**、`update.dart` kClientVersion → **0.9.23**）。
- 客户端 `flutter analyze` 无新增问题（9 条 `info` 为既有 lint）、`flutter test` **149 全过**；安装包 `installer_output/H3剧情工作台_v2_Setup_0.9.23.exe`（24.13 MB）已生成。

### 32.7 本轮最终测试与生效证据
- 批量回归 **26/26 通过**（含新增 `verify_layout_ref.mjs`、`verify_storyboard_shots.mjs`）；零残留自检 `exit=0`。
- 生效证据：服务端 PID **36272** `StartTime=2026-10-09 23:24:16` 晚于本轮全部改动文件（最晚 23:19:44）；`GET /api/jobs` → **HTTP 200**。

## 33. 总控动作 JSON 的**形状闸门 + 同轮重试**：修"解析失败被伪装成没动作"（用户 2026-10-10 报障）

### 33.0 现场（job-2e8e6a，真机）
- 用户报障：「连分段都没有出就停了」。
- 日志实况：第 1 轮正常（script+style 已出产物）；第 2/4/6 轮的 `conductor.action` 记成 **`calls:[]`**；第 3/5/7 轮只有 `list_state`/`read_log` 之类的查证动作 → **连续 6 轮无新产物 → 熔断停下**（总产出 0 段）。

### 33.1 根因（两处，**缺一不可**）
1. **模型侧**：27B 在 `say` 里写了**未转义的英文双引号** → 整份动作 JSON 非法。
   实测（对会话原文直接 `JSON.parse`）：第 2/4/6 轮分别报
   `Expected ',' or '}' after property value in JSON at position 138/967/988`——**全部坏在 `say` 的裸引号**（第 1/3/5/7 轮的 `say` 没引号，都能解析）。
2. **程序侧（真 bug）**：`extractJson` 的兜底是"取**第一个可解析的容器**"，模型输出坏 JSON 时会退回到**内层碎片**——
   实测该 job：第 2 轮返回的是 `{tool,args}`（一条 call 的碎片）、第 6 轮返回的是 `[]`（空的 calls 数组）。
   于是 `conductor.js` 的 `action.calls` 取不到 → **记成"这一轮没有动作"**，
   **既不报错、也没有 `parse-fail` 日志** → 主动"空转"到熔断。**这直接违反"失败如实回报"**。

### 33.2 修法（只判结构；不动内容）
- `lib/conductor.js`：
  - 新增 **形状闸门 `isActionObject`**（导出，可单测）：必须是**对象**（非数组）且**至少含 `say`/`calls`/`done` 之一**；
    解析结果过不了闸门 → 抛错 → 走既有 `parse-fail` 分支（**如实记 raw 摘要**），不再伪装成"没动作"。
  - **同轮重试一次**：追加一条只讲格式的 `FORMAT_FIX_FACT`（导出）后再请求一次——
    明写「只输出一个 JSON 对象、首字符 `{` 末字符 `}`、**`say` 里绝对不要出现英文双引号（要引用用「」）**、`calls` 必须写全」。
    二次仍不过才如实失败停下（`总控第 N 轮动作不是合法 JSON（已重试一次）`）。
  - **人工指令的消费时机**：从"LLM 一返回就消费"改为"**LLM 与解析都成功之后**"（解析失败不该吃掉用户的介入指令）。
- `prompts/conductor.txt`：【你的输出】补**格式红线**（禁裸双引号 / 首尾字符 / `calls` 要写全）——从源头降概率。
- **`extractJson` 本身不动**：它是通用解析器、其它调用方依赖"从散文里捞 JSON"的容错；把闸门放在**总控动作这一处**，影响面最小。

### 33.3 测试与生效证据
- 新增 `test/verify_conductor_action_guard.mjs`（15 断言，**已进默认清单**）：闸门真值表（碎片/数组/空对象/标量一律不过）；
  **用引发事故的真实坏样本**验证"`extractJson` 的返回值必定过不了闸门"（即必然走 parse-fail，不再静默）；正向对照合法样本照旧通过；格式纠正事实含三项要点。
- 后端批量回归 **27/27 通过**；零残留自检 `exit=0`（基线已 `--update`：真实任务 `job-2e8e6a` 入基线——原基线里的 `job-f0d72c` 是早已被用户删掉的旧任务）。
- **续跑实证（同一 job）**：重启后 `POST /api/jobs/job-2e8e6a/resume`，同一轮内先
  `parse-fail —— 取到的不是总控动作对象（缺 say/calls/done；拿到的是数组）`，**紧接同轮重试成功**：
  `calls=[call_agent:roles, call_agent:scenes, call_agent:props, call_agent:script]`（这在修复前会被整轮丢掉）。
  随后 `style.json(1) / script.json(2 场) / props.json(14) / roles.json(6)` 相继落盘——**流水线重新推进**。
- 生效证据：服务端 PID **42012** `StartTime=2026-10-10 06:19:02` 晚于所改文件（`conductor.js` 06:17:10 / `conductor.txt` 06:17:27）。

## 34. 3D 预演定稿：门洞程序化、三道自检、质控补做、室内不再要图、逐段流水（2026-10-19 ~ 10-21）

### 34.0 现场（用户报障）
- 「该是门的地方需要空出来，结果一面墙挡在那」——重启任务后**门被封死**。
- 「这个门的大小就不对，你是不是用程序算的统一大小的门？还有那个两个人做的沙发也是反方向的。**我不信这是做了六轮的结果**」。
- 「走廊出现被遮挡的情况，让我补图——**那他妈不是建模和机位的问题**」。
- 「不是要所有 3D 预演都出完才开始出草稿吧，这要让 ComfyUI 节点空到什么时候」。

### 34.1 门为什么被封死：**参数在 JS→Blender 那一层被丢了**（真因，不是 agent 不改）
- `whitemodel.py` 早就支持 `preset:"wall"` + `openings`，但 `lib/previs/blenderLocal.js` 组装 `_spec.json` 时**白名单没透传** `openings / trim / trimColor`
  → Blender 收到的是一面**没有洞**的实心墙。补上透传后，Blender 射线实测从 `HIT 主楼外墙·墙段1 @0.45m` 变成 4 条射线全 `MISS`。
- `wall` 配方：墙按 `openings`（`type/x/width/height/sill`）自动拆「墙段 + 过梁 + 窗下墙」，并给门套/窗台凸出（`trim`，默认 0.08）。
  **洞的位置程序从不砌墙**；但**别的东西**压进洞口仍要报 → `_doorway_checks`。

### 34.2 六轮没改门/椅子：因为**从来没有任何自检管这两项**
- Blender 侧新增 `doorwayChecks`：把洞口当成"必须空着"的盒子，沿穿门方向前后各放宽 0.8m，**盖住 ≥85% 宽 / ≥80% 高**才判"堵住"（不误报门框/椅子）。
- JS 侧 `lib/previsSpace.js` 的 `structureWarnings` 新增四条：**墙长边放错轴**（走廊两侧墙把通道封死）、**门洞宽 <1.6m**、**门洞与同平面门框对不上（>0.4m）**、**坐着的人朝向与椅子相反**。
- 这些结论**每轮都进 agent 的事实**，不是渲完才打印。

### 34.3 质控（`previs:qc`）：分数低 → 补一次 6 轮 → **无论结果都交人审**
- `lib/previsQc.js` + `prompts/agents/previs.qc.txt`：输入＝参考图（主图 + extras）+ 当前白模多机位图；
  输出＝`{score, issues:[{item,expected,actual,fix}]}`。提示词要求**一次把问题列全（最多 6 条）**，禁止"整体不够还原"。
- `lib/previsPipeline.js` 的 `run_previs_model`：分数 <70 且有问题 → **补跑一次 6 轮** → 再质检一次；
  然后**不看分数一律 `raiseGate("previs_model")`** 交人审（用户 2026-10-21 定，避免"质检一次只报一条、次次不通过"拖死流程）。
- 每次建模前**清掉旧 `qc.json`**：上一次的结论不许污染新一轮第一轮；只有"质控 → 补做"这条路径会把新结论写进去喂 agent。

### 34.4 看向未建模区域：**只告警**，不拒渲、不要人补图（2026-10-21 二次定稿）
- 沿革：先加过"机位看向未建模区域 + 没有辅助环境图 → 拒渲并要求补图"，再用 `isIndoorBoxes`（名字+薄板）给室内开口子。
  用户 2026-10-21 追问「你又在给我做程序特调吗？」后**定稿：整条硬拦删掉**——判室内外本身就是程序在猜内容，
  而且"要不要补图"不该由程序逼人。
- 现状（三处一致，**只报事实**）：
  - `tools/blender/previsvideo.py`：`shot_checks` 照常算，**不再因 unmodeled 拒渲**；
  - `tools/previs-video.mjs` / `lib/previs/blenderLocal.js`：告警写「有 N% 横向视野打不到任何体量（看向未建模区域）；
    可以补建那一侧、把机位转回已建空间，或（场景确实需要时）挂辅助环境图」——**三种改法并列，不替人选**；
  - `lib/previsVideo.js`：出片前只记 warning，**不阻断**。
- `lib/previs/indoor.js` **已删除**；程序里不再有"室内/室外"这一分类。
- 「被墙挡住」（`blockedBy`）同理：只说"换机位或换角度"。

### 34.5 出片顺序：**谁先用谁先建**，不做全量前置
- `run_previs_scenes` 只**收图**（不建模）；建模是逐场景的 `run_previs_model`，本来就没有程序级"全建完才准出片"。
  真正写错的是 `prompts/conductor.txt` 的流程描述（把"逐场景建模"排在"第 1 段细化"之前）。
- 已改成：`场景图收齐 → 第 1 段细化 → qc:segment → **只建第 1 段用到的场景** → run_previs_shots + run_previs_prompt → 第 1 段出草稿档 → …`，
  并明写：**本段场景建完就出本段，其它场景后台继续建**（Blender 在本地、出片在 ComfyUI 节点，两条并行线互不等待）；
  **缺图只卡用到它的段**，不因为一个场景缺图停全片。
- 程序侧唯一的门是**逐段**的：`settings.previs.requireVideoForVideo=true` 时，某段没有 `scene3d/<场景>/video/seg<N>-*s.mp4` 就拒绝出片（`lib/media.js`）。

### 34.6 草稿档回退 hybrid + 台词验证（ASR）
- `lib/videoWorkflow.js` 的 `videoTemplateFor(tier)`：`draft = minimax_h3_hybrid.json`（单次采样）、`final = ultimate`；
  环境变量 `V2_VIDEO_TEMPLATE=hybrid|ultimate` 可整体覆盖。原因：ultimate 二采太慢，与分辨率无关。
- `lib/dialogueAsr.js`：ffmpeg 抽音轨 → 上传 ComfyUI → `MiniMaxH3SpeechVerifyT8`（faster-whisper CTranslate2，
  `asr_model_directory:"faster-whisper-small"`，模型在 `ComfyUI/models/TTS/faster-whisper-small`）→ 把**转写原文 + 应说台词**交给 `qc:video` 逐句核对。
  **程序不算相似度**：中文常输出繁体（「剛才」vs「刚才」），字形差异不算错。

### 34.7 跨任务场景库（白模复用）
- `v2/data/_scene3d/<场景>-<sha1(主图+extras)>/`：键**只看图片内容**。同一张图 → 同一份白模，换图自然不复用。
- `restoreSceneCache` 在建模前命中就直接复用；`saveSceneCache` 在建好/质控补做后落库。
- **手工改过 `space.json` / 机位后，必须把改动刷进 `_scene3d` 对应目录**，否则下个任务仍会拿到旧模型。

### 34.8 确认卡必须显示**视频**产物（用户 2026-10-21 报障）
- 现场：「3D 预演的，让我看啥，什么都不显示，完事还弹出来让我确认」。
- 根因：卡片只渲染 `imageArtifacts`；而 `previs_video`（3D 预演视频）和 `video`（成片）两种卡的产物都是 `kind:"video"` →
  卡上**一个字都没有**，却照样等人点通过。
- 修（客户端）：`models.dart` 的 `JobArtifact` 加 `isVideo`、`JobGate` 加 `videoArtifacts / otherArtifacts`；
  `gates_view.dart` 新增 `_GateVideos`——卡上给「播放」按钮，点开复用画布那个唯一的点播弹窗（`showCanvasVideoDialog`）；
  既不是图也不是视频的产物**如实列出路径**，不许静默留白。
- 验证：`flutter analyze` 0 issue；`flutter test` **154/154**（`gate_artifacts_test.dart` 新增 ④⑤ 锁视频卡）；
  `flutter build web` 后服务端静态目录即时生效（浏览器需硬刷新一次）。

### 34.9 出场角色缺人：原文点到却没进 `characters`（用户 2026-10-21 报障）
- 现场：「第一段宗馨薇又没有了」。查 `segments.json` 第 1 段（句 12–16）：`characters = [老孙, 神秘男人]`；
  可原文第 13 句是"…**宗馨薇**双手抱膝的蜷缩在右侧沙发上"、第 19 句是"△老孙指着一旁的**宗馨薇**"。
- 根因：`characters` 由**分段 agent 写**，旧说明只写"只写原文真正出现/说话的人"——她**没台词**，被当成"没出现"。
  而下游 `enrich` / `run_previs_prompt` 的**参考图与 `<Subject N>` 只按 `characters` 生成** → 她整段消失（不是没引用，是清单里就没有）。
- 修法（三层，判据仍归模型、程序只判结构）：
  1. **提示词**（`prompts/agents/segment.txt` + `materials.SEGMENT_PLAIN_FORMAT`）：`characters` 的判据＝**在场**，
     没台词也算；`△` 舞台说明里被点名/被指/在旁边的都算；只在别人对白里被"提到"不算。
  2. **结构自检**（`materials.unlistedStageCharacters`，唯一一处）：扫本段原文的**叙述/舞台说明**行（跳过对白与其续句），
     出现角色名却不在 `characters` → 报缺人。**空 `characters`（历史"不限制"口径）不判**。
     `runEnrich` 与 `runPrevisVideoPrompt` 命中就**硬拦**，并直接给出可执行的 `patch_segment_field` 参数（含 `confirmCost` 提示）。
  3. **定点修**：`patch_segment_field` 的 `set` 新增 `characters`（字符串数组；必须能在 `roles.json` 名字/别名里逐字对上，
     否则报错并列出可用名单）；改它同样**标该段失效**（prompt/refs 需重做），有成本时要求 `confirmCost:true`。
- 验证：`test/verify_segment_characters.mjs`（进默认批量，7/7：真实样本报人、对白提到/对白续句不误伤、别名生效、空名单不判）；
  批量回归 **54/54**；`job-0d54a2` 第 1 段已补 `宗馨薇` 并标 `stale`（产物待重做）。

### 34.10 两个真 bug：**参考音频硬绑** + **小节修复越修越长**（用户 2026-10-21 报障）

- 现场：第 1 段提示词里把 `观澜.mp3`（别人的声音）绑给了**老孙**；`subject_definitions` 被修成 **4 份重复块**。
- 根因 A（硬绑）：`prompts/qc/segment.txt` 判据 17 写的是「**有参考音频却一个 `<Audio N>` 都没绑 → 判需修正**」——
  把"能对上就绑"变成了"必须绑一条"，于是 qc 只能"本段只有老孙开口，那条男声就归老孙"。
- 根因 B（越修越长）：`lib/qc.js:replaceSection` 有两个错：
  1. 只替换**首行**——`subject_definitions` 是多行节，后面的旧主体行原样留着 → 每修一次多一块；
  2. 只认**全角「：」**——模板输出用的是半角 `:`，认不出原节 → 走"插入"分支，新节和旧节并存。
- 修法：
  - 判据 17 改成「**能对上本段某个说话者才绑**」：对不上 → 一条都不写，**不算缺陷**；**绑错人 → 判需修正，删掉那条绑定**；
    判断不了 → 如实升级。`enrich.txt`、`previs.video.assemble.txt`、`jobSettings.audioRefsBindingFactText` 同步。
  - `replaceSection` 改成**整节替换**（标题行到下一个标题行之前），**两种冒号都认**、替换时保留原样式；
    同一节若还有第二份（历史累积）**一并删掉**。
  - 判据 18 补：`subject_definitions` **整份只写一次**，同一 `<Subject N>` 出现多行 → 判需修正、去重。
- 数据修复：`job-0d54a2` 第 1 段删掉 `<Audio 1>`（观澜）绑定、`subject_definitions` 去重回 6 行；六节齐全。
- 验证：`verify_audio_ref.mjs` 的 ③-3 / ⑥-3 / ⑥-4 已按新口径改断言；批量回归 **54/54**；服务端重启（PID 41948）。

### 34.11 预演路线的提示词**只写六段**；首尾帧那套**归档**到 FLF 路线（用户 2026-10-22 定）
- 现场：第 2 段提示词里混进了「相机正面 8m / 35mm / 固定机位 / 全景」和「起始承接（据上一段末镜）」「本段真正改变的」——
  那是**首尾帧（FLF）路线**的写法。根因：`previsVideo.js` 把 `prompts/usage_instructions.txt`
  （官方六段规范里带尾帧连续性、起始帧当 Subject、机位三要素）当成"六段格式要求"内联给了 assemble 环节，
  加上 assemble 提示词里还留着 `=== 首尾帧 ===` 区块。
- 修法：
  1. **不再内联 `usage_instructions.txt`** 给预演路线的任何环节；六段格式**只以本路线的
     `prompts/agents/previs.video.assemble.txt` 为准**（一份来源，避免两套规范打架）。
  2. assemble 提示词删掉 `=== 首尾帧 ===` 的规则/输出区块/各段说明，改为明确「只写六段」：
     不写首尾帧、不写"起始承接/本段真正改变的"对照、不写尾帧景别、不写机位/景别/焦段/运镜。
  3. **首尾帧那套规则不丢**：原文逐字归档到 `v2/prompts/archive/flf/first-last-frame-rules.md`
     （注明来源、启用方式、程序侧支撑）。程序侧 `previsVideo.js` 的 `=== 首尾帧 ===` 拆分逻辑**保留**
     （历史产物/将来 FLF 路线仍会落成 `segments/<n>/keyframes.md`，绝不进 `prompt.h3.txt`），
     但因为本路线不再要求该区块，**不再告警**。
- 口径：预演路线只有一条真源（assemble 提示词）；FLF 路线将来启用时从归档文件取那一节并回去。

### 34.12 「多出两个角色 + 任务停住」的四个根因（用户 2026-10-22 定：先挖根、别改最终产物）
- **根因 R1｜原文单元没分「结构行/正文行」**：`splitSentences` 只按标点/换行切，把 `---`、`1-2 十七号楼门口 <晨> <内>`、
  `人物：宗馨薇，阿萤，中年女人` 也当成"句子"；分段给的是这份原始单元的下标，于是第 2 段区间 `[17–25]`
  把**下一场的人物行**圈了进来 → 细化照"本段原文"把阿萤/中年女住户写进参考图与提示词 → 质检按原文核对又判"该在场" → 来回复打架。
  · 修法：新建 `lib/unitStructure.js`（**唯一判定口径**）——`separator / sceneHeader / cast / frontMatter / appendix / body`；
    `segmentSlice()` 切片时**保留原编号、剔除结构行**并如实报 `dropped`；`classifyUnits()` 才有上下文能力：
    「见过场次头之后再遇到 Markdown 标题」才把其后判成 `appendix`（纯小说 `## 第3章` 不受影响）。
  · 接入：`enrich / qc / qcVideo / materials` 的"本段原文"全部改走 `segmentSlice`；`validate.js` 新增
    `structureRangeIssues`（区间吃进结构行＝**硬提示**，并容忍"段间空隙只有结构行"、末段覆盖到最后一句正文）。
  · 数据修复：job-0d54a2 用 `patch_segment_bounds` 定点重切 —— 段2 `17–22`、段7 `47–52`、段13 `88–89`、段14 `93–100`（93/94 是 1-4 场正文）。
- **根因 R2｜没有"段级账本"，总控跑到后面就忘了**：段阶段以前只在**启动时**给一次 → 第 20 轮时总控早忘了
  「第 1 段草稿通过但正片没出」，把它当完成 → 整条任务静默停住。
  · 修法：新建 `lib/segmentLedger.js`（复用 `state.segmentStatus` 的只读结构推导），**每轮**注入一段一行：
    `段号｜句区间｜场景｜阶段｜草稿✔ 正片✘｜原因`，外加总数汇总；提示词写明「**做完＝正片档出了且该档质检通过**」。
  · 只读事实：要不要重做、先做哪段，仍由总控判断（程序不替它排）。
- **根因 R3｜质检判据缺"本段角色 ⊆ 原文"**：质检按"三张表里有这个人"就放过；用户让删，它是"判定"角色却没有删 refs 条目的工具 → 只能升级。
  · 修法：`qc.js` 每段注入【本段角色清单（段表 characters）】+ 结构差集【refs 里有 N 个角色不在段表里】；
    `qc/segment.txt` 新增**判据 19**：以本段剧本原文为准——原文没有的人＝多出（必须给修正、删干净）；
    原文有、段表没有＝上游分段漏人 → **只升级 `conflict:conductor`**，不越过上游改最终产物。
- **根因 R4｜唤醒不看"这一轮怎么结束的"**：总控自行暂停后 wake 又起一轮，新一轮开头读到 `paused=true` →
    2 毫秒内又 `awaiting-pause` → 永久空转；用户点确认卡也等于没点。
  · 修法：`server.js` 只在**正常跑完**（`ok===true` 且不是暂停/等卡）时才 `wake-resume`，其余如实记 `wake-skipped`（附原因）；
    新增 `clearConductorSelfPause()`：用户点了确认卡或发了指令＝"总控在等的那句话到了"→ 解掉 **by:"conductor"** 的暂停
    （用户自己按的暂停不动），日志记 `pause-cleared`。

### 34.13 三个"用户改不动"的根因：自建地点 / 辅助环境图变背景 / 机位两套（用户 2026-10-22 二次报障）
- **① 自建地点**：`script.json` 由结构映射 agent 产出，但它把原文 `1-2 十七号楼门口 <晨> <内>` 写成「十七号楼走廊」、
  把 `1-1 <夜> <外>` 写成「清晨 内」。旧的名字核对只看"这个名字在原文出现过没有"——正文里有"看向走廊"，于是验过了。
  下游场景表 / 分段 / 3D 白模 / 提示词全跟着这个不存在的地点走；用户在对话里要求改，总控口头答应、**没有落地**。
  · 修法 1（**拒绝落盘**）：`lib/grounding.js` 新增 `parseStorySceneHeaders` / `checkSceneHeaders`——原文有场次头时，
    `script.json` 每场的 `location` 必须**逐字**等于场次头、`timeOfDay`/`intExt` 必须取自场次头；不符 → `tools.js` 直接拒收。
  · 修法 2（**拒绝落盘**）：分段的 `segments[].scene` 必须在 `script.json` 的地点清单里（`validate.js` 硬判据 + tools 预写校验），
    不许自建地点或换名。
  · 数据修复：job-0d54a2 的 `script.json` 场次头、段 3–7 的 `scene` 已按原文逐字纠正（走 `patch_segment_field`，标失效待重做）。
- **② 辅助环境图变成"另一个地点/背景"**：程序曾要求把 `image.extraFiles` 的周围环境图**单独写成一个 `<Subject N>`**；
  enrich 于是写出 `<Subject 2>是十七号楼门口，参考 <Picture 2>，只补这一侧…`——同一地点两个环境主体，
  成片背景就变成了"门后的院子"。
  · 修法：口径改为**一个地点只有一个环境主体**——补充图写进场景那一行的 `<Picture N>` 里
    （`<Subject 1>是<场景名>，参考 <Picture 1>（主视角）与 <Picture 2>（同一地点的周围环境，只补这一侧，不是另一处场景、不作为背景）`）；
    `enrich.js` 落盘前**结构校验**：同名场景出现多个 `<Subject N>` 行、或补充图的 `<Picture N>` 写在别的主体行 → 拒收；
    `previsVideo.js` 的 `subjectsFact` 同步改成"场景行带多张图"（不再给补充图独立 Subject 编号）。
- **③ 机位两套（预演一套、提示词一套）**：3D 预演按 `scene3d/<场景>/shots-<段>.json` 渲成 `<Video 1>`，
  而写 H3 提示词的 enrich 只认 `segments/<n>/shots.md`（另一套候选镜头方案），拿不到就自己拆镜 →
  文字机位与预演对不上，成片机位飘。
  · 修法（用户拍板："3D 预演的机位要最终告诉 H3 提示词"）：新建 `lib/shotPlanFacts.js`（唯一定义镜头表排版 + `previsShotPlanFact`），
    **预演镜头表优先**注入 enrich：镜数/机位/景别/运镜/切点一律照它写、不许另造；`shots.md` 只作退路（没有预演时）。
    `previsVideo.js` 与 enrich 共用同一份格式化实现（不再各写一套）。

### 34.14 运行报告：**只记录，不硬拦**（用户 2026-10-22 定）
- 背景：用户要的是"像产品使用报告一样的总结"——踩过哪些坑、几次、偶发还是复现、导演纠正过什么、成本花在哪；
  **不是**让程序自己改规则。所以报告与"自动进化"彻底分开。
- 实现：`lib/report.js`（CLI `node lib/report.js <jobId>`）从**已有文件**统计，不新增埋点：
  `log.ndjson`（失败/拦截事件、轮数、出片时长）、`gates.json`（通过/要求改/驳回）、`directives.json`（导演说的话）、
  `issues.ndjson`（有才读）。产物落 `data/<job>/reports/report-<时间>.md` + `.json`，并同步 `latest.*`。
- 口径（铁律）：
  · **"偶发/复现"只是标注**——单次＝偶发（仅记录）；同任务 ≥3 次或跨 ≥2 个任务＝复现；**不拦截任何流程、不自动改提示词/契约**；
  · 生命周期事件（awaiting-confirm / stopped / pause / progress …）**不算失败**，否则报告会被"正常停下"灌满；
  · 建议只出 `candidates`（`suggested_action` 恒为 null、`status:"unreviewed"`），裁决权在人（可带更强的模型逐条过）；
  · "导演纠正"逐条列出，并对能对上段号的闸门纠正给出"纠正后同段失败次数"（结构比对，不推断因果）。
- 问题记录：`issues.ndjson` + `log_issue`（已接入；每轮把未解决的前 N 条回注总控）。

### 34.15 段循环：用户说的"一步"＝**一段的最小闭环**（用户 2026-10-22 二次定稿）
- 修正：34.12 之前实现的"单步"是**工序级**（17 个工序），粒度不对。用户要的是：
  `准备（懒分段→表演→细化→质检→机位/3D 预演）→ **一张准备确认包** → 通过 → 草稿 → **草稿卡** → 通过 → 正片＋准备下一段`。
  一段只有两个确认点；准备阶段可自动连跑；确认后自动推进（不用再点"继续"）。
- 懒分段：**不一次切全片**，只切到**当前场次结束**（`unitStructure.sceneUnitRanges` 算场次句区间；`segment` 的 task 里写明只切该区间、
  段号接着编）。后面的场次等轮到它再切。
- 实现：
  · `lib/cycle.js`：`cyclePrepare` / `cycleRender(draft|final)` / `cycleAfterDraftApproved`（正片＋下一段准备）。
  · 确认包＝**一张** gate `segment-ready`（`cycle:true`），explain 里含提示词摘录、参考图顺序、镜头数、机位/站位、质检结论；
    artifacts 带 `prompt.h3.txt`、`refs.json`、**3D 预演视频**、各参考图（kind=image）。
  · 服务端：**没有第二套驱动器**（2026-10-23 改，见 34.18）——段循环由总控调 `run_cycle_step` 推进；
    gate 通过后照常续跑总控，由它据【段循环】事实发下一个动作。
  · 客户端：`models.dart` 加 `segment-ready → 本段准备确认`（需重新打包才显示中文）。
- 边界：准备阶段任何一步失败（分段/细化/质检升级/预演视频缺失）→ **不建确认包**，如实报哪一步、为什么停。

### 34.16 网页画布卡的真因：**缩略图拉的是原图**（用户 2026-10-22）
- 现场：用户「网页打开画布真的很卡」，并判断"不是 Web 的问题，是代码问题"。实测 job-0d54a2 的画布：
  素材区 14 张用户图 **136.9MB** + 3 张生成图 **33.5MB**，一次开画布就要下 ~170MB 原图。
- 根因：`NetworkImageBox` 用的 `cacheWidth` **只限制解码尺寸，不减少下载**——浏览器仍把整张原图拉下来再缩小；
  画布里几十张缩略图（白模每轮 × 机位、场景辅助图、上传图）各自 5–15MB。
- 修法：
  · 服务端新增 `GET /thumb/<jobId>/<rel>?w=<宽>&v=<bytes>`（`lib/thumbRoutes.js`）：ffmpeg 生成 JPEG 缩略图，
    缓存在**系统临时目录**（不写进 job 目录，避免污染 state/残留自检）；按源文件 mtime 失效；失败**302 回源**到 /media（不静默留白）。
    · 临时文件必须保留 `.jpg` 后缀，否则 ffmpeg 无法推断封装格式 → 回源成大图（踩过一次）。
  · 客户端 `NetworkImageBox` 统一改写 `/media/… → /thumb/…&w=<布局宽度×DPR>`；`fullResolution:true` 给灯箱看原图；
    资产库的 `assetFileUrl` 不改写。
  · 画布轮询 5s → **15s**（签名没变本来就不 setState）。
- 实测：14.5MB PNG → **4KB（w=208）/ 13KB（w=440）**。

### 34.17 武戏专用工作流（用户 2026-10-22 提供）
- 输入：用户给的 `YZ金鱼-MiniMax_H3_终极篇-武戏专用lora.json`（ComfyUI API 格式）。口径：
  **打斗 / 动作幅度大的段用它；一般走路、对话用原来的**。
- 结构事实（已比对）：它与 `templates/minimax_h3_ultimate.json` **节点号完全一致**，只在 model 链多挂四段 LoRA：
  `342 H3_Combat_V2 0.65` → `344 Motion_Repair_V2 0.35` → `345 H3_Fight_Flow_V1 0.35` → `343 motion_speed_slider_mmh3_v1.1`
  （强度由 `366 GoohaiUniversalSlider` 给），末端仍接 `331 ModelAttentionBackend`。
  → 所以**不需要新构建器**：原样存成 `templates/minimax_h3_combat.json`，仍走 `buildUltimateVideoWorkflow`（只写注入点）。
- 选模板：`videoWorkflow.videoTemplateFor(tier, mode)`——`mode=武戏` → combat；其余草稿 `hybrid` / 正片 `ultimate`；
  环境变量 `V2_VIDEO_TEMPLATE` 仍整体覆盖（测试/回退）。`mode` 闭集唯一口径＝`lib/validate.js:SEGMENT_MODES`。
- `lib/videoWorkflowCombat.js`：认出武戏模板（看 265+397+342/343/344/345）、如实列出实际挂的 LoRA、人话描述。
  出片日志新增 `call_media/template` 与 `tierInfo.combatLoRAs`，事后可核对"到底用的哪套"。
- 分段判据同步用户口径（`prompts/agents/segment.txt`）：`武戏` 除打斗/攻防外，**奔跑、跳跃、追逃、摔撞、破门**这类
  大位移/大动作链也算（此前只写"打斗/肢体对抗"）。
- 接续：武戏模板与终极模板一样**没有** 970→59→72 运动上下文链，跨段连续性仍由 3D 预演负责（日志如实说明）。
- 验证：`verify_combat.mjs`（临时脚本，已删）断言了模板选择、注入点（提示词/时长/分辨率/步数/seed/输出前缀/帧率）、
  参考图 9000+i / 音频 9100+i / 预演 9200+i 接线、四个 LoRA 节点与注意力链保留——全部通过；未提交 GPU。

### 34.18 段循环＝**总控的一条工具调用**；循环大小只是参数（用户 2026-10-23 定）
- 用户原话：「这个最小循环的方式也应该是总控调动的啊，只是循环大小的问题」。此前 `POST /api/jobs/<id>/cycle`
  是**第二套驱动器**（绕开总控直接跑 prepare/draft/final），与总控循环并存 → 两边都可能写同一份 state。
- 现在**只有一个驱动器＝总控**：
  · 工具 `run_cycle_step({action, segment})`（`lib/cycle.js:cycleStepTool`）：`prepare` / `draft` / `final` / `final+next` / `state`；
    一次调用只推进**一段**，内部照样跑 `cyclePrepare` / `cycleRender`（顺序没变），跑完自己建卡，返回 `awaitingConfirm`。
  · 总控每轮注入【段循环】事实（`cycleFactText`）：现有段 / 每段到哪 / 缺哪些场景图 / **下一步该调哪个动作**。
  · 总控看到 `awaitingConfirm` 就停（`conductor.js` 的 `cycleHalt`），不会在卡还挂着时抢跑下一段；
    `run_cycle_step` 自己也硬拦：有 pending 卡一律拒绝推进。
  · 服务端删掉 `startCycleAsync` / `CYCLE` / `handleCycle` / 路由 / gate 的 `cycle` 特判——确认卡通过 = 照常续跑总控。
- **循环大小是参数**：`settings.segment.maxNewPerCall`（默认 1）。分段产物落盘前按**句区间**与已有段合并，
  新增段超过 N → 只收前 N 段、其余不落盘（日志 `segment-deferred`）→ 天然"只取要用的那一段"。
- 为什么不让总控直接拼一段（enrich + qc + previs + media 各发一次）：那样**不建准备包、没有确认点**，
  等于把"一段两个确认点"的闭环拆掉（34.15）。
- 未做的：客户端还没有"段循环"按钮（现在点「继续」起总控即可，总控自己按段推进）。

### 34.19 夜间全自动测试开关（用户 2026-10-23 定）
- 用户原话：「应该设置一个夜间全自动测试的开关，质控没有问题就自动过，不然夜间测试都浪费了」。
- 设置 `gates.autoApprove`（默认 **false**，UI 在「设置 → 其他 → 夜间全自动测试」）：打开后 `raiseGate` 不再把卡留成
  `pending`，而是**当场按通过落盘**（`by:"auto"`、`note` 写明是夜间开关），并照常写穿 `scenes-approval.json`；
  返回 `halt:false`、`autoApproved:true` → 总控这一轮继续往下推进（日志 `gate-auto-approved`）。
- **判据不变**：产物仍要先过自检/质检才会走到 `raiseGate`；qc 判 `escalated`/`fixed` 的根本不建卡（照常停下/回炉）。
  所以"质控没有问题就自动过"＝自动过的都是自检已过的产物；**不是**"什么都自动过"。
- 顺带补上 34.15 漏掉的一步：段循环出片（`cycleRender`）现在**先跑 `qc:video`，判 pass 才建卡**（用户 2026-10-12
  "先自检、过了才给人看"的硬规则）；不过就不建卡、把结论如实回给总控。重出前先清 `segments/<n>/frames`
  （否则 qc 会拿上一版的抽帧判新片）。
- 白天的用法：开关关掉即恢复"停下等人"；已经自动通过的卡会留在 `gates.json` 里，事后可查。

### 34.20 白模支持"躺/趴"＋承载面高度；相邻段不许重演同一动作（用户 2026-10-23 报障）
- 现场（job-c9aafe 第 1/2 段）：正文写"仰面躺在不锈钢台面上"，但 `space.json` 把人放在**台前地面、站姿**
  （`slots[0].pos=[0,0.4,0]`、`pose=Idle_Loop`；预演 agent 自己在 note 里写了"姿势库无躺姿，站位仍在台前地面作可核位"），
  第 2 段又用 `Sitting_Idle_Loop` 冒充躺 → 预演视频里人是站/坐的 → 出片时视频模型每段自己猜躺的朝向（两段互相打架、看着重复）。
- 根因是**结构缺口**：姿势库 46 个动作里没有躺/趴；`buildSpec` 一律按"站姿高度/2"把人放在 z=0，`slots.pos[2]` 被忽略。
- 修法（程序侧）：
  · `slots.pos[2]`＝**承载面高度**（地面 0；躺在台面上就写台面顶高）——`buildSpec` 用它落脚/落背，不再一律 z=0。
  · 新增程序姿态 `Lie_Supine` / `Lie_Prone`（`blenderLocal.PROGRAM_POSES`，追加进给 agent 的姿势清单）。
  · `whitemodel._place_asset(lie=True)`：优先套动作库的 `Death01`（倒地＝仰躺）并取**末帧**；没有就"站姿整体放倒 90°"；
    随后 `_freeze_pose` 把这一帧**烘成静态网格、删掉骨架**——否则预演视频那边一清动作，骨骼就退回站姿（实测腿穿出画面）。
  · `previsvideo._apply_blocking(lying=[...])`：躺的人只打走位/朝向（根物体 0°，不再二次放倒），**不套**站/坐动作；
    `tools/previs-video.mjs` 把 `lyingActors` 带进给 Blender 的那份 spec（原先那份只有镜头表，Blender 无从判断谁躺着）。
  · `previsShots.normalizeBlocking`：`pos.z` 按该角色的**承载面**校验（不再硬要求 0）；躺/趴角色的 `action` 被程序改齐成躺姿并记 `blockingFixed`。
- 提示词同步：`previs.space.txt`（必须按原文给 pose/高度/头朝哪端，**不许**用 Sitting/Idle 冒充躺）、
  `previs.shots.txt`（`action` 允许躺姿；躺的人整段保持躺姿）。
- 顺带修"相邻段重演同一个动作"（用户报"第 1、2 段严重重复"）：第 1 段末镜已经睁眼，第 2 段又演了一遍"上眼睑抬起"。
  · `continuity.previousEndStateFacts`：把**上一段末镜**那段文字摘出来当硬事实（`acting` 与 `enrich` 都注入）；
    `acting.txt` / `enrich.txt` 加硬规则：**上一段已完成的动作本段不许重演，第 1 镜从结果状态开始写**。
- 验证（Blender 真跑，临时任务与临时 spec 事后已删）：躺姿白模静帧（人在台面上仰躺、朝向按 heading）；
  预演视频 48 帧抽帧同样是躺姿（修好前是"站在台面上、腿伸出画面"）。

### 34.21 重复表演＝事件表/剧本层的根问题；道具与角色不混；问题台账全局保存（用户 2026-10-23 定）
- 用户判断（对 `scr-36a0a4979d/events.md` 的复核）：**单集时长翻倍（480s vs 目标 240s）是最大问题，根因是"重复表演"**
  ——相邻段落把上一段已经发生的事又写一遍（段落 3 已记"看见台底下的她"，段落 4 的补充再写一遍）；
  "靠硬拦/压时长"不可取。语法问题（"她宗馨薇"）是小问题，模型能懂，**不修**。
- 修法（只改提示词，不加程序硬拦）：`script.events.txt` 新增
  · 第 9 条：**事件不许跨段重复**（一条事件只落一段；后一段只写从上一段结果继续的新信息；附自查问句）。
  · 第 10 条：时长按**实际事件量**估、全表加总贴合单集目标（±10%）；**先去掉重复再估时**，不许压数字凑时长；程序不硬拦。
  · `script.episode.txt` 第 9 条：**一场不重演上一场**（已完成动作只能写成结果状态）。加上 34.20 的 acting/enrich 规则，
    整条链（事件 → 剧本 → 表演 → 提示词）都只演一次。
- **角色/道具分类**（同一用户复核；2026-10-23 二次修正）：
  · "涉及角色"只放**人**；尸体、蒙白布的人形、器械、氛围物不算角色（否则下游当新角色建定妆图）。
  · **要不要单出图，不由"它是道具还是陈设"决定，而由"现有参考图里有没有"决定**（用户原话：
    「图中已经有了还要单出不是有毛病吗，但是图中没有，这肯定是要单独出的，比如那个推车，我就没给图，场景中也没有」）：
    - 图里已有（角色图里的义体手/面具、场景图里的台子/货架）→ **不再单出**，与图对齐；
    - 图里没有、戏里反复用且要保持同一外观（推车）→ **必须单出**；
    - 图里没有、只是固定建筑（墙/地面/灯板）→ dressing + "建议补场景图"（白底单品图贴不回场景）。
  · 事件阶段**拿不到参考图**，所以那一步只要求"列全、别把非人写成角色"，**不判出图**；
    判据落在 `props.content.txt`（它随轮拿到用户图 + 场景图，是有图可看的那一步）。
- **问题台账全局保存**：`logIssue` 除写任务内 `issues.ndjson` 外，**同时镜像**到 `data/_issues.ndjson`（带 `jobId`、时间）。
  任务删除是 `fs.rm`（不归档），此前模型写的改进意见会随之消失（job-c9aafe 实际发生）。
  全局台账以 `_` 开头，不是任务目录，删任务不会动它；`listGlobalIssues()` 可读。

### 34.22 用户图认领＝名字钥匙（不许按长相猜）；停下提醒覆盖所有"需要你"（用户 2026-10-23）
- 报障：「有些角色没有具体命名，之前偶然可以认出来就是要用的图，这次又没认出来，让我提供」。
  现场（job-d24963，实际是对的）：`壮硕身影 → aliases:["拆件工甲"] → 拆件工甲.png`；`高个子女人 → 拆件工乙`。
  也就是说**唯一可靠的依据是名字**，之前成功全靠模型"看长相猜"，换个任务就失效。
- 确定性口径（三层）：
  · **规则**（`roles.content.txt` / `conductor.txt`）：用户图的 `name` 是认领钥匙——原文只有描述性称法（"壮硕身影"）而图叫
    "拆件工甲" 时，**必须把图名写进该角色的 aliases**（＝显式声明"这张图是谁"）；**禁止按长相/身材猜**。
  · **程序硬校验**（`tools.js`，roles.json 落盘前）：`image.source==="user"` 的条目，其**角色名或别名**必须与图名
    **逐字相同或互相包含**（"宗馨薇-骨架义体" 含 "宗馨薇" 算过；短串 ≥2 字才允许包含匹配）。对不上 → **拒绝落盘**，
    报"要么写别名、要么别认领去问用户"。用现有正确数据回归过：0 误拒。
  · **未认领即问**（`userRefFacts.unclaimedUserCharFact`）：每轮给总控一条"用户人物图里还没有角色认领的"；
    有就必须用**一次** `ask_user` 问清（图名 + 本片里是谁/用不用），用户答完 `set_character` 把图名记进 aliases（跨任务复用）。
- **停下提醒**（客户端 `main.dart`）：以前只在"待确认卡 / 暂停 / 提问"时响；用户报「总控停下来没有任何声音」。
  现在 `stopReason.code ∈ {awaiting-confirm, awaiting-pause, awaiting-answer, awaiting-direction, crashed, stopped, escalated}`
  都响一次，键＝`code:jobId:stopReason.at`（同一次停下只响一次，重新跑再停会再响）。
  注意：Web 版要求页面先被点过（AudioContext 解锁），且**后台标签**会被浏览器限流，提醒可能延迟。

### 34.23 躺姿收成"尸体式"；空间尺度自检（用户 2026-10-23 二次报障）
- 躺姿：`Death01` 的末帧是"双手举过头顶/摊开"——用户判断视频模型会照抄这个姿势，要求"跟尸体似的"。
  `whitemodel._relax_arms`（含腿）在**冻结前**把上臂/前臂/手、大腿/小腿/脚按"肩→髋"方向摆直，
  不假设绑定轴向（用 `pb.matrix` 的目标朝向法）：双臂贴身体两侧、双腿伸直，再 `_freeze_pose` 烘成静态网格。
  实测（临时 spec + Blender 真渲，事后已删）：仰躺、双臂在身侧、腿部伸直，手不会举过头顶。
- **空间深度**（用户 2026-10-23，二次澄清）：**不是机位问题，是家具没数清 + 房间进深没按层数反推**。
  参考图里停尸床是 **横向 3 张 × 纵深 3 层（9 张）**；job-d24963 的 `inventory.json`（新提示词那一轮）数成 11 张
  （左4/右4/中3），`space.json` 建了 10 张、地面只有 **8×12m** → 与用户要的 3×3、更深的长厅不一致。
- 修法：
  · `previs.inventory.txt` 新增 `count` / `arrangement` 两个**必填**字段：成排成列的东西必须数（横几个、纵深几层），
    并在提示词里写明"停尸床是一排三列那种排列，上轮只写'各排成行'→ 白模少摆 → 房间变浅"的实测教训。
  · `previs.space.txt`：① 按清单 `count` **一个个建**（名字带方位后缀，或用 `preset:row/array` 铺满）；
    ② **进深按层数反推**＝`N ×(家具长 + 行距) + 前景 2m + 后景 2m`，不许"刚好放下当前几件"；③ 列间过道 ≥1.2m。
  · 程序对账（`reconcileInventory`）：新增 `short`（清单 N 个、白模 M 个 → 少摆告警）与
    `sparse`（成排家具沿纵深只铺了 <50% 的进深 → 纵深告警）；都用 LCS≥2 的名字匹配，成组 `preset` 不按个数算；
    只查"成排成列"的物件（`arrangement` 含 排/列/层），架/柜/墙/灯/散落物不查（防误报：货架 12 单元、120 条断肢）。
  · **数不清时以用户备注为准**：`sceneUserNote` 把素材备注（例「停尸床 3列×3层=9」）作为**硬事实**同时喂给
    `previs:inventory` 与 `previs:space`——模型按图会数成 11，备注是唯一确定性的口径。
  · `blenderLocal.spaceWarnings` 保留：机位在空间外 / 空间过小 / 普通盒子单轴>4m（轴写错）——作为补充兜底。

### 34.24 空间结构要"说给人听"；模型按面缩放；贴墙家具的朝向（用户 2026-10-23 三次报障）
用户原话：「空间拆解了，但是没有空间结构，比如长宽多少，内部东西是怎么排列的，而且我看那个货架都横着放了，
其实那个应该是那个停尸床一样方向排列的吧」＋「5 轮了，还是只有一个那个停尸床」。
- **空间结构摘要**（`blenderLocal.describeLayout`）：程序按 `space.json` 的 boxes 做**纯几何统计**——房间净尺寸
  （宽×进深×净高）、按"去掉方位后缀的名字"归组并给出**个数 / 长轴方向 / 纵深与横向位置**。它进两处：
  ① 白模人审卡的 `explain`（`【空间结构（程序按 space.json 统计）】` 区块）；② `run_previs_model` 的返回值 `layout`。
  复用分支（白模已存在、不重建）也要刷这一段：`raiseGate(..., refreshExplain:true)` **只更新卡的说明文字**，
  不改卡片状态与人的决定——否则"从全局场景库/上次产物复用"的场景永远不会把空间结构显示给人。
- **模型按面缩放**（`whitemodel._place_asset`，`fit=="ground"`）：以前只按高度等比缩放 → agent 写 1.8m 长的货架
  实际只得到 ~0.4m 的小柜子，"横着放/数量看着只有一个"都是这个根因。现在按 `[sizeX/bboxX, sizeY/bboxY, k]`
  分轴缩放，`size` 写的是哪个轴，渲出来就是哪个轴。躺/站的人物仍走等比（`fit=="height"`）。
- **贴墙家具的朝向**（`spaceWarnings` 新增）：有正面且带 `asset` 的家具（名字以 架/柜/箱 结尾）如果贴着某面墙，
  rotZ 必须让它**正面朝室内**（左墙 90、右墙 270、后墙 180、前墙 0）；程序按"最贴的那面墙的内法线"和
  `rotZ` 算正面方向求点积，不朝屋里就报一条并给出建议值（提示词 `previs.space.txt` 同步写明这条）。
- **"嵌在盒子里"的判据修正**（`buildSpec`）：以前只看"脚印落在盒子投影里、盒子高度在 0.15~0.9×身高之间"，
  完全没比竖向范围 → "躺在 0.8m 高的台面上"也被判成嵌进台里，agent 只能把承载面 z 抬到 1.0，人就**悬空 0.2m**
  （QC 实测"粉色躯体悬空漂浮"）。现在拿**人体竖向范围**（站：[承载面, 承载面+身高]；躺：[承载面, 承载面+0.45]）
  与盒子的 `[底, 顶]` 求交，站在台面上/躺在台面上都不再误报。
- **平板床别套带靠背的模型**：`bench`/`sofa`/`chair` 这类按尺寸拉伸后仍是"沙发状"，QC 会判"没有白布平床"；
  `previs.space.txt` 明确：停尸床/解剖台/手术床一律用**参数化盒子**（0.7~0.9 宽 × 2 长 × 0.6~0.8 高，白布配色）。

### 34.25 `size` 统一按世界尺寸；灯要真的照亮；同类尺寸一致性（用户 2026-10-23 四次报障）
用户原话：「灯并没有起到一个光源的效果」「停尸床也还是不一样大小，躺着人的那个明显更大」「货架之前有一版做对了，
应该竖着左右靠墙各一列，现在又变成横着的了」。
- **`size` 的口径统一为"世界坐标的米数"**（真根因）：agent 按人的直觉写「贴左墙的货架 0.5 宽 × 1.8 长 → `[0.5,1.8,2.4]`」，
  rotZ 只表达"正面朝哪"；但 Blender 是**先按 size 造体量、再绕 Z 转**，`rotZ:90/270` 会把 X/Y 换过来 →
  竖着写的货架渲出来是横的（agent 为此还试过把 size 倒过来写，越改越乱）。
  现在 `buildSpec` 按 `rotZ` 把 size **折成局部口径**再交给 Blender（`[y,x,z]`），转完刚好回到 agent 写的世界尺寸；
  `boxHalf`（AABB 判定）本来就是这个口径，两边因此一致。提示词同步写明"不要为了转向去倒着写 size"。
- **灯要真的发光**（`whitemodel._add_fixture_lights`）：以前 `emit` 只改材质自发光，EEVEE 没有间接光 →
  白模上看不出"哪儿被灯照到"。现在每个带 `emit` 的体量都在**底面下方**配一盏朝下的面光源（能量＝40×发光面积×强度，封顶 3000W），
  并把补光压暗（key ×0.5、sun ×0.6、环境 0.45），灯下才有亮斑；`row` 配方的灯盘本体也按 `emit` 自发光（冷白）。
- **`itemColor` 必须透传**：`row` 配方支持 `itemColor`，但 `buildSpec` 的参数白名单里漏了它 →
  agent 写的冷白/蓝灯盘被渲成一排"暖褐色木鼓"（QC 也判"灯是棕色扁圆盘"）。已补进白名单。
- **器械与白布床要分色**：不锈钢解剖台给金属灰 `[0.55,0.58,0.62]`、蒙白布的床给白 `[0.9,0.92,0.95]`——
  两者都刷白时，人一眼看过去会以为"躺着人的那张床比别人大"（其实是 1.2×2.4 的解剖台）。
- **同类尺寸一致性自检**（`spaceWarnings`）：按"去掉方位后缀"的名字归组，≥3 件且任一轴互差 >15% 就报一条
  （比的是世界尺寸；墙/地面/楼这类分段体量不参与）。
- **确认卡要带空间结构**（`conductor.gateOf`）：总控自己拼的 `previs_model` 卡说明以前会把流水线那份（含质检分与布局）**整个顶掉**，
  现在把 `result.layout` 与质检分接回卡上——否则"空间结构"只在工具返回值里，人看不到。

### 34.26 一律按"结构规则"修，不做场景特判（用户 2026-10-23 五次报障）
用户底线：「我需要的是在工作台中也可以复现的，前提是不能特指化」——所以这一轮只加**通用几何规则**，不在代码里写任何场景名：
- **阵列不能伸出它所在的家具**（`spaceWarnings`）：`preset:array` 的平面范围必须落在**重叠面积最大的那件实体家具**里（±0.15m），
  否则报"断肢超出货架范围"这类（实测：2.2m 长的断肢阵列挂在 1.8m 的货架单元上、还探到过道里）。
  只查 `array`——`row` 是"一整排灯/杆"，本来就跨很长，不在此列。
- **成排家具必须对齐**（`reconcileInventory.unaligned`）：清单写了"排/列/层"的物件，坐标要能落在**少数几个横向值 × 纵深值**
  上（±0.35m 算同一行/列）；件数 ≠ 列数×排数 → 报"排得不整齐"（实测：3 列床里中间那列整体偏了 1m）。
  散落物（脚边/随手/各处的桶）不查。
- **倒地动作的末帧是趴着的**（`whitemodel._roll_supine`）：`Death01` 末帧 = 俯卧，之前只收了手臂没翻身，
  人一直脸朝下。现在冻结姿态后沿**身体长轴**（水平包围盒更长的那根轴）翻 180° → 仰躺。
- **"躺的台"就是床**：用户在参考图里核对后明确"中央那张就是普通停尸床（白布、同尺寸），不是更大的不锈钢台"。
  这类判断以**用户备注为硬事实**（写进素材 `note`），并在 `space.json.skipped` 里留下理由 —— 程序不猜。
- **灯带要按排的方向铺光**（`_add_fixture_lights`）：`row` 的 `size[0]` 是"这一排的长度"（沿 `axis`），
  不是 X 向宽度；否则 12m 长的一排灯会变成一道横跨房间的 12m 光墙。

### 34.27 镜头表改成"整场排一次、按段派生"；景别跟随剧情（用户 2026-10-24 定）
用户原话：「这个镜头建议是整个场景的，而不是某一段的，这样是不是可以保证连续性，之后分段只需要取到对应段落的机位就可以了」；
同时否掉了"每段都要配齐景别"：「只有新场景第一段是建议全景/中远景看一下环境，后续段就没有必要了，跟随事件走就可以了」。

- **产物**：`scene3d/<场景>/shotplan.json`＝整场镜头计划（每套方案 `blocks[]` 按段分块；带 `signature` 指纹与 `at` 搭建时间）。
  `shots-<n>.json` 变成**派生表**：程序从拍板那套的对应块切出来，形状不变（`shots` / `blocking` / `name` / 宽高 / fps），
  预演视频、出片提示词、出片继续按段读，下游一行没改。
- **排法**：`run_previs_shots` 第一次调用就把**本场所有段**排完（每套方案一个独立会话，按段顺序逐块写；后一块拿前一块的 `endState`）；
  之后同场的段直接复用计划（指纹＝段 identity/句区间/时长 + 机位 + 站位；变了才重排，`replan:true` 可强制）。
- **不越轴/不重建空间**：整场判定（跨段也算）。只有**每一次进入空间的第一块**可以建立空间（同一场景被别的场景打断后再回来＝新的一次进入）；后续块直接从事件切入。
  "景别要有梯度／每段三档"这条已删除；机位库存仍要求全景/中景/近景各一台（那是"有哪些相机"，不是"每段都要用"）。
- **镜头不许跨段**：H3 是逐段独立生成，一块的镜头只覆盖本段句子；程序按 `segId` 派生，跨段镜头在这套结构里不可能出现。
- **时间戳语义**：`plan.at` 是"计划搭建时间"（复用时不改）；`cyclePrepare` 用它和本段 mp4 的 mtime 比，
  计划比视频新 → 自动重派生并重渲本段（再把提示词按预演重写），保证"上游一变、下游重出"。
- **按镜渲、按段拼（用户 2026-10-24 定）**：预演不再"一段一条"直接渲，而是**一镜一条 mp4**（`video/_clips/segN-shotNN.mp4`），
  同一场所有镜头 `--reuse-blend` 复用同一份 `.blend`，段＝该段几镜用 ffmpeg `-c copy` 拼成 `segN-<秒>s.mp4`。
  重抽一个镜头只重渲那一条；片段比 `plan.at` 新就直接复用。走位按镜裁剪（段内时间→镜内时间，端点用前后关键帧插值），
  镜边界上人物位置与整段渲一致；ffmpeg 不可用时如实回退整段渲（日志 `shot-clips-fallback`）。
- **谁在这一镜出现**：本段走位表里没有的角色整段隐藏；首次关键帧晚于本镜结束的角色本镜隐藏
  （`--hide-actors`，Blender 里连同子物体 `hide_render`）。**后段才出现的物件**用 `space.json` 的 `appearSegment`
  表达：比它早的段整段隐藏（`--hide-boxes`）。物件"被推动"仍不支持（只有出现在/消失）。
- **一段最多一个说话人（用户 2026-10-24 定）**：分段提示词把"第二个人开口就另起一段"写成硬要求（对白/画外音/内心独白都算）；
  程序在 `cyclePrepare` 的台词归属之后硬校验——一个段里出现 ≥2 个说话人就**不往下准备**，要求先定点拆段。
- **场景边界（留给下一轮）**：场景仍是按"地点"拆、每场一套独立白模与机位；同一栋连续空间里的不同房间（拆解间→走廊→仓库）
  目前各自独立建模，**没有共享门洞坐标**。跨房间的镜头计划仍是分开的，接场靠上一段末镜/Video 1 —— 这是已知缺口。

### 34.28 H3 改成"逐镜出片、按段拼接"；画布可单镜重抽（用户 2026-10-24 定）
用户原话：「预演完全可以一个场景内的所有预演都做完，但是实际 H3 出视频的时候，按照预演的一个镜头一个镜头的渲染……完全可以一整段拼起来，
但是这个在画布上面就要有单独某一个镜头重抽，或者修改提示词的入口了，如果不这样，某一段废片出来就整段全废」。

- **15 秒只是单次 H3 调用的限制，不是段长限制**：段＝若干镜头的拼接，可以超过 15 秒。
- **逐镜出片**（`lib/shotRender.js`）：读 `shots-<n>.json` 的镜表 → 每镜用**自己的提示词** + **自己的预演片段**（`_clips/segN-shotNN.mp4`）
  调一次 `runVideo`（`promptOverride / previsOverride / outputRel / durationOverride`，最小侵入复用原有模板/节点/参考图/质检），
  再按顺序 `-c copy` 拼成 `video.<tier>.mp4`。
- **按"生成片段"出片（2026-10-24 三次修正）**：H3 单条 **4–15 秒**、且会把内容铺满整个时长——所以**绝不生成后裁剪**（裁尾就丢剧情）。
  单镜允许很短（1 秒）；程序把**相邻镜头按顺序合成一条 4–15 秒片段**（`groupShots`），**每镜保留自己的机位/景别/台词**，
  由 H3 在一条片段里做内部切镜（`buildGroupPrompt`：把各镜的提示词段落拼成一条，镜间加时间码）——**不会**为了凑 4 秒把两个说话人塞进同一个机位。
  单镜上限仍是 15 秒（超了必须拆镜）。片段提示词落 `segments/<n>/shots/group-<g>.h3.txt`；片段成片落 `shots/group-<g>.<tier>.mp4`，
  按顺序拼成 `video.<tier>.mp4`（段可超过 15 秒）。画布按"组"列出（单镜组就是那一镜），重抽/改词都以组为单位。
- **逐镜提示词**（`lib/shotPrompts.js`）：主提示词 `prompt.h3.txt` 仍是唯一真源；按 `[Shot N]` 切出每镜一份
  `segments/<n>/shots/shot-<k>.h3.txt`（其余段落原样保留；把"本段共 N 个镜头"改成"本镜为单镜头"）。
  只在缺失/主提示词更新时重写，**不覆盖人改过的单镜词**。
- **单镜入口**：`GET /api/jobs/<id>/segments/<n>/shots`、`POST …/shots/<k>/render`（后台重抽该镜→自动重拼本段）、
  `PUT …/shots/<k>/prompt`（只改这一镜）。画布「草稿成片类」每段可展开镜头列表：单镜播放 / 重抽草稿·正片 / 改提示词。
- **声画**：每镜自带音轨直接拼（用户选）；镜头之间只靠预演片段衔接（不加上一镜末帧锚）。
- **失败不悄悄回退**：有镜表但逐镜出片失败时如实报失败（`shot-render-fail`），不回退整段——否则单镜重抽就失效了。
- **尾组不足 4 秒要就地收尾**（用户 2026-10-24 报障：最后一组 51 帧＝2.1 秒，连出两次都失败）：
  `groupShots` 在顺序合组后做一次收尾纠正——能并进前一组（合计 ≤15 秒）就并；并进去会超上限，就从前一组末尾挪一镜过来，
  让两组都落进 `[4,15]`。只改分组、不动任何镜头内容。
- **躺/趴用人形素模，且校正参数落盘**（用户 2026-10-24 报障"人是趴着的、手臂摊开" → 2026-10-25 报障"人形怎么是用方块做的"）：
  `blenderLocal` 对 `lie` 的角色**挂姿势库素模**（`POSE_LIBRARY` + `pose` + `lie:true`），姿态由 `whitemodel` 的
  **放倒 −90° →（按需）绕身体长轴纠偏 → 收臂/摆直腿 → 按竖向分布百分位贴面**这套校正保证；
  姿势库缺失（或没给躺姿名）才退回 `_add_person(lie=True)` 的参数化代理，并记一条 warning。
- **躺姿纠偏角的口径（2026-10-25 实测修正）**：T-pose 放倒 −90° 后**本来就是仰面**——所以
  `Lie_Supine` 的 `rollDeg`＝**0**、`Lie_Prone` 才用 **180**。早前那版 180° 是配合 Death01 倒地动作
  （末帧趴着）的补丁，动作换成 T-pose 后不改就会把仰面翻成趴着（用户报障「应该是躺着，实际是向下趴着」）。
- **躺姿校正档案（版本化，用户 2026-10-25：「调整后的数据你也没有保存啊」）**：
  那套校正的四个可调数——`rotX`（放倒角）、`rollDeg`（长轴纠偏角，0＝仰面/180＝趴面）、`relaxArms`+`sideOffset`（收臂与向外偏）、
  `contactPct`（贴面高度百分位）——不再散在脚本常量里，而是落进 **`data/pose_library/lie-fix.json`**（当前 `version: 2`）。
  每次渲白模 `blenderLocal` 传 `--lie-fix <该文件>`：**档案里有的姿势直接按档案摆**，缺条目才按默认口径推一次并**原子写回**（只写有变化的）；
  人可以直接改这个 JSON 微调，下次渲生效。口径改了就把 `whitemodel.LIE_FIX_VERSION` +1（旧档案条目作废重推）。
  `previs.json` 的 `lieFixes` 记录本次实际用的参数，`phase:"lie-fix-saved"` 记录写回了哪些姿势。
  注：改了白模几何后必须**重建 .blend**（`run_previs_model` 带 `rebuild:true`，或 `PREVIS_SPEC_VERSION` +1 自动判过期），否则会复用旧模型。
- **段时长与镜头表必须一致**（同一次报障的根因）：`shotRender.contextOf` 读 `shots-<n>.json` 的 `estSeconds`，
  与 `segments.json` 当前的 `estSeconds` 比对；不一致 → **拒绝出片**并提示"先重排镜头表（`run_previs_shots` 带 `replan:true`）"。
  不许拿按 10 秒排的镜头表去出 15 秒的片（H3 会把内容铺满新时长，节奏被拉长——这正是"直接顶到 15 秒上限"的观感来源）。
- **完整段表整表接收**（用户 2026-10-24 报障：总控日志显示反复"整表重切"，段表却始终只有 1 段）：
  切段步交回的新表若**自身首尾相接、且覆盖到原文最后一句**，就按"完整重切"**整表替换**（`segment-complete`），
  不再套用 `segment.maxNewPerCall`（默认 1）的截断；只有不完整的表才继续"一次收 N 段"。
- **说话人**：逐镜出片后，限制单位从"段"变成"**镜**"——同一段可以有多个说话人（分属不同镜），
  程序在台词归属之后按 `lines[].shot` 硬校验"同一镜里只有一个人说话"（没标镜号的句子不在这里猜）。

### 34.29 每个 agent 只做一件事：内容步与结构步分开（用户 2026-10-24 定）

用户原话：「扫一下现在每个 agent 负责的任务的复杂程度以及任务长度，还是要尽可能执行单一项目的任务，就和之前把内容、和结构化拆开一样」
「预演那个应该是拆分，而不是替换——应该是把现在的四轮任务拆分」。

按运行日志实测（job-8fab57 / a60d76 / 4943b5）：`previs:space` 单次平均 208s、最长 590s、30 次调用占总 LLM 时间一半以上，
且每轮都在同一份 JSON 里重写"体量 + 机位 + 站位"。据此拆成单职 agent（**原有轮次不变**，只把每轮里不属于它的活拿出去）：

| 原来 | 现在 | 职责（单一） | 产物 |
|---|---|---|---|
| `previs:space`（每轮都出体量+机位+站位） | `previs:space` | 只建体量 | `space.json` 的 `boxes/skipped/note` |
| 同上 | `previs:cameras`（新） | 只排机位 | `positions.json` 的 `cameras` |
| 同上 | `previs:slots`（新） | 只定站位 | `positions.json` 的 `slots` |
| `previs:shots`（镜头表+走位表） | `previs:shots` | 只排镜头 | `shotplan.json` 的 `shots` |
| 同上 | `previs:blocking`（新） | 只排走位 | 同一块的 `blocking`（程序合并） |
| `enrich`（六段正文+挑图） | `enrich:refs`（新） | 只挑参考图、定 `<Picture N>` 编号 | 图单（程序 `resolveRefs` 落 `refs.json`） |
| 同上 | `enrich` | 只写六段正文（按定稿图单编号） | `prompt.h3.txt` |
| `segment`（切段+全部标注） | `segment:cut`（新） | 只决定怎么切、每段多久、这段在演什么 | `content/segment.cut.md` |
| 同上 | `segment:annotate`（新） | 边界逐字照抄，只映射 scene/characters/mode/title/summary/estSeconds | `segments.json` |

口径：
- **体量按"属性"再拆三步**（用户 2026-10-25 定：以"空间里有什么 / 位置在哪 / 多大什么颜色"为三个独立拆分项）：
  ① `previs:inventory` = 有什么（看图列清单，已有）；
  ② `previs:space.layout` = 位置在哪（只出 `name/center/rotZ`，不出 size/color）；
  ③ `previs:space` = 多大什么颜色（只填 `size/color/preset/asset`，位置逐字沿用布局）。
  程序按结构合并：名字、`center.x/y`、`rotZ` 一律用布局步的值（尺寸步改不动位置）；尺寸步**少件＝拒收**、**多件＝丢弃并记日志**（"凭空加的墙"从结构上被挡住）。
  起因：一个 agent 同时管"摆哪 + 多大 + 颜色"时，补漏/改色会把已经摆对的位置改坏（实测：粗排两侧货架各一排 → 补漏变成从两边向中间延伸，还多砌一面墙）。
- **只跑 1 轮**（用户 2026-10-25 定）：`rounds` 默认 1，不再套"粗排/补漏/精修"阶段指令；三步各自带职责。
  多轮仍可显式传 `rounds`（1–8）。
- **机位分两种，别混**（用户 2026-10-25 定）：
  · **检查机位**（`previs:cameras`，`positions.json` 的 `cameras`）：只用于渲白模给人看/给复核对照参考图，**不是拍摄机位**；
    第一台固定 `cam-ref`，按参考图透视/高度/焦距反推，用来**同视点**比对；其余只补"整间全景 + 主表演位中景"。
  · **拍摄机位**（`previs:shots` 的每一镜）：**每一镜自带 `cameraDef {pos, lookAt, lens}`**，按这一段的拍摄内容当场决定，
    **不从固定池里挑**；轴线连续、必须在空间内且不被挡。渲这一镜时由 `previsvideo.py` 在 Blender 里**现建这台相机**
    （`_ensure_shot_camera`），一镜一个 Blender 进程，同名覆盖安全。
  分镜评审的硬伤也改成"机位不成立"（缺 cameraDef/在空间外/被挡/lookAt 落空），不再检查"机位名在不在表里"。
- **预演的单位是"整个场景"，H3 才是"按镜/按段"**（用户 2026-10-25 定）：
  `runPrevisShots` 渲完各段镜头片段后，按「段序 → 段内镜序」再拼一条 **`scene3d/<key>/video/scene-previs.mp4`**（整场一条）；
  缺段时如实标注缺哪几段。H3 出片仍按镜取片段（每镜一条），两条链路互不替代。
- **看护（轮询唤醒）**（用户 2026-10-25 定）：`startConductorAsync` 在磁盘写 `running.json` 标记（完成/失败时删），
  服务每 60 秒扫一遍 `data/job-*`：**只有带这个标记的任务**（＝上次进程跑到一半被打断）才会被自动 `resumeJob`。
  不叫醒：正在跑 / 已暂停（用户或总控自暂停）/ 有 pending 确认卡 / 有 running 的后台任务 /
  最后一条日志距今 <3 分钟 / 停超过 6 小时（旧任务不复活）/ 最后一条已是收尾状态。
  同任务 10 分钟冷却；**一次只叫一个**（按最后活动时间最老的先叫），避免同时压 LLM/算力。
  为什么需要：服务重启或进程被杀会把任务留在半截（没有报错、没有确认卡、也没在跑的任务），以前只能靠人手点「继续」。
  日志记 `job/watchdog-resume`（客户端显示"看护唤醒"）。
- **总控自己停下等任务 → 任务结束自动叫醒**（用户 2026-10-25 定：不能总控主动停了就没人管）：
  总控 `pause:true` 且**当时有后台任务在跑**时，`pause.json` 记 `waitingOn:"tasks"`；
  `background.startTask` 结束（成功/失败）触发 `onTaskDone` → server 清掉这种暂停并 `resumeJob`（日志 `job/task-done-wake`）。
  用户按的暂停、停下讨论的暂停、有 pending 确认卡 → 一律不越权。重启后这种暂停也由看护接管（不要求 `running.json`）。
- **程序只做搬运与结构校验**：各步产物形状不变，合并/解析/校验仍在原处（`previsSpace.js` / `previsShots.js` / `enrich.js` / `tools.js`）。
- **白模可见性口径（用户 2026-10-25 报障）**：
  · **检查机位必须看全整间**：程序按已建体量的包围盒补一台 `cam-over`（入口左角、贴顶棚、16mm 广角俯看），
    agent 的机位照旧由模型定；这样"3 排停尸床只看到 1 排"这类问题在图上直接可查。
  · **躺/趴的人用人形素模**（姿势库 + `lie:true` + 仰面校正），只有姿势库缺失时才退回参数化方块代理，并记 warning。
  · `previs.json` 带 `specVersion`（当前 2）：版本变了旧白模自动重建，不用人记得点"重建"。
- **每轮就地自检（用户 2026-10-24 定；2026-10-25 降档）**：每个方向排完 → 程序**立刻渲本轮白模** → 把「参考图 + 本轮渲染图 + 当前规格」
  交回**同方向的复核 agent**（`previs:space.review` / `previs:cameras.review` / `previs:slots.review`）。
  **由模型自己判定需不需要第二轮**（`needFix`）——不需要就 `pass`（不再多渲）；需要就当场改、程序立刻再渲一次。
  **口径（用户 2026-10-25 最终定稿）**：**看图自检只做最后一轮**——体量 / 机位 / 站位三个方向各复核一次；
  模型说 `needFix:false` 就直接 pass，说需要改就当场改、程序重渲一次，**改完就地放行**（不回头再审一轮）。
  中间轮不复核（体量还在动，靠"下一轮能看到本轮渲染图"兜底）。
  实测 job-808a21：单场景预演 2h21m，其中体量复核 30min + 机位/站位复核 20min——原来"每轮都复核"是把 20 分钟拉到 2 小时的主因。
  为什么不让程序"逐字段比对"判 pass：用户明确——两次写法不可能完全一致，判"要不要第二轮"是内容判断，归模型。
- 客户端 `names.dart` 同步登记新 agent 中文名（预演机位/预演站位/预演走位/体量复核/机位复核/站位复核/选参考图/分段·切段/分段·标注）。

### 34.30 段质检拆"判断 + 改词"（用户 2026-10-24 定）

- 判断步（`qc:segment`）**只出 `problems`**（`target/section/index/field/problem/needs`），不出 `fixes`（`SEGMENT_REVIEW_ONLY` 追加在材料末尾）。
- 改词步（`qc:segment.fix`，system＝`prompts/qc/segment.fix.txt`）**只按问题清单改**：不重审、不新增问题、只输出 `fixes`；
  `target:"section"` 必须给整节完整正文，`target:"refs"` 给 index+field+value，`target:"segment"` 只允许 `mode`。
- 改词步拿不到可用修正 → 把 `problems` **如实升级**给总控（`reason:"改词步没有产出可用修正"`），不再出现"判没问题、一处没改"的空转。

















## 35. 机位"对着裆部拍"：把头的位置变成可照抄的事实（用户 2026-10-25 报障）

**症状**：躺姿角色的特写渲出来正对躯干/胯；补了"头顶坐标"之后仍出现 `lookAt` 悬在头顶上方（z=1.45/2.2），
以及"脚侧平视"只拍到后脑勺。

**根因**（三层，都在"事实没给够"，不是模型不会挑镜头）：
1. `slot.pos` 是**身体中心**（白模按它对齐台面），脸在长轴一端；
2. 坐标轴没写明——模型把 z 当进深、或自己算高度加减；
3. 评审只看得到 `pos/lookAt` 数字，算不出"这一镜到底对着什么"。

**改法（程序只给事实；"对着什么"仍由分镜师/评审判，不写特化逻辑）**：
- `buildHeadFacts`：按 `pos + heading + 姿态 + 身长` 算头顶坐标（躺姿 `z = pos.z + 0.25`、沿 heading 偏 `L/2`）。
- 分镜材料新增【坐标轴口径】（x 横 / y 进深 / **z 高度**）与【可照抄的机位模板】：
  正上方拍脸、斜上方 45° 拍脸两行**可直接粘的 cameraDef**，并写明 `lookAt` 逐字用头顶坐标、俯角 <25° 只看得到头顶。
- 评审材料每镜追加一行【几何】（`aimFact`，纯几何）：距指向点、那里画幅多宽、指向点离谁的头多远、看向头顶的俯角；
  评审硬伤 11 据此判"拍到躯干 / 空气 / 后脑勺"。
- `replan:true` 重排后**不再沿用旧 `picked` 序号**（重排出来的是另一批方案，沿用序号会出现"评审推荐第 1 套、却仍按第 2 套渲"）。

**实测**（job-071402，19:24 重渲）：第 1 段两镜都落在头顶（24mm 俯看 + 50mm 正上方近景）；
第 2 段三镜＝正上方睁眼近景 / 仰拍灯板 / 对半空水滴。

## 36. 执行链逻辑错误清算：校错档、旧快照配新 mtime、依赖链缺镜头表、无互斥、卡不失效（用户 2026-10-25）

用户原话：「程序执行上有没有逻辑错误，也是需要查的」。逐条查实并修（**只判结构与指纹，不改内容判断**）：

1. **草稿质检看的是旧正片**（最严重，当日 20:06 复现）
   - 现象：`qc:video args.tier=draft` → `frames-extract tier=final, fromVideo=segments/1/video.final.mp4`（18:04 那版）→ pass → 卡片写「成片自检：pass」。新草稿一次没被看。
   - 根因：[continuity.js](file:///e:/autoxiaoshuo/v2/lib/continuity.js) 的 `extractProcessFrames` 按"正片存在与否"挑源，忽略调用方点的档。
   - 修法：点名档优先；该档没有才回退，并返回 `tierFallback`；`qcVideo` 透传 `tier` 且材料里明说"结论只对实际校的那档有效"；
     [cycle.js](file:///e:/autoxiaoshuo/v2/lib/cycle.js) 加闸门——**校的档 ≠ 刚出的档 → 不建卡**。

2. **旧快照配新 mtime**（"改不动"的机制）
   - 现象：写提示词要跑 4 个 agent（几分钟），中途镜头表被重排 → 旧内容落盘、mtime 是新的 → 之后所有过期判断都认为它最新。
   - 修法：`runPrevisVideoPrompt` 读镜头表时记指纹（`state.js` 的 `fileFingerprint`＝mtime+字节数），**落盘前**再比一次，不一致就作废不落盘（`abort-stale-snapshot`）。
     `ensureShotClips` 同样：渲每条片段前后都比镜头表 mtime，变了整批作废、不写渲染口径版本。

3. **依赖链缺"镜头表"这一环**
   - 修法：`segmentStaleness` 改成 **镜头表 → 预演视频 → 提示词 → 草稿 → 正片**，并给 `stalePromptBy`（shots / previs）；
     `cyclePrepare` 的"计划/镜头表 vs 视频""镜头表/视频 vs 提示词"两处都按 `max(...)` 比；`cycleRender` 出片前硬拦"提示词比上游旧"。

4. **没有互斥**（总控 / 单步 / 脚本能同时写同一段）
   - 修法：新增 [stepLock.js](file:///e:/autoxiaoshuo/v2/lib/stepLock.js)（进程内 Map + `locks/<key>.json` 记 pid，死进程残留锁可接管）；
     三个重入口加锁：`runMedia`（同段同档出片）、`runPrevisShotsTool`、`runPrevisPromptTool`。撞上**如实拒绝**，不排队。

5. **卡不随上游失效**
   - 修法：卡的产物指纹从"只比字节数"改成 **(mtime, 字节数)**（`atMs`），新建卡也记指纹；
     `listGates` 只读标注 `artifactStale / stalePaths / changedSinceCard`（**不写回**文件——读改写走新增的 `readGatesRaw`），
     `cycleState.pendingGates` 带 `artifactStale`，总控事实里明说"这张卡的产物在卡片之后又被重出过"。

自测：锁与卡 13/13、依赖链与出片拦截 7/7；既有套件 `verify_gates` 51/51、`verify_state_write_race` 8/8、`verify_shots` 全通过、
`verify_previs_schema` 18/18、`verify_previs` 13/13。

## 37. 三个口径落地：视锥盘点、参考图当锚、关键帧由模型挑（用户 2026-10-25）

1. **视锥盘点（前置、只做一轮）**：[previsFrustum.js](file:///e:/autoxiaoshuo/v2/lib/previsFrustum.js)
   - 输入：`cameraDef{pos,lookAt,lens}` + `space.json` 的 boxes（全尺寸、含 rotZ）；传感器水平 36mm，画幅比按 608×352。
   - 输出：`[{name,count,pct}]`——**按名字前缀归组**（`停尸床/停尸台-左中` 与 `…-右前` → `停尸床/停尸台×6`），
     因为"这一镜能看见几张台/几排货架"才是人要读的；只判几何，不做遮挡与内容判断。
   - 落点：`deriveSegmentManifest` 派生镜头表时算一次，写进 `shots-<n>.json` 的 `shot.visible`（**空数组＝算过且确实没有；字段缺失＝没盘点**）；
     写提示词的【必须照抄的机位句】下面多一行「这一镜几何上能看见的体量」；确认包里多一节「每镜几何上能看见的体量（用你给的参考图建的模型算的）」。
   - 实测（job-071402）：正上方 50mm 特写只看到「地面 + 1 张台」，24mm 全景看到「停尸床×8」——正是"文字写三排、画面只有一排"的量化证据。

2. **事实锚点改用"用户给的参考图"，不用小说原文**：背景/体量的权威是 `space.json`（由参考图建模）与参考图表；
   提示词只能写【这一镜几何上能看见的体量】里出现的东西，清单里没有＝这一镜的机位交代不了它 → 该补镜头，**不许靠加文字硬塞**。
   （不建"从 story.txt 抽事实条目"的第二权威——那会跟剧本化正文互相拉扯。）

3. **关键帧由模型从 1fps 帧里挑，不取中值**：`prompts/qc/video.txt` 新增第 16 条与输出字段 `keyFrames:[{frame,why}]`；
   `qcVideo.saveKeyFrames` 只做结构校验（序号必须在给定的帧里、去重、最多 3 张）并复制到 `segments/<n>/keys/k_<序号>.png` + `keys.json`。
   模型没挑就**如实为空**，程序不按"时间正中"补一张。

## 38. 人工意见从**源头**落地：改剧本 + 只让受影响的下游重做（用户 2026-10-25）

**问题（实障 job-071402，连续 5 轮停滞）**：用户拍板"水珠不许写成拉长"，而 `story.txt` 第 16 句原文就是
「照见那滴水在半空里拉长」。enrich / qc / 分镜师每轮都**照材料写**，写完被锁定拦下 → 再改 → 又被拦。
执行端没有"不听话"，是**材料里就那么写**；只在执行端加硬拦，只会把任务卡死。

1. **改剧本是唯一入口**：[sourceEdit.js](file:///e:/autoxiaoshuo/v2/lib/sourceEdit.js) 的 `rewrite_story`（工具）/`read_story_units`（看编号）。
   - 句编号＝分段用的 `startUnit/endUnit`（切分唯一实现：[sentences.js](file:///e:/autoxiaoshuo/v2/lib/sentences.js) 的 `splitSentenceSpans`，同时给偏移量）。
   - 程序只做结构：只允许**同句替换**（`after` 必须仍是一句、不能换行、不能把句子切多 → 句数一变分段就漂，直接拒绝）；
     新句**不许含锁定禁词**；原句里"必须保持"的词不许丢；改前备份到 `backups/story-edits/<时间戳>/<job>/story.txt`。
   - **改成什么由 agent/总控给**（提示词 `prompts/conductor.txt` 已改：先 `read_story_units` 查源头 → 原文有冲突就先 `rewrite_story`）。

2. **只让受影响的下游重做**：写 `segments/<n>/source-stale.json`，n＝**句区间覆盖被改句子的段**（别的段不动）。依赖链各处都把它当上游：
   - [cycle.js](file:///e:/autoxiaoshuo/v2/lib/cycle.js) `segmentStaleness`：`stalePromptBy="source"`；`cycleState` 的"下一步"会先回 `prepare`；
     出片前 `precheck` 同样硬拦（不能拿旧提示词出片）。
   - 准备段：`acting.md` 比标记旧 → 重做表演；预演视频比标记旧 → 重排/重渲；提示词比标记旧 → 按新原文重写；草稿/正片依次重出。
   - [previsShots.js](file:///e:/autoxiaoshuo/v2/lib/previsShots.js)：整场镜头计划比标记旧 → `planFresh=false`，整场重排
     （镜头表的 `why`/`endState` 是从原文抄的，复用会把旧描写又带进提示词）。

3. **锁定降级为兜底，不再是主手段**：
   - 写盘统一硬护栏（[agentTools.js](file:///e:/autoxiaoshuo/v2/lib/agentTools.js) `writeFileTool`）：受锁定的产物（段落提示词/参考图清单/三张表）
     出现禁词、或"必须保持"的词被改没 → 拒绝落盘并提示"若原材料里就这么写，应让总控 `rewrite_story` 改源头"。
   - 质检侧：`qc:video` 补上锁定事实注入 + 结论过滤（[qcVideo.js](file:///e:/autoxiaoshuo/v2/lib/qcVideo.js)），
     `previs:shots`/`previs:qc` 也注入锁定；`qc:segment` 的就地修正加"保留口径"校验（`checkRequiredPreserved`）。
   - 结果：正常路径下源头已经没有旧写法，护栏不会触发；护栏只在"有人绕过源头硬写"时兜底，不制造停滞。

**实测（job-071402）**：第 16 句改为「照见一颗完整的水珠在半空里往下落」→ 句数仍 147、全文无 `拉长/水线/成线`；
受影响段仅第 2 段（`stalePromptBy=source`）；第 1 段不受影响（只按自身提示词新→草稿旧重出）。

## 39. 台词越界 + 自动通过被当成"人确认锁"（用户 2026-10-26 报障）

**实障（job-071402，凌晨 03:01→03:14）**：
1. 01:01 分段整表重切 2 段 → 3 段，第 18 句「这是哪儿？」独立成第 3 段（日志有 `structure-drift`，但只报不拦）。
2. 03:01 `qc:segment` 就地改第 2 段时，把**属于第 3 段**的 `<d>这是哪儿？</d>` 写进了第 2 段
   （第 2 段句区间 14–16 里没有这句）。此后两段都会念同一句。
3. 03:14 总控发现，想删；但第 2 段的准备卡是**夜间自动通过**（`gates.autoApprove`）的，
   程序把它当成"人已确认"→ 产物锁死 → agent 改不动 → 只能 `ask_user` 停下来问人（夜间自动测试因此断掉）。

**修法（都是结构校验，不判内容）**：
1. **台词归属护栏**：[segmentIdentity.js](file:///e:/autoxiaoshuo/v2/lib/segmentIdentity.js) `dialogueScopeIssues / assertDialogueScope`。
   口径：`dialogue.json` 是台词归属的唯一权威；提示词里的 `<d>` 只能来自**本段** lines；
   只属于别的段 → 越界（报"属于第几段"）；哪段都没有 → 原文本里没这句；本段 `drop:true` 的也不许写。
   落点四处（都在写盘前硬拦）：[agentTools.js](file:///e:/autoxiaoshuo/v2/lib/agentTools.js) `write_file`、
   [qc.js](file:///e:/autoxiaoshuo/v2/lib/qc.js) `applySegmentFixes`、[enrich.js](file:///e:/autoxiaoshuo/v2/lib/enrich.js)、
   [previsVideo.js](file:///e:/autoxiaoshuo/v2/lib/previsVideo.js)。
2. **自动通过 ≠ 人确认**：[segmentLock.js](file:///e:/autoxiaoshuo/v2/lib/segmentLock.js) 只把 `by !== "auto"` 的 approved 当锁。
   夜间全自动测试自动通过的卡不锁产物，agent 可以继续自改；只有真人点过"通过"才锁（解锁仍是"要求改/驳回"）。
3. **数据修复**：删掉第 2 段提示词里那句越界台词与连带描述（「开口说话」、soundscape 里的人声），
   重写 `_sig.json`；改前备份在 `backups/story-edits/<时间戳>/job-071402/segments/2/prompt.h3.txt`；
   第 3 段照原文保留这句。

**判断口径（给以后）**：分段整表重切只报 `structure-drift` 不拦，是既有口径；真正危险的是"重切后下游按旧归属写内容"，
所以护栏必须放在**每个写盘点**（台词/身份/区间三类都要查），而不是只依赖重切时的提示。

## 40. 根因修复：段结构版本化 + 台词归属程序化 + 禁止整表重洗（用户 2026-10-26「要去解决根本问题」）

第 39 节是"把这一次改对"（删台词、加护栏）。真正的根是：**`segments.json` 是整条流水线的主键，但没有任何机制让下游知道"主键变了"**。
所以这次的修法不是再加一个校验，而是把三件结构事收进唯一入口：

1. **段结构唯一落盘口**：[segmentStructure.js](file:///e:/autoxiaoshuo/v2/lib/segmentStructure.js) `commitSegments`
   - 所有写段结构的通道（分段 agent 落盘 [tools.js](file:///e:/autoxiaoshuo/v2/lib/tools.js)、`restructure_segments`、
     `patch_segment_bounds`、`patch_segment_field`）统一走它。
   - 它比对旧新：**只有区间真的变了/新增的段**才写 `segments/<n>/_bounds.json`，并作废该段 `_sig.json`。
   - 下游（[cycle.js](file:///e:/autoxiaoshuo/v2/lib/cycle.js) `segmentStaleness`、`acting`、预演/提示词上游判断、
     [previsShots.js](file:///e:/autoxiaoshuo/v2/lib/previsShots.js) 计划失效）统一把 `_bounds.json` 当上游 →
     **结构一变，受影响段的表演/镜头/提示词/草稿/正片自动判旧**，同场没变的段不受牵连。
   - 效果：不再需要"每个工具各自补一句校验"；漏掉某一处也不会出现"结构变了、下游不知道"。

2. **台词归属程序化**：[dialogueOwners.js](file:///e:/autoxiaoshuo/v2/lib/dialogueOwners.js) `reconcileDialogueOwners`
   - 归属不再是"模型出一版就冻住"：准备每段前按**当前段边界**对账（台词能在原文唯一定位 → 归属=包含该句的段）。
   - 只搬位置，台词文本/说话人/是否念/镜号原样；落在未切出的句子上就不动（等切出来再对）。
   - 这样"台词挂错段"在结构上不成立，第 39 节的越界护栏退化为最后一道兜底。

3. **禁止整表重洗已有段**：`guardSegmentsRewrite`
   - 已有产物（prompt / 草稿 / 正片）的段，若分段 agent 交回的新表改了它的句区间或删了它 → **整批拒收**，
     提示走 `patch_segment_bounds` / `restructure_segments`（后者本来就有成本确认）。
   - 懒分段（新增段）照常允许；`patch_segment_field`/时长这类不动区间的改动不受影响。
   - 实测：对 job-071402 当前段表，把第 2 段改成 14–18 / 删掉第 3 段，都被拒并给出定点通道。

4. **夜间无人值守口径**：[conductor.txt](file:///e:/autoxiaoshuo/v2/prompts/conductor.txt) 新增——
   结构性问题（归属/越界/边界/段身份/镜头表与提示词不一致）**直接修、不许 ask_user**；只有内容取舍才问人。

## 41. 并发到底在等谁：准备队列按"下一段优先"，逐镜渲预演改成有限并发（用户 2026-10-26）

用户问的两件事：① 现在的并发是不是**以"下一段要用的东西"为优先级**；② 3D 建模/预演那一段能不能多开几条。

1. **准备队列的优先级＝离 focus 越近越先**：[prepQueue.js](file:///e:/autoxiaoshuo/v2/lib/prepQueue.js)
   - `enqueuePrepare(jobId, segments, { focus })`：排序键是 `|段号 − focus|`（同距离按段号），**不再把优先级写死在入队那一刻**。
   - 关键修法：`focus` 存在队列状态里，**后来的入队会刷新它并重排队里已有的项**——
     总控推进到第 N+1 段时，原本排在后面的第 N+1 段立刻升到最前（实测：focus=3 时 running 3/2/4、waiting 1/5；改成 focus=5 后 waiting 变 5/1/9）。
   - 并发仍是 3 路（4 路推理端 = 总控 1 + 准备 3）；队列本身只做调度，不做内容判断。

2. **逐镜渲预演可以并行，但上限要卡**：[previsClips.js](file:///e:/autoxiaoshuo/v2/lib/previsClips.js)
   - 一镜＝一个 Blender 进程、互相不依赖 → 用**进程级闸门** `withRenderSlot` 限并发，上限 `settings.previs.renderConcurrency`（默认 **2**）。
   - 实测（job-071402「停尸间·不锈钢台」第 1 段 3 镜，608×352）：**串行 15.0s → 并发 2 是 11.0s（1.36×）；
     并发 3 反而 23.5s**——EEVEE 三条一起抢 GPU 会互相拖，默认 2 是这台机器上的甜点，别再往上加。
   - 失败/计划中途变更：整批片段作废（删掉本次新渲的），**不写渲染口径版本**，不留"新旧混着"的片段。

3. **并发带来的共享路径冲突，全部按"运行名"拆开**：[previs-video.mjs](file:///e:/autoxiaoshuo/v2/tools/previs-video.mjs)
   - 镜头表副本 `video/_shots.json` → `video/_shots-<运行名>.json`（渲完即删）；`_raw` → `_raw/<运行名>/`。否则两条并发会互相覆盖镜头表、清掉对方的帧。
   - 白模 `.blend` 一场只建一次 → 加**锁文件** `*.blend.lock`：谁抢到谁建，其余等它就绪（锁超龄 20 分钟当残留清掉；进程退出时同步删锁）。
   - 因此 [shotPlanFacts.js](file:///e:/autoxiaoshuo/v2/lib/shotPlanFacts.js) 删掉了"回退读 `video/_shots.json`"那一条：
     该文件现在每份只含一镜，当整段镜头表用会误导（没有 `shots-<段>.json` 就如实返回"没有"）。

## 42. 集数与时长反过来由程序算：两条链都不再问用户（用户 2026-10-26「这明显是本末倒置」）

1. **主流水线（分段 → 出片）**：[duration.js](file:///e:/autoxiaoshuo/v2/lib/duration.js)
   - 段时长＝事件量：`台词字数 / 2.2 + 动作句 × 1.5 + 换场建立 2s`，夹在 4–60 秒；
   - 集数＝按 180 秒累计切：`episodePlan()` 产出 `segments.json.episodes`，事实文本每轮报"共 N 集"；
   - **只有**段上带 `estSecondsManual:true`（用户亲手定的）才尊重人的数字，其余一律自动；
   - 结构变了也只重算**结构真的变了的那几段**（见 §40），不让全表时长抖动把已排好的镜头/提示词顶旧。

2. **剧本化（小说 → 逐集剧本）**：集数由**骨架那一步**定（用户 2026-10-26 选的，比纯公式更贴"由内容定"）
   - 创建时**不排集**：`episodes = 0`（待定），`autoPlan` 的结果只落 `input.estimatedEpisodes`，界面显示"集数待定（骨架那步定）"，
     不再先摆 N 个空集卡片（用户 2026-10-26 二次纠正：「这不还是显示的这个」）；
   - 老项目（初估就建了 N 个空集、骨架还没确认、也没有集产物）**读到即迁移**：`episodes=0` + `items=[]` + `estimatedEpisodes=N`；
   - 骨架提示词（[script.skeleton.txt](file:///e:/autoxiaoshuo/v2/prompts/agents/script.skeleton.txt)）改成"**集数由你定**，按事件量/节奏，调整要写理由"，输出必须自带 `本片集数：N` + 分集表 N 行；
   - 程序只做结构校验与重建：`parseSkeletonEpisodes` 核对「N ＝ 表格行数 ＝ 集号 1..N」，对不上这一步**如实失败**（不替它编集数）；
     通过后 `syncFromSkeleton` 按 N 重建 episode 条目（已产出的集原样保留，要减集只如实标注、不硬删），`input.episodesSource = skeleton`；
   - 之后的策略/逐集拿到的是"已定稿 N 集"（硬约束）；人显式给了集数才算 `episodesSource = user`（当场建 N 个集）。
   - 客户端：新建对话框不再有集数/时长输入；标题下显示"集数待定/骨架定稿"与**集数依据**（[script_lab.dart](file:///e:/autoxiaoshuo/v2/client/lib/widgets/script_lab.dart)、[api.dart](file:///e:/autoxiaoshuo/v2/client/lib/api.dart)）。

## 43. 「暂停/取消」必须停住后台链路（用户 2026-10-26 报障「这个按钮我停不掉」）

实测日志（job-071402）：用户连点 4 次取消（22:12 / 22:18 / 22:19 / 22:24），每次日志都写"已发出中断信号"，
但**取消之后仍在发 LLM 请求**，而且看护 3 分钟后又把任务自动续跑了。根因不是按钮坏了，是**停的范围不对**：

1. **取消/暂停只作用在"总控那一轮"**：`AbortController` 只能掐断总控循环，而真正在干活的是
   **后台准备队列**（3 路 `cyclePrepare`：分段→表演→细化→质检→预演），这条链里**一个暂停检查都没有**；
2. **取消不落盘**：`/cancel` 以前不写任何状态，看护（每 60 秒扫"停住的任务"）看到"没暂停"就又续跑了。

修法（都只做结构，不判内容）：

- **一个任务级停止信号**：[jobCancel.js](file:///e:/autoxiaoshuo/v2/lib/jobCancel.js)
  ——每个任务一个 `AbortController`；`jobSignal(jobId)` 是全链路共用的那一个：
  `askAgent` 没显式给 signal 时**默认**拿它（在途 LLM 请求立刻断开，`llm.js` 用 signal.destroy 中断 socket）；
  `stepRunner` 的 ctx、`media.runImage/runVideo` 的出图/出片也都挂它（`comfy.waitForHistory` 见 abort 会
  按队列状态 **delete / interrupt** 远端 promptId）；`runChild` 把 Blender/node 预演/ffmpeg 登记进去，取消时用
  `taskkill /PID <pid> /T /F` **杀进程树**（Blender 是 node 的孙进程）。
- **取消 vs 暂停是两个概念**（用户 2026-10-26 明确）：
  - **暂停**＝停在边界等你说：只落 `pause.json {by:"user"}` + 清准备队列，**不打断**在跑的图/片；
  - **取消**＝立刻停：`cancelJobScope`（信号 abort + 杀子进程）＋ 落 `{by:"cancel"}` ＋ 清队列 ＋ abort 总控那一轮；
    取消后看护不再续跑，点确认卡也会被拒（必须先点「继续」）。「继续」＝`resetJobCancel` 换一个新 controller。
- **准备链的步骤边界**：[cycle.js](file:///e:/autoxiaoshuo/v2/lib/cycle.js) `cyclePrepare` 里 `stopHere()`（暂停/取消都读）
- **准备队列**：[prepQueue.js](file:///e:/autoxiaoshuo/v2/lib/prepQueue.js) `stopQueue()` + `pump`/`enqueuePrepare` 双检
- **出片**：`cycleRender` 在暂停/取消时**拒绝提交新的**。
- **总控自暂停（by=conductor）不算"要停后台准备"**——那通常是它在等后台任务/等人，流水线该继续跑。

## 44. 通宵任务慢在哪：96% 的 token 花在"思考"上（用户 2026-10-27「效率还是慢」）

以 job-80e440（10-26 23:33 → 10-27 06:16，6 小时 43 分，4788 字原文）的日志实测：

| 指标 | 实测 |
|---|---|
| LLM 回合 | 241 次，累计 **1127 分钟**（平均 4.7 分/次，最长 **42.8 分**） |
| 并发 | 峰值 4（`llm.maxConcurrency`），有效并行 ≈2.8 路 |
| 完成 token | 1,286,581，综合 **19 tok/s**（单次 4–9 tok/s） |
| 思考 vs 正文 | enrich 9 次：思考 **249,128 字** / 正文约 1.3 万字；qc:segment 10 次：思考 281,814 字 |
| 出片（GPU） | `media:video` 合计约 41 分钟（3 次）——GPU 大部分时间在等 |
| 结果 | 5 个段准备完（重复准备不计），约 45 分钟/段 |

结论：**每次调用的输出里 ~96% 是思考**——这是 MoE 模型正常的推理成本，**不能靠关掉它换速度**（用户 2026-10-27 明确：
不开思考和傻子差不多）。能压的是**重复劳动**（同一份材料反复质检/重排）、**没喂满的并发**和**输入体积**。

修法（用户 2026-10-27 纠正后定稿：**不许用关思考换速度**，思考预算恢复到 ~1 万 token）：

1. **思考默认开**，只把"纯机械"的 agent 放进黑名单 `llm.noThinkingAgents`（支持 `前缀*`），默认只有 `summarize`（会话压缩）。
   白名单 `llm.thinkingAgents` 保留为可选开关（非空才生效），平时不要用——MoE 模型不开思考会明显变傻。
2. **同一份材料不重复质检**：[cycle.js](file:///e:/autoxiaoshuo/v2/lib/cycle.js) 在 ④ 质检前比结构指纹
   （prompt / refs / dialogue.json / segments.json / shots-<n>.json / _bounds.json 的 mtime+size）；
   与上次 `pass|fixed` 时逐项一致 → `qc-reuse`，不重复调用（实测通宵任务 qc:segment 被调 10 次 / 199 分钟，里面有大量"材料没变的复查"）。
3. **思考预算**：`thinkingBudgetTokens` 回到 **10000**（实测该节点认 `budget_tokens`：16000 预算确实产出约 16k 思考 token）。

下一步真正能压缩的（还没做）：同一个场景的整场镜头计划被重排了 3 次（3 个 runTag）、
`enrich` 9 次里 3 次是紧接着重跑、4 路槽位有约 180 分钟只用到 ≤3 路——这些是"重复劳动/没喂满并发"，不是思考。

## 45. 人物位置关系图 v2：按本段走位**现渲一帧俯视全景**（用户 2026-10-27「这个也不对」）

v1 的做法是"从场景现成的白模渲染里挑一张"（优先 id 带 ref 的机位）。实测（job-80e440 停尸间）挑中的 `cam-ref`
是从**躺着的角色脚边**拍的近景：满屏是脚，看不出人在空间哪儿，而且 5 个段共用同一张——用户判定不对。

v2（[positionMap.js](file:///e:/autoxiaoshuo/v2/lib/positionMap.js)）：

- **现渲**：用本段的 `shots-<n>.json` 里的 blocking（起点姿态）+ 场景 `space.json` 的体量，渲 **1 帧** 1024×576，
  抽帧成 `segments/<n>/position-map.png`；
- **用参考图机位**（v3，用户 2026-10-27 纠正）：位置关系图必须和用户给的参考图**同一视角**（取注册表里 `cam-ref`，
  没有才按房间体量算一台俯视机位）——H3 才能把"参考图里的空间"和"人现在在哪"对上；
  用参考图机位时天花板/顶灯照常渲（那本来就是参考图的一部分），只有程序另算的俯视机位才会把它们藏掉；
- **复用**：`--reuse-blend`（不重建模）、`--no-manifest`（**不覆盖** `scene3d/<场景>/video.json`，这是新加的开关）；
- **缓存**：`segments/<n>/position-map.json` 记 `POSMAP_VERSION` + 走位指纹，位置/朝向没变就复用，一变就重渲；
- 没有镜头表/走位时退回"挑一张现成白模图"兜底，不卡流程。

成本：一帧 Blender ≈ 10 秒/段（复用 .blend），相对 45 分钟/段的准备可以忽略。

## 46. 流程 bug：每切一段就整场重排分镜/走位/评审（用户 2026-10-27「很大的重复劳动」）

现象：一个场景本应"整场预演一次排完、只给新段补块"，实际每出一段都把 3 套方案 ×（每块镜头+走位）+ 评审重跑一遍。
实测 job-80e440：`shotplan.at = 04:09`（覆盖第 1–5 段），之后第 6/7/8/9 段的 `_bounds.json` 在 04:14/04:15/04:58/06:22
被写出来——**每切一段都让"上游变过"判定为真**，增量补段被禁掉 → 退回整场重排。

根因（[previsShots.js](file:///e:/autoxiaoshuo/v2/lib/previsShots.js#L702-L720)）：
`upstreamNewer` 把**所有段**的 `source-stale` / `_bounds` 都当"计划的上游"。懒分段每切出新段都会写一份 `_bounds.json`，
它其实是"新段要进计划"的信号，不是"旧段的结构变了"。

修法：**只把"计划里已有的段"算进上游**；新段走既有的"增量补段"路径（旧段的镜头/走位原样复用，只给新段问一次、
不重跑评审）。旧段边界/原文真变了 → `prefixOk` 不成立 → 仍然整场重排（该重排的不会被省掉）。

## 47. `previs:shots` 一场 ~10 轮是什么（用户 2026-10-27「为什么这么多轮」）

**不是重试，一次都没被打回。** 会话 `previs_shots_scene_1_<runTag>.jsonl` 共 58 条 = 1 system + 10 组
「提问 + 回答」——10 轮 = **这一场被切成 10 段，每段问一次**（每块要拿上一块的 `endState` 接镜，必须串行）。
文件名里的 `scene_1/2/3` 是**方案第 k 套**（`previs:shots:scene:k:<runTag>`），不是场景号。

三层乘数叠加（job-80e440 实测）：

- 每段 1 次分镜 + 1 次走位，且走位原本 `await` 在段循环里 → 一套 10 段 = **20 次串行调用**；
  分镜均值 294 s、走位均值 197 s（走位占 40% 的预演时间）。
- 每场同时排 **3 套方案**（k=1..3 会话并行）→ 分镜/走位再 ×3；评审只花 35 min 选一套。
- 会话逐块累积：第 1 块输入 24 K 字 → 第 10 块 33 K 字（整场材料 + 前面所有块每块重发一遍）。

合计 `previs:shots` 113 次 / 554 min、`previs:blocking` 111 次 / 364 min、评审 6 次 / 35 min = **918 min**。

改动（2026-10-27）：
1. [previsShots.js](file:///e:/autoxiaoshuo/v2/lib/previsShots.js#L348-L472) **走位(i) 与 分镜(i+1) 流水线**：
   走位只依赖「本块已定稿的镜头表 + 上一块走位末状态」，不依赖下一块分镜 → 2N 次串行压成 N+1 拍，产物逐字不变。
   下一块走位仍等上一块走位落定（`blockEnd` 要逐块接）。
2. 方案三套这一步**关思考**（`noThinkingAgents` 加 `previs:shots:scene:*` / `previs:blocking:scene:*`），
   评审 `previs:shots.review` 保持开思考（用户 2026-10-27 定：出的三套只要形状，判断好坏才需要想）。

## 48. 步骤合并：space 三处 + 提示词质检（用户 2026-10-27「系统太复杂，能合的合掉」）

**合并 1：`previs:cameras` + `previs:slots` → `previs:placement`（每场 −1 次调用）**
两者都只读 `space.json` 的 boxes、都写同一份位置注册表，且互不依赖（机位不用围站位摆）。合成一次问，
输出 `{cameras, slots}`：机位是硬要求（没有机位渲不出图），站位可缺（缺了沿用注册表已有的）。
落盘一次完成（位置注册表是读-改-写，少一次来回）。站位「缺的字段沿用旧值」规则保留。

**合并 2：三个复核 agent → `previs:review`（每场 −2 次调用 / −1 次重渲）**
体量/机位/站位看的是**同一批渲染图 + 同一张参考图**，原来三个 agent 各看一遍、还各自触发一次重渲。
现在一次核完，模型只给「要改的那个方向」的完整列表（`boxes?` / `cameras?` / `slots?`），程序按方向逐份校验、
逐份落盘；`needFix:false` 直接放行。

**合并 3：提示词质检挪到提示词定稿之后（每段 −1 次白检 + 删掉指纹机制）**
原来 `qc:segment` 在排镜头之前跑，而 ⑤.5 会请 `previs:video` **整份重写**提示词 → 检的那份随即被覆盖。
实测 job-80e440：`qc:segment` 31 次、`qc-reuse` **0 次**（指纹含全局 `segments.json`，且写完又被重写，
机制从来没命中）。现在只在**最终提示词**上检一次，`qc-stamp.json` 这套指纹整体删除。

删除的提示词（职责已并入上面两个）：`previs.cameras.txt` / `previs.slots.txt` /
`previs.space.review.txt` / `previs.cameras.review.txt` / `previs.slots.review.txt`。

## 49. 批 A / 批 B：不重写没变的产物、提示词只写一次、删死机制（2026-10-27）

**A-1 片段没变就不重拼 mp4（[previsClips.js](file:///e:/autoxiaoshuo/v2/lib/previsClips.js#L276-L307)）**
`concatShotClips` 先比「片段列表（相对路径+mtime+size）+ 上次成品字节数」，逐项没变就直接复用，连 ffmpeg 都不起。
段 mp4 与 `scene-previs.mp4` 都走这里。**这条同时断了那个闭环空转**：以前每准备一段就把 mp4 重拼一次 →
mtime 变新 → ⑤.5 判"视频比提示词新"→ 重写提示词 → 质检指纹失效 → 下一轮再来一遍。

**A-2 refs.json 内容没变就不重写（[previsPipeline.js](file:///e:/autoxiaoshuo/v2/lib/previsPipeline.js#L782-L806)）**
`run_previs_prompt` 重建图单后逐项比对，一致就跳过写入（记 `refs-unchanged`），避免把 refs 的 mtime 顶新。
在预演路线里 refs 的实际写端就只剩这里（enrich 只在兜底时写）。

**A-3 删死机制**
- `_sig.json`（产物签名）：只写不读、没有任何生产读取方 → 连同写入点（enrich / qc / 重组 / 段结构作废）与
  `SEG.sig` 一起删除；`segmentIdentity.js` 只保留「段身份 + 落盘护栏」。
- 旧入口 `lib/previs.js`（`run_previs`，provider=off/external/blender-local 的旧实现）：与 `previs:model` 双实现，
  已从工具表、总控 allowlist、闸门分发、总控提示词里移除，`test/verify_previs.mjs` 一并删除。
  3D 预演只剩一条路：`run_previs_scenes → run_previs_model → run_previs_shots → run_previs_prompt`。

**B 提示词只写一次（[cycle.js](file:///e:/autoxiaoshuo/v2/lib/cycle.js#L332-L335)、[#L528-L539](file:///e:/autoxiaoshuo/v2/lib/cycle.js#L528-L539)）**
准备段时**不再**先跑 enrich 写 `prompt.h3.txt`：预演路线的最终写端是 `previs:video`（要绑 `<Video 1>`、
按镜头表/走位整份重写），先写一份必然被覆盖。只在「预演写提示词失败且本段彻底没有提示词」时才退回 enrich 兜底一次。
省掉每段 2 次调用（选图 + 正文）和 1 次白检的质检。

## 50. 「按参考图算精确尺寸」落成可校验契约 + 外壳硬规则（2026-10-27）

用户追问「昨天说的精确计算参考图空间距离，生产代码里有吗」→ 事实：**只有提示词要求模型自己量像素写算式，程序完全不看**。
程序不可能自己量图（没有视觉度量），但可以把模型量出来的数变成**可校验的算术契约**：

- 布局步输出新增必填 `scale`：`{ruler, rulerMeters, rulerPx, room:{width,depth,height}}`
  （[previs.space.layout.txt](file:///e:/autoxiaoshuo/v2/prompts/agents/previs.space.layout.txt#L20-L44)）。
- 程序侧（[previsSpace.js](file:///e:/autoxiaoshuo/v2/lib/previsSpace.js#L413-L512)）只做三件纯算术的事：
  ① 标尺自洽：`rulerPx × mPerPx ≈ rulerMeters`（差 >15% 报错）；
  ② 体量实际占地/高度 vs `room`（差 >15% 报错）——「说 12m、实际铺了 15m」藏不住；
  ③ 没交 `scale` → 如实记「这场的尺度是估的」。
- **2026-10-28 收紧成"只收像素"**（用户批评"又特化、换个场景就算不出来"）：
  契约改成 `{ruler, rulerMeters, rulerPx, roomPx:{widthPx,depthPx,heightPx}}`——
  **米数一律由程序算**（`1px = rulerMeters ÷ rulerPx`，净尺寸 = `roomPx × 1px米数`），模型不再自报 `mPerPx`/`room`。
  校验全部是通用算术、不认场景名、不认示例数字：
  ① 没交 `roomPx` → 直接报「净尺寸不是从像素算出来的」；
  ② 自报的 `mPerPx` 必须 = `rulerMeters/rulerPx`（差 >2% 报"比例自相矛盾"）；
  ③ 标尺 ↔ 白模：`ruler` 指向的那件东西长边必须 ≈ `rulerMeters`（>25% 报）；
  ④ 体量占地/净高 vs 程序算出的 `room`（>15% 报）。
  `scale` 落进 `layout.json` 与 `space.json`，warning 一路进白模确认包。
- 同日实障 **外壳**：job-75a25b 把「四面通顶瓷砖墙 + 天花」建成**一块 12×14 的大板**顶在 z=3.15（渲出来只有悬空天花板）。
  新增 `shellWarnings()`：有大平板、却找不到贴四边的薄墙 → 直接报；提示词加硬规则「地面 + 四面墙 + 天花，四面墙各自成体量」。
- 同日实障 **splitLongRacks 偏移轴**（另一个对话 19:27 加的）：rotZ=90/270 时局部 X 落到世界 Y，它却沿世界 X 偏移，
  把两排 12m 标本架拆成 14 片横穿房间（用户截图「两边的货架拉伸成一面墙」）。已改为沿「局部长轴对应的世界轴」偏移。

## 51. 执行顺序：从"最后一段"改成"最早一段没出正片的段"；提示词过期改看内容签名（2026-10-27）

用户实障：「顺序跳着做 1,2,3,6,7，正片一个渲染没有」——两个真 bug：

1. **正片永远排不上**：`cycleState` 只在 **最后一段**（`last`）上判断「草稿已通过 → final+next」。
   分段是懒切的，`last` 不断往后长（7→11→12→13…），于是 1/2/3 的草稿虽然早就 approved，**永远不会被安排正片**；
   中间的 4/5 还会被整段跳过（没人按"缺哪段"去补）。
   改法（[cycle.js](file:///e:/autoxiaoshuo/v2/lib/cycle.js#L883-L929)）：取 **最早一个还没有正片的段**（`firstNoFinal`），
   按「没提示词→prepare / 没草稿→draft / 草稿已通过→final+next」往下推；全部有正片后才看原文覆盖率决定是否继续切段。
2. **顺序不该由总控拍脑袋**：`run_cycle_step` 新增 `action:"auto"` —— 程序取 `cycleState().next` 自己执行；
   总控的段循环事实里也改成"默认用 auto"（显式动作只给人工/命令行用）。这样"做哪一段、出草稿还是正片"由产物状态决定。

同时修掉一条**无谓的整场重写**（用户 2026-10-27「不要重复劳动」）：
`segmentStaleness` 以前把 **预演视频 mtime** 也算进"提示词上游"，白模重渲一次（改墙/改货架/借渲一帧）就判**整场每段提示词过期**。
- 预演视频 mtime 不再参与判定；
- 镜头表改成比**内容签名**（`promptSourceSig`：机位/帧数/运镜/why/走位），写提示词时记在 `segments/<n>/.prompt-src.json`；
  白模重渲只会改 `visible` 视锥字段，不再连带重写提示词。旧数据没有签名时退回比 mtime（会重写一次，然后就有了签名）。












## 52. 分段"请求 1 段、给多少收多少"＋流水线状态面板（2026-10-29）

用户实障：「要么就只出一段，这是为了减少模型工作量和增加注意力的，你他妈现在是本末倒置，模型做完你拒收，后面继续做重复工作」——
job-1ea7f1 第一轮切出 65 段，程序只收 1 段、其余 64 段丢弃，下一轮模型又从头再切一遍。

1. **不再拒收**（[tools.js](file:///e:/autoxiaoshuo/v2/lib/tools.js#L557-L610)）：提示词里仍然写「只切 1 段」（让模型专注），
   但落盘时 `completeTable` 之外的输出**全部收下**，日志记 `segment-batch-accepted`；`segment-deferred` 截断逻辑删除。
2. **碎段改由结构合并**：一次来的段里「相邻 / 同场景 / 同模式 / 都还没拍过 / 后段 <8 秒 / 并起来 ≤15 秒」→ 并进前一段，
   日志 `segment-merge-short`（不新增段号、不搬产物目录）。
3. **流水线状态接口** [pipelineStatus.js](file:///e:/autoxiaoshuo/v2/lib/pipelineStatus.js)：
   `GET /api/jobs/<id>/pipeline` 返回四组（上游 / 段准备 / 3D 预演 / 交付）＋ 段循环六步。
   状态**只由结构推**：本轮窗口（最大 round，缺 round 的按最近一次 start/resume 之后）里有没有该 agent 的事件 →
   `active` / `idle`；最后一次事件 `ok:false` 或 phase 命中 fail/reject/retry/rollback… → `rework`。
   每个 LLM agent 单独给 `thinking`（与 [llm.js](file:///e:/autoxiaoshuo/v2/lib/llm.js#L182-L197) 的 `reasoningEnabled` 同一判据）；
   确认包/草稿/正片不是 LLM agent，给 `null`。
4. **客户端** [pipeline_panel.dart](file:///e:/autoxiaoshuo/v2/client/lib/widgets/pipeline_panel.dart)：放在「智能体会话」上方（可折叠），
   全中文；绿=本轮激活、灰=未激活、红=返工；动着的灯有呼吸效果（返工的心跳快一倍）；每个 agent 单独一枚「思考开/关」。

## 53. 白模三处硬伤：地面 X/Y 写反、货架端柱没转、参考机位被抬到天花板上面（2026-10-29）

用户实障：「这个白膜还是不行」。取证 `job-1ea7f1/停尸场拆解间`（space.json + render/*.png）：

1. **地面把进深写进了 X**（`[9.8,6,0.1]`，而 scale 算出来是 净宽 6 × 进深 8）→ 程序报「7 件落在房间外」、
   参考机位被挤到墙外、`cam-over` 掉进墙里（整张过曝白）。**根因是两层**：
   · 尺寸步没被告知"地面必须 `[净宽, 进深, 0.1]`"；提示词已补（previs.space.txt / layout.txt）；
   · 更隐蔽的是 `alignLongAxisSizes` 把**地面/天花也按 longAxis 转了一次**（布局给地面写了 `longAxis:"x"`）——
     模型本来写对了 `[6,8]`，被程序转成 `[8,6]`。已按名字排除"房间板"（地面/地板/天花/顶棚/屋顶/吊顶）。
   同时加了**结构对账** `roomFrameError`：地面占地 ≠ scale.room 就**退回让模型重出一次**（把矛盾数字原样写给它），
   两次都不改才按"纯轴互换"机械纠正（日志 `room-frame-rejected` / `room-frame-fixed`）。
2. **货架端柱立在房间中轴**（`whitemodel.py:_preset_stack`）：端柱偏移写的是 `cx ± w/2`，没按 `rotZ` 转到世界 →
   rot 90/270 的货架两根 2.2m 高的端柱落到过道中间，像两块大板把人物挡住。已按 `rotZ` 旋转偏移。
3. **参考机位被覆盖搜索抬到天花板上面**：这场没建天花时 `maxZ = Infinity`，cam-ref 一路抬到 z=3.5（净高 3m）；
   之后又因为"够 90% 就早退"卡在 2.6m 降不下来。已改为：
   · 机位一律**夹进房间体积**（地面范围 + 天花底/墙顶，最低 1.2m）；
   · 覆盖统计**排除吊在顶上（z>2.2）的灯具**（否则 12 盏顶灯把平视覆盖率压到 50%，逼着机位往上抬）；
   · 取"能覆盖 ≥85% 的**最低**机位"（从低往高试，够用就停），不再追求 100% 把机位抬到顶。

顺带修掉三条**假报警**（会让人以为模型又错了）：
- 「3×3 少 1 件」：中前格放的是不锈钢解剖台（别的类体量），已按"占格"排除；
- 「停尸床排得不整齐（3×3≠8）」：同上，缺的格子被别的大家具占住就不算参差；
- 「只有 1 面墙」：`shellWarnings` 没考虑 `rotZ`，贴左右墙（rot 90/270）的墙被判成"没贴边"。

重跑结果（同一剧本、LLM 重新建模）：地面/天花 `[6,8,0.1]`、四面墙齐、货架 6m×2.2m 贴两侧、后墙置物架、
12 盏 0.4m 平灯、8 床 + 中央解剖台；cam-ref 回到 1.8m / 12mm 平视；warnings 只剩 1 条（角色身高单位不是米）。

## 54. 四个"失控"的根因（2026-10-30 · job-88f313）

用户原话：「硬加限制只是治标不治本」「这个我说的是位置……需要深挖」。逐条挖到**程序把事实算错**的那一层，不加新限制：

1. **门的左右反了**（`whitemodel.py:_wall_openings`）：`openings.x` 被当成"墙的局部 X"，`_preset_wall.put` 再按 `rotZ` 旋转。
   后墙 `rotZ=180` ⇒ 局部 -2 落到世界 **+2**：门洞开在画面右侧，而门扇（世界 x=-2）被埋进墙体里 → 看见的是右边一个黑洞。
   改为：`x` 一律是**世界坐标里沿墙走向的偏移**（沿世界 X 的墙取 x 分量、沿世界 Y 的墙取 y 分量），再折回局部；
   提示词同步写明"照参考图左右位置写，不要自己换算 rotZ"。缓存口径 `CACHE_VERSION` → 3。
2. **中间一堆棕色柱子**（`whitemodel.py:_preset_row`）：挂物只加了 `rot_z` 朝向，**偏移没转**——
   `rotZ:90` 的两排沿纵深货架（14 个挂物、排长 12.8m）沿**世界 X** 铺开，等于横穿房间。
   已改为"偏移先在局部算、再按 rot_z 转到世界"。
3. **成片里半脸面具消失**（`prompts/agents/enrich.txt`）：**不是"少写面部描述"**，而是正文写了"水滴落在脸上/面部肌肉/嘴唇"，
   与角色参考图（半脸硬壳面具）**直接矛盾**——视频模型为了满足文字，只能把面具去掉。
   已改成原则式写法：参考图是**永久外观的唯一权威**；落在"被永久遮挡部位"的事件**改写到遮挡物表面**
   （原文"水滴落在脸上"→"水滴砸在面具硬壳上滑下去"），该角色正文不出现脸/五官/皮肤。
4. **第 17 段 100 个镜头 → 预演 6 分钟**（`previsShots.js` + `previsClips.js`）：
   · 材料层：把**整场所有段**的原文一起喂给分镜师，它顺着往后排到第 215 句（本段只到 126）。改为只给**本块原文**，
     并在 `why` 越出本段句区间时整块退回（不是先截断再放过）。
   · 缓存层：逐镜片段复用只比"比镜头表新 + 渲染口径版本"，**不看片段内容**——镜头表重排/缩短后，旧的（更长的）片段
     mtime 反而更新，被当新片段拼回去：整场 394s，而当时镜头表合计 ~208s。已加**逐镜定义指纹**
     （`_clips/.sig-<seg>.json`，含机位/帧数/运镜/机位定义/隐藏的人与物），定义一变该段旧片段全部作废重渲。

## 55. test-2 的五个根因与修复（2026-11-01 · job-9f9f28）

用户报障：①闪回图没引用 ②每段独立、位置关系图从没变过、16/17 只改场景名 ③走廊段画面混乱 ④每块独立理解 ⑤多场景连续性。
逐条挖到程序层，本轮修复的是「结构」层，**不加内容判断**。

**根因与改动**

1. **闪回图进不了图单**：选图口径是"本段场景（单数）"，回忆/闪回是段内的插入画面，暖小屋是另一条场景。
   · `lib/tables.js` 新增 `insert`（scenes 表别名，同 `layout` 先例）→ enrich/media/qc/state 的 `TABLES[type]` 全兼容；
   · `prompts/agents/enrich.refs.txt`：原文出现回忆/闪回/屏幕/照片 → 必须把对应场景图按 `type:"insert"` 排在主场景之后；
   · `prompts/agents/enrich.txt`：`subject_definitions` 增加插入画面句式（只在第 K 镜出现，不占主场景）。
2. **位置关系图从没变过 / 16·17 只改名字**：三层叠加 —— 场景注册表只有一个"躺在台上"的 slot；
   程序把 slot 的 z 当**唯一承载面**、把 slot 的姿势当**硬约束**（非躺→强制改回 Lie_Supine、z≠0.8→整帧判非法）；
   位置图只按 blocking 渲一帧。9 个段的 `position-map.png` MD5 完全相同（DF76EB88DE…），走位每帧都是 `(0,-4,0.8) Lie_Supine`。
   · `lib/previsShots.js：normalizeBlocking` 承载面改**一组面**（地面 0 / 台面 0.8…），删掉"强制躺姿"；
   · `runPrevisShots`：`grounds[who] = [0, 台阶高度]`；`postures` 只作材料、不再改写动作；
   · 计划指纹 `planSignature` **加入 segment.scene**：改场景 → 旧计划/旧镜头表失效（实障：16/17 的 refs 是 04:05、prompt 06:53，早于 17:30 的场景修正，根本没重做）；
   · `lib/segmentRestructure.js`：`patch_segment_field` 改 scene 时**删掉该段 position-map.***（按新场景重渲）。
3. **走廊段混乱**：剧本 `1-6 停尸间过道/台底` 一个场次头里既有台底（室内）又有"走廊里的灯…"（室外），没有换场次头；
   段只能绑一个 scene → 必然一半错。程序无法替它判断"人在哪"。
   · `lib/tools.js` 落 segments.json 时新增**结构核对**：每段与所在场次头（`sceneUnitRanges`）比对，对不上就 `segment-scene-warn` + issue（只报，不改场景）。
4. **每块独立理解**：跨段只传"上一段末镜的一段文字"，没有结构化状态。
   · `lib/previsShots.js` 走位事实新增【上一块走位末坐标】（程序从上一块走位表取 pos/heading/action），本块第一帧必须接；
   · `lib/enrich.js` 新增【本段**跨场景**】事实：与上一段不同场景时，禁止沿用旧空间/站位/背景，第 1 镜必须交代新空间。
5. **多场景拼接**：采用方案 A（单场景独立建模 + 场景连接图 + 状态台账），转场＝两个场景的预演片段按段序拼接。
   本轮先落 2、4 的地基（计划按场景失效、跨场景事实、走位末坐标）；portal 连接表与结构化场记台账列为下一批（见下）。

**下一批（未做，已定方向）**
- 场记台账 `segments/<n>/state.json`（谁在哪/姿态/朝向/手持/门状态）：每段结束写、下一段读；acting/enrich/blocking 都以它为本段起点；
- 场景连接图 `sceneLinks.json`：A 的门 → B 的入口（相对朝向/门宽/门槛/坐标映射）；跨场景段在段层拼接，门框镜头承接；
- 位置关系图用 blocking 的**代表帧**（不是固定第 0 帧），并把 blocking 语义版本纳入失效。

## 56. 流水线状态「绿」的语义修正（2026-11-02）

用户实障：段准备 4 个 agent 全绿（还都在呼吸），实际只有一个推理在跑、两个 ComfyUI 节点在出草稿、总控在等草稿。
根因：`pipelineStatus.js` 的 `active` ＝「本轮参与过」，客户端又把 `active` 画成呼吸绿 → 跑过的和正在跑的分不出来。

改动：
- 服务端新增 `running`（**此刻有在途调用**）：事件开合标记（start / *-start / generating / queue 为开，done/fail/assembled 为合）；
  无标记的事件只在 3 分钟内算在跑；任务本身没在跑（暂停/取消/服务重启间隙）时 `running` 一律降为 `active`；
- `previs` 的 video-* 事件（不带 agent）单独归到「预演视频」判在跑；媒体行（草稿/正片）也判 running（有产出≠正在跑）；
- 客户端：`运行中`（亮绿呼吸）/`已完成`（静态淡绿）/`未激活`（灰）/`返工`（红，快呼吸）；阶段轨道只有 running 才流高光；图例同步。
- 验证：`GET /api/jobs/job-50a48e/pipeline` 返回 分段/台词/表演:active、细化:idle、质检/预演视频:running（任务在跑时），任务停下后全部降为 active。

## 57. 资源利用率与白模轴向（2026-11-02 · job-50a48e）

**问题一：总控在还有空闲节点时停下等草稿，所有 agent 一起停。**
根因（结构）：`cycleState` 只要看到"有待确认卡"就 `next=wait`；`run_cycle_step` 的待确认护栏**对所有动作生效**，
连 `prepare/prepare-ahead` 也一起拒——于是"草稿卡等人确认"把整条流水线停住；同时 `run_cycle_step` 的 draft 是
后台任务（`cycleRender` 默认 background），总控本可以继续准备下一段。
改动：
- `cycleState`：待确认卡只卡那一段的下一步；还有没准备的下一段 → `next=prepare-ahead`（后台队列），没有活才 wait；
- `cycleStepTool`：待确认护栏只拦 `draft / final / final+next / prepare+draft`（会越过确认点的），`prepare / prepare-ahead` 放行。
验证：确认卡 pending 时 `run_cycle_step({action:"auto"})` 返回 prepare-ahead 而不是 wait。
（并发出草稿已由 §57.1 的 `fillDraftCapacity` 实现：夜间全自动下按空闲节点数把"已备好"的段一起提交；段间依赖口径见 §57.1。）

**问题二：白模左右货架又变成"横贯房间的棕色墙"。**
根因：口径是 `size=[长边,厚,高]`、`rotZ 90/270` 长边沿 Y；尺寸步已校正成 `[9.3,0.25,2]`，
但**朝向轮的合并**把 `[0.25,9.3,2]` 当"纯互换"收下，换回"长边在第 2 位"，再被 rotZ90 转一次 → 长边落到世界 X。
`alignLongAxisSizes` 原来只在非朝向轮跑。
改动：`previsSpace.js` 把轴向校正移到**所有轮次落盘前**执行，并新增 `fixRotatedLongAxis`（没有 longAxis 的用 rotZ 兜底）。
验证：`space.json` 左右货架 `size=[9.3,0.25,2] rotZ=90/270`；旧场景需重建白模才会变。

### 57.1 段间依赖（唯一口径，2026-11-02 补记）

**尾帧不是产物依赖**：`segments/<n>/tail.png` 只是给第 n+1 段**写提示词**时的一段文字承接依据；它不参与出片，也不构成"改了前一段、后一段必须重出"。
**段的私有产物**：`acting.md` / `refs.json` / `prompt.h3.txt` / `shots-<n>.json` / 位置关系图 / 草稿 / 正片 都属于**本段**；改某段提示词只影响**本段镜头**，与其他段无关。
**唯一会跨段牵连的三类**：
1. 剧本原文或分段边界（bounds）改变 → 句区间变了，相关段的提示词/下游才算旧；
2. **共享场景资产**改变 → 场景图 / 白模(space) / 预演视频被重做，用到该场景的所有段的下游才算旧；
3. 转场设计（边界两段）。
因此：**多段并发派草稿是安全的**（不会导致别的段重出）。已实现（`cycle.js：fillDraftCapacity`）：
夜间全自动（`gates.autoApprove=true`）时，`run_cycle_step({action:"auto"})` 在提交主动作后，按**空闲出片节点数**把"已出提示词、还没草稿、无过期"的段一并提交草稿；手动模式不开（保留人工确认点）。

## 58. 出片入口统一后台化（2026-11-02）

用户 2026-11-02：总控的**对话**是回合制没问题，问题是**整个循环**被回合卡住——ComfyUI 渲完要立刻通知总控，
等待期间下一段准备/场景建模也该继续。根因：出片有两条入口，`run_cycle_step → cycleRender`（后台，正确）
和直接 `call_media(kind:"video")`（同步等待 GPU，阻塞整回合）。定点修复时总控走了后者 → 一轮卡死。
改动：
- `tools.js callMedia`：任何 `kind:"video"` 的直接调用 → 转 `cycleRender(background)`（提交即返回，跑完自动质检→建卡→叫醒）；记 `media/redirect-background`；
- `stepRunner.js`：工序内部调用带 `fromStep:true`，直连 `runMedia`，避免 `cycleRender→renderFinish→runStep→call_media` 递归。
效果：总控回合不再被 GPU 绑住，可并行准备下一段/建下一个场景；节点空闲时由 `cycleState` 的提前准备 + `fillDraftCapacity` 继续补活。
**剩余**：Blender 建模（`run_previs_model`）仍是同步调用，会以同样方式卡回合——下一步按同一口径后台化。

## 59. "能不能等"＝检查点，不是计时（2026-11-02）

用户 2026-11-02：「判的是有没有节点空闲、下一阶段准备做完没、所有场景白模建好没，只有最后一段开始渲染了才是等着」。
改动（`cycle.js buildWorkCheckpoints`）：
- `spareSlots`：还能再提交几个（每台节点 1 跑 + 1 排，见 `nodes.js spareQueueSlots`；2026-11-09 起不再是"空闲台数"）；
- `readyDrafts`：已出提示词、没草稿、没在渲、无过期的段；
- `nextPrepare`：最早还没准备好的一段；
- `unmodeled`：后面 3 段要用、但 `scene3d/<场景>/space.json` 还不存在的场景；
- `lastRendering`：最后一段是否正在渲；
- `work`：有空闲且有可出的段→draft；否则有段没准备→prepare；否则有场景没白模→model；否则才 wait。

`cycleState.next` 只有在 `work==="wait"` 时允许 `wait`，否则强制换成具体动作（draft / prepare-ahead / prepare 含建模）。
`server.js` 看护：任务在跑（RUNNING）但**检查点说还有活**、且 10 分钟没有任何事件 → 判 `job/stalled`，中止本回合、清取消信号、重新续跑（不再是"正在跑"到天荒地老）。
**剩余**：`run_previs_model` 仍是同步调用，会把回合卡在 Blender 上，下一步按出片同一口径后台化。

## 60. 失败归因与 JSON 容错（2026-11-02）

用户 2026-11-02：模型能力 vs 程序错误一直模糊；不能因一两轮 JSON 拼写错误就判"模型不行"。
**归因三分（唯一口径）**：
1. **程序侧**：字段别名/类型（center/pos、size/dimensions、rotZ/rot_z、数字写成字符串）、合并/轴向/贴墙/网格校正、缓存、Blender 调用异常、旋转叠加——一律程序修，并记 `spec-normalized` / `*-fixed`；
2. **模型侧**：语义/数值内容（体量选错、尺寸离谱、位置与参考图不符）——才计入模型判断，且要带上"哪一项、差多少"；
3. **未知**：画面与参考图不一致——交给 QC 判，不许直接归成模型能力。
**落地**：`lib/specNormalize.js`（别名+数字字符串归一，返回 repairs）+ `previsSpace.js` 解析后立即归一；修了哪些写日志，归不动的才报"spec 不合法"，**不得写成"模型能力不行"**。

## 61. 程序只提醒、不阻止；提醒用观察语气（2026-11-02）

用户 2026-11-02：「相比于程序我还是更相信模型……程序更应该做的不是阻止，是提醒，提醒模型这里对不对，但是要注意口味，不能以用户命令的行为来进行提示，否则很容易变成一说就改。」

**口径**：
1. 判断交给模型，验证交给测试；程序负责把它**看不见的结构事实**摊开（数量、比例、边界、缺项），不替它下"不合格/必须重写"的结论。
2. 提醒一律**观察式**：先给客观读数，再给"你可以看看要不要…"，并留一句"如果这是有意的，可以保留"。
   **禁止**写成命令句（"必须/应该/请改成"）——实测模型被点一下就机械照改，会把有意的留白、慢镜头一起改掉。
3. 程序仍可**报错**（调不通、文件不存在、结构不自洽导致无法落盘），但"创作判断"不报错、不阻断确认、不自动改写。

**首次落地（剧本化第 4 步）**：
- `lib/pacingNote.js`：纯结构统计——场次头、`△` 动作行、`人物：`/`OS`/`VO` 台词行、`[转场]` 行；变化点 ≈ 三类行之和；
  算"目标秒 ÷ 变化点 = 平均几秒一次"，只输出 `notes`（观察句），**没有 pass/fail 字段**。
- `scriptProject.js`：第 4 步落盘时把 `pacing` 存进该集（`script/pacing-note` 日志）；`revert/insert` 改台词后重算；
  `readProjectDetail` 随 `outputs.episodes` 返回（旧集现算，不要求重跑）。
- `script_lab.dart`：正文上方一行「节奏观察（程序只数结构，不改剧本；仅供参考）」，用中性色，**不是错误红**。
- 提示词/技能：`script.episode.txt` 新增「节奏参考（创作参考，不是验收标准）」；`script.strategy.txt` 新增「五、节奏基线」；
  `11-script-craft.md` 修正与短视频节奏相反的"控制信息密度"，新增「六、短视频节奏基线」。

**未动的地方（如实记）**：`previs-run.mjs` 精修轮的"件数/尺寸被改动就写回上一版"仍是硬护栏——它保护的是数据结构（防 8 张床），
不是创作判断；是否也改成"只提醒、让模型自己收敛"，等下一轮预演测试看到实际后果再定。

## 62. 机位方案：段场景归并 + 强制重排入口（2026-11-02）

用户 2026-11-02 选「第 15、16 段的『停尸间不锈钢台』归到『停尸间』共用白模」。落地：
- `segments.json` 15/16 段的 `scene` 改为「停尸间」（备份 `segments.json.bak-20261102`）——这两个子区域与停尸间共用同一份 `space.json`/机位；
- `previsShots.js resolveSceneKey`：段里的场景名先精确找 `scene3d/<key>/space.json`，找不到再按"互相包含"取最长匹配（子区域兜底），都没有才用原名（后面会如实报缺白模）；
- **修一个签名 bug**：`readSceneSegments` 映射时漏了 `scene` 字段，`planSignature` 里的 `s.scene` 恒为空——所以"改段场景 → 旧计划失效"（§55）实际没生效；现在补上。
- `tools/previs-shots.mjs`：新增 `--replan`（强制整场重排，不复用旧计划、不走增量补段）；打印从旧的"单段 shots"改成"按块（blocks）打印"——之前计划是 `{blocks:[{shots}]}`，工具却读 `p.shots`，一跑就崩。

本次跑法（只出方案，不拍板、不渲视频）：
`node tools/previs-shots.mjs job-50a48e "停尸间" 1 --proposals 3 --replan`


