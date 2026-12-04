# H3 剧情工作台（v2）

把小说/剧本文本转成连续视频的工作台：上传参考图 → 自动分段 → 导演细化 → 逐段出图/出片 → 尾帧校验与修复，并内置 3D 白模预演与多机算力调度。

> 本仓库同时保留旧版（v1：`server/`、`client_flutter/`），**只作参照、不再维护**。当前生产版本是 **`v2/`**。
> v2 的架构、版本口径、根因与验证记录见 **[v2/ARCHITECTURE.md](v2/ARCHITECTURE.md)**。

- 服务端：`v2/lib/server.js`（Node.js，零 npm 依赖，默认端口 **8790**），同时托管 Web 客户端。
- 客户端：`v2/client/`（Flutter：Windows / macOS / Web）。

## 特性

- **连续剧情出片**：自动分段 → 导演细化 → 逐段生成 → 尾帧/过程校验 → 修复；首帧锚定与接续链。
- **多 Agent 流水线**：总控（conductor）拆活，子 agent 各自读写本任务目录；分步确认闸门（人工拍板）。
- **算力节点**：多台 ComfyUI 统一成可无限增删的列表（出图 / 草稿档 / 正片档），带在线/队列/利用率。
- **推理节点**：LLM 端点统一成可无限增删的列表（主节点 + 任意多个），按容量/优先级/粘性/同机互斥自动分配；总并发＝启用节点并发之和。
- **3D 预演**：Blender 白模 + 场景机位匹配图；可选与 ComfyUI 同机互斥。
- **产物集**：文本 / 素材 / 3D 预演 / 草稿成片四区查看与逐镜重抽。
- **只读助手**：随时问答当前进度、某段为什么没过；服务端权限硬限制为只读（不挂工具）。
- **开源安全**：可选访问令牌（跨机写接口需 Bearer）、监听地址可收窄、CORS 最小实现。

## 快速开始

三种方式，按自己的条件选：

### 1) 一键脚本（Windows，最省事）

前提：Node.js 18+、Python 3.11/3.12（ComfyUI 需要）。在仓库根目录执行：

```powershell
# 下载 Blender（可选）+ 获取 ComfyUI 运行时 + 写入基础设置
powershell -ExecutionPolicy Bypass -File v2\tools\install\bootstrap-single-machine.ps1
```

脚本**不会**下载几十 GB 的模型。模型清单见 [`v2/tools/install/models.manifest.json`](v2/tools/install/models.manifest.json)，按自己的工作流自行准备。

然后启动服务端：

```powershell
cd v2
node lib/server.js
```

打开 <http://127.0.0.1:8790>（Web 客户端），或启动桌面客户端。

### 2) 手动启动

```powershell
# 服务端（端口 8790）
cd v2
node lib/server.js

# 客户端（另开一个窗口；需要 Flutter SDK）
cd v2\client
flutter run -d windows
```

Windows 也可以直接用 `scripts\start-v2.ps1`（拉起服务端 + 安装版客户端）。

### 3) 仅 Web

只跑服务端，用浏览器打开 `http://<服务器>:8790`。Web 端不能自动拉起服务端，需要你自行启动。

首次连上后客户端会弹**首次设置**（ComfyUI 地址、Blender 路径、一个推理节点、是否同机）。之后可在「设置」里逐项修改。

## 硬件与依赖

| 组件 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | ≥ 18 | 服务端零 npm 依赖 |
| Flutter | ≥ 3.22 | 仅编译客户端需要 |
| ComfyUI | 任意近期版本 | 出图/出片；模型自备 |
| 推理模型 | OpenAI 兼容接口（/v1） | 支持视觉更佳；可多个节点 |
| Blender | 4.x（可选） | 3D 白模/预演 |
| ffmpeg/ffprobe | 可选 | 时长/分辨率探测、抽帧 |

## 配置

所有配置在 `v2/settings.json`，可通过客户端「设置」或 `GET/PUT /api/settings` 修改。

> `v2/settings.json` **不入库**（已在 `.gitignore`）：它含有你的 API Key / 内网地址等个人信息。
> 首次启动或首次设置时由服务端自动生成；结构可参考 [`v2/settings.example.json`](v2/settings.example.json)。

- **推理节点**：`llm.nodes = [{id,name,enabled,primary,baseUrl,apiKey,apiFormat,model,...}]`
  - `primary` 至多一个，永远承接总控与上下文压缩；
  - 其余节点按 `agents`（空＝所有，支持 `前缀*`）、同机互斥、容量、`priority`、粘性自动分配；
  - 总并发上限＝所有启用节点 `maxConcurrency` 之和。
  - 旧配置（`llm.baseUrl/model` + `secondary` + `extra`）会在首次加载时自动迁移成 `llm.nodes`。
- **算力节点**：`compute.nodes = [{id,name,baseUrl,roles:["draft","final","image"],enabled,maxConcurrency}]`
- **同机互斥**：`compute.blenderSameHost`（true＝ComfyUI 与 Blender 同机，互斥等待；false＝各跑各的）
- **工作流模板**：`generation.templatesDir` + `generation.templates.{draft,final,combat}`（换文件名/目录，不写死）
- **正片潜空间接续（实验）**：`generation.final.useMotionContext`（默认 false）。打开后正片使用
  `minimax_h3_ultimate_motion.json`（在终极模板上加了 970→MotionContext→Trim），把上一段成片作为运动上下文；
  第 1 段没有上一段成片时会自动摘掉这条链。**实测当前 SelfLiftH3Sampler 不兼容 MotionContext**
  （shape mismatch；上游 `facok/comfyui-SelfLift` issue #20 仍 open），所以该开关默认关闭；
  等节点作者修复后再开启。
- **本机 Strata（可选）**：`strata.*`（python/launcher/model/data/profile/端口/共享方式），路径全部可配
- **访问令牌**：`security.apiToken`（留空＝不校验）；`security.host` 可收窄监听地址

## 目录

```
v2/
  lib/            服务端（Node，ESM，零依赖）
  client/         Flutter 客户端（Windows/macOS/Web）
  templates/      ComfyUI 工作流 JSON（可换成自己的）
  tools/install/  一键安装脚本 + 模型清单
  data/           运行时数据（任务/素材/产物；不入库）
  test/           离线回归测试（node test/run_all.mjs）
```

## 开发与测试

```powershell
cd v2
node test/run_all.mjs            # 离线回归

cd client
flutter analyze
flutter test
flutter build web --release      # 产物由服务端托管到 /（build/web）
flutter build windows --release  # 桌面安装包前置
```

安装包：`v2\client\installer.iss`（Inno Setup）。作者机器默认仓库路径 `E:\autoxiaoshuo`，其他人打包用：

```powershell
ISCC.exe /DRepoDir=你的仓库路径 client\installer.iss
```

## 安全说明

- 默认监听 `0.0.0.0:8790`，**局域网可访问**；只给本机用请设 `security.host=127.0.0.1`。
- 设置 `security.apiToken` 后，**跨机写接口**必须带 `Authorization: Bearer <token>`；本机回环豁免。
- 只读助手不挂任何工具，无法改产物/重跑/改设置。
- 公网暴露请自行加反向代理与 TLS。

## 许可

本项目以 **AGPL-3.0** 发布，全文见 [LICENSE](LICENSE)。第三方组件与模型许可提示见 [NOTICE](NOTICE)。

详细安装步骤见 [INSTALL.md](INSTALL.md)，架构与历史决策见 [v2/ARCHITECTURE.md](v2/ARCHITECTURE.md)。
