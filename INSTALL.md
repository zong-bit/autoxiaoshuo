# 安装指南（Windows）

面向从零开始的使用者。Linux/macOS 也可以用，步骤相同，只是脚本换成对应 shell。

## 0. 准备

| 依赖 | 版本 | 检查 |
| --- | --- | --- |
| Node.js | ≥ 18 | `node -v` |
| Python | 3.11 / 3.12 | `python --version`（ComfyUI 用） |
| ComfyUI | 近期版本 | 能打开 `http://127.0.0.1:8188` |
| Blender | 4.x（可选） | 有 `blender.exe` |
| Flutter | ≥ 3.22（仅编译客户端） | `flutter --version` |

## 1. 获取 ComfyUI 运行时（可选：已有 ComfyUI 可跳过）

```powershell
cd <仓库>\v2
powershell -ExecutionPolicy Bypass -File tools\install\download-comfyui.ps1
```

脚本只拉 ComfyUI 本体，**不下载模型**。按你的工作流准备模型：

- 清单示例：`v2/tools/install/models.manifest.json`
- 放到 `ComfyUI/models/<dest>/`（diffusion_models、vae、text_encoders、loras、upscale_models 等）
- 启动：`python main.py --listen 0.0.0.0 --port 8188`

## 2. 下载 Blender（可选）

```powershell
powershell -ExecutionPolicy Bypass -File tools\install\download-blender.ps1
```

默认解压到 `v2/tools/blender`，并打印 `blender.exe` 路径。

## 3. 启动服务端

```powershell
cd <仓库>\v2
node lib/server.js
```

看到监听 8790 即成功。数据目录 `v2/data/` 会自动创建；配置文件 `v2/settings.json` 也会在首次读取/首次设置时自动生成（不入库，含个人信息）。

> 也可以 `powershell -File <仓库>\scripts\start-v2.ps1 -NoClient`，它会后台拉起服务端。

## 4. 打开客户端

### Web（最简单）

浏览器打开 <http://127.0.0.1:8790>。

### Windows 桌面

```powershell
cd <仓库>\v2\client
flutter run -d windows
```

或先编译：

```powershell
flutter build windows --release
# 可执行文件：build\windows\x64\runner\Release\xiaoshuo_v2_client.exe
```

## 5. 首次设置

首次连上会弹出「首次设置」：

1. **部署方式**：单机（ComfyUI 与 Blender 同机，显存互斥）/ 多机（各跑各的）。
2. **ComfyUI 地址**：例如 `http://127.0.0.1:8188`，点「探测是否可用」。
3. **Blender 路径**（可选）：`blender.exe` 完整路径。
4. **推理节点**：OpenAI 兼容地址（到 `/v1` 为止）、模型名、API Key（可选）。
5. 保存后标记 `setup.done=true`，之后不再打扰。

也可以点「稍后设置」，再进「设置」逐项配置。

## 6. 桌面端自动拉起服务端（可选）

客户端「服务端地址」对话框：

- **启动方式** 选「自动拉起」；
- **服务端目录** 填 `<仓库>\v2`（含 `lib/server.js`）；
- **node 可执行文件** 可留空（用 PATH 里的 node）。

之后客户端连不上 `127.0.0.1:8790` 时会自动启动服务端并等待就绪（最多 60 秒）。Web 端不支持。

## 7. 常见问题

**Q：能连上 ComfyUI，但出片一直排队？**
A：看「算力节点」是否在线、`maxConcurrency` 与机器显存；同机 LLM 推理时会按 `compute.allowRenderWhileLlmBusy` 决定是否等待。

**Q：换了自己的工作流不生效？**
A：把 JSON 放进一个目录，设置 `generation.templatesDir`，并在 `generation.templates.{draft,final,combat}` 填文件名。构建器只改参数/接线，要求节点结构符合预期。

**Q：局域网其他机器打不开？**
A：默认监听 `0.0.0.0`，检查防火墙 8790；若设置了 `security.host=127.0.0.1` 则只允许本机。

**Q：提示需要 Authorization Bearer？**
A：服务端设置了 `security.apiToken`。在客户端「服务端地址 → 访问令牌」填同一个值。

**Q：本机 Strata 起不来？**
A：这是可选组件。在「设置 → 本机推理端」填 Python、`strata.py`、profile、日志路径，并打开「启用」。
