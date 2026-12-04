// 「设置」面板的字段/分组定义（settings_panel.dart 的 part 文件——拆出只为不超行数，不是独立实现）。
// part 共享主库的 import 与私有名，故这里仍用 `_` 前缀（对外仍是同一份设置面板）。
part of 'settings_panel.dart';

/// 来源口径（与服务端 settings.js 一致）：migrated / default / edited。
const _sourceLabels = {'migrated': '迁移初值', 'default': 'v2 默认', 'edited': 'v2 自己'};

String _sourceLabel(String? key) => _sourceLabels[key] ?? '未知';

// —— 字段描述（分组清晰、名字人话）——
class _Field {
  const _Field(this.path, this.label, this.kind, [this.options, this.defaultValue]);
  final String path; // 在 settings.json 里的点分路径
  final String label; // UI 中文名
  final String kind; // text | number | megapixels | switch | select | seed | aspect | csv
  final List<String>? options;
  final dynamic defaultValue; // 缺键时的展示默认值（如两个正片档开关缺键＝true，或上下文各角色默认额度）
}

class _Group {
  const _Group(this.title, this.desc, this.fields, {this.special = ''});
  final String title;
  final String desc; // 一行的组说明
  final List<_Field> fields;
  final String special; // 'compute' = 该组渲染「算力节点编辑器」
}

// 参数输入被哪个开关控制：开关关掉时该输入置灰并注明「已关闭，本项不生效」。
const Map<String, String> _controlledBy = {
  'generation.final.latentUpscale': 'generation.final.useLatentUpscale',
  'generation.final.denoise': 'generation.final.useSecondPass',
  // 通知：总开关关掉时不显示/不生效。
  'notify.provider': 'notify.enabled',
  'notify.appId': 'notify.enabled',
  'notify.clientSecret': 'notify.enabled',
  'notify.targetType': 'notify.enabled',
  'notify.targetOpenid': 'notify.enabled',
  'notify.events': 'notify.enabled',
  'notify.stayOnline': 'notify.enabled',
  'notify.dedupeMs': 'notify.enabled',
  'notify.minIntervalMs': 'notify.enabled',
  'notify.maxAttachments': 'notify.enabled',
  'notify.maxAttachmentBytes': 'notify.enabled',
};

const _groups = <_Group>[
  _Group('模型', 'LLM 的共享采样/思考参数（地址 / 模型 / 并发 / 超时在「推理节点」里逐节点配置）', [
    _Field('llm.disableThinking', '全局禁用思考（打开＝模型不思考；要思考就关掉它）', 'switch'),
    _Field('llm.mainReasoning', '主模型开思考', 'switch'),
    _Field('llm.logicReasoning', '逻辑模型开思考', 'switch'),
  ]),
  _Group(
      '推理节点',
      '所有 LLM 端点都在这里，可无限增删（与「算力节点」同一套列表风格）。'
          '主节点（primary）永远承接总控与上下文压缩；其余节点按「分流名单 / 同机互斥 / 容量 / 优先级 / 粘性」自动分配。'
          '总并发上限＝所有启用节点的并发之和。',
      [],
      special: 'llm'),
  _Group('出图', '参考图的生成尺寸（倍率）与采样步数；放大＝**出图 · SeedVR 放大**（参考图超分链路，关闭则按设定尺寸直出）', [
    _Field('image.upscale', '出图 · SeedVR 放大', 'switch'),
    _Field('image.steps', '生图步数（三类图统一）', 'number'),
    _Field('image.sizes.character.megapixels', '角色定妆图 倍率(MP)', 'megapixels'),
    _Field('image.sizes.scene.megapixels', '场景底图 倍率(MP)', 'megapixels'),
    _Field('image.sizes.prop.megapixels', '道具单品图 倍率(MP)', 'megapixels'),
  ]),
  _Group('出片', '每段时长 / 画幅 / 草稿档·正片档倍率与步骤 / 生成·排队超时 / 出片计划 / 转场 / fps。'
      '**正片定义＝按【正片档倍率/步数】出片**；潜空间放大、二次采样是**可选增强，不是正片的定义**（草稿档＝便宜预览，出片后先过帧级早筛）', [
    _Field('generation.defaultDuration', '默认每段时长（秒）', 'number'),
    _Field('generation.aspectRatio', '画幅', 'aspect'),
    _Field('generation.draft.megapixels', '草稿档 倍率(MP)', 'megapixels'),
    _Field('generation.draft.steps', '草稿档 步数', 'number'),
    _Field('generation.draft.timeoutMinutes', '草稿档 生成超时（分钟，默认 40）', 'number', null, 40),
    _Field('generation.final.megapixels', '正片档 倍率(MP)', 'megapixels'),
    _Field('generation.final.steps', '正片档 步数', 'number'),
    _Field('generation.final.timeoutMinutes', '正片档 生成超时（分钟，默认 240）', 'number', null, 240),
    _Field('generation.queueTimeoutMinutes', '排队等待超时（分钟，默认 240）', 'number', null, 240),
    _Field('generation.final.useLatentUpscale', '正片档 · 潜空间放大（可选增强）', 'switch', null, true),
    _Field('generation.final.latentUpscale', '正片档 潜空间放大倍率', 'number'),
    _Field('generation.final.useSecondPass', '正片档 · 二次采样（可选增强）', 'switch', null, true),
    _Field('generation.final.denoise', '正片档 二次采样 denoise', 'number'),
    // 2026-12-04：草稿默认不接续（草稿要独立验证提示词）；正片开关因 SelfLift 不兼容，默认关闭。
    _Field('generation.draft.useMotionContext', '草稿使用上一段成片的潜空间接续（默认关闭：草稿要独立验证提示词）', 'switch', null, false),
    _Field('generation.final.useMotionContext', '正片使用上一段成片的潜空间接续（实验；当前 SelfLift 节点不支持，默认关闭）', 'switch', null, false),
    _Field('generation.renderPlan', '出片计划（只跑正片 / 先草稿后正片）', 'select', ['final-only', 'draft-then-final']),
    _Field('generation.transitions', '启用转场（设计 + 转场图）', 'switch'),
    _Field('generation.fps', 'fps（帧率）', 'number'),
    // 2026-12-03：是否与 Blender 同机——同机才互斥；不同机各跑各的。
    _Field('compute.blenderSameHost', 'ComfyUI 与 Blender 在同一台主机（同机才互斥等待）', 'switch', null, true),
  ]),
  _Group('算力节点', '多台 ComfyUI：哪些机器负责出图、出片（增删改 + 实测在线/队列）', [], special: 'compute'),
  _Group(
      '工作流模板',
      '出片/出图用的 ComfyUI 工作流 JSON。留空文件名＝用项目自带模板；也可以把「模板目录」指到你自己的目录，'
          '只要节点结构与构建器约定一致就能用（构建器只改参数/接线，不改模板文件本身）。',
      [
        _Field('generation.templatesDir', '模板目录（留空＝v2/templates）', 'text'),
        _Field('generation.templates.draft', '草稿档模板文件名', 'text'),
        _Field('generation.templates.final', '正片档模板文件名', 'text'),
        _Field('generation.templates.combat', '武戏段模板文件名', 'text'),
      ]),
  _Group(
      '本机推理端（可选）',
      '本机跑 Strata 推理端时才有用；路径全部可配（留空＝不使用）。与 ComfyUI/Blender 的互斥跟随「出片」组的同机开关。',
      [
        _Field('strata.enabled', '启用本机推理端（开机自启）', 'switch', null, false),
        _Field('strata.pythonPath', 'Python 可执行文件路径', 'text'),
        _Field('strata.launcherPath', 'strata.py（启动脚本）路径', 'text'),
        _Field('strata.modelPath', '模型目录（没有 run 配置时用）', 'text'),
        _Field('strata.dataDir', '数据目录', 'text'),
        _Field('strata.profilePath', 'run 配置（profile）JSON 路径', 'text'),
        _Field('strata.engineLogPath', '引擎日志路径', 'text'),
        _Field('strata.serviceLogPath', '服务日志路径', 'text'),
        _Field('strata.port', '端口（默认 8081）', 'number', null, 8081),
        _Field('strata.access', '共享方式', 'select', ['local', 'lan', 'cloudflare', 'tailscale']),
        _Field('strata.idleMinutes', '空闲多少分钟后卸载模型（进程保留）', 'number', null, 30),
        _Field('strata.comfyUrl', '同机 ComfyUI 地址（互斥判断用）', 'text'),
      ]),
  _Group(
      '访问安全',
      '开源版最小鉴权：设置访问令牌后，**跨机写接口**必须带 Authorization: Bearer；本机回环免校验。'
          '监听地址留空/0.0.0.0＝所有网卡（可被局域网访问），127.0.0.1＝仅本机。',
      [
        _Field('security.apiToken', '访问令牌（留空＝不校验）', 'text'),
        _Field('security.host', '监听地址', 'select', ['', '0.0.0.0', '127.0.0.1']),
      ]),
  _Group(
      '上下文',
      '各智能体的上下文额度与压缩起点。单位＝字符（近似：1 汉字 ≈ 1 token 的保守估计，不是精确 tokenizer 计数）；'
          '导演＝总控、其余为子智能体。**当轮总量＝system + 会话历史（含摘要）+ 本轮注入的事实**：'
          '达到压缩起点由该智能体自己写摘要；仍超上下文上限时，程序把带路径的大块结构化产物降级为「摘要+路径」（可用 read_file 取全文，不静默丢弃），'
          '**仍超则如实停下并升级**（不硬发超限请求）。'
          '另可在设置文件用 agent.context.byAgent / agent.compressAt.byAgent 按智能体 id 覆盖（此处不展开）。'
          '导演停止口径：只要每轮有结构性进展就一直跑（不设固定轮数硬上限）；连续「无进展轮数」没有新产物就如实停下升级。',
      [
        _Field('agent.context.conductor', '导演上下文上限（字符，默认 131072）', 'number', null, 131072),
        _Field('agent.compressAt.conductor', '导演压缩起点（字符，默认 100000）', 'number', null, 100000),
        _Field('agent.context.default', '子智能体上下文上限（字符，默认 65536）', 'number', null, 65536),
        _Field('agent.compressAt.default', '子智能体压缩起点（字符，默认 50000）', 'number', null, 50000),
        _Field('agent.trimFacts', '当轮输入超上限时：大块结构化产物降级为「摘要+路径」（不静默丢弃；关掉则超限直接如实停下）', 'switch', null, true),
        _Field('agent.conductor.stallTurns', '导演连续无进展轮数（默认 6；连续这么多轮没有新产物就如实停下升级）', 'number', null, 6),
        _Field('agent.conductor.maxTurns', '导演轮数上限（0 = 不限制（推荐）；>0 时按段数放大下限 max(值, 12+6×段数)）', 'number', null, 0),
      ]),
  _Group(
      '通知（QQ 机器人）',
      '总控需要你拍板、或者任务崩了的时候，用 QQ 官方机器人推到手机。只推三类事件：'
          '**等你回答 / 等你确认（会把要确认的图和视频当附件发过去）/ 任务崩了**；其余不打扰。'
          '「常驻在线」打开后客户端会挂一条 WebSocket 网关，机器人一直显示在线；关掉就只在发消息时用被动回复窗口。',
      [
        _Field('notify.enabled', '启用通知', 'switch', null, false),
        _Field('notify.provider', '通道', 'select', ['qqbot']),
        _Field('notify.appId', 'AppID', 'text'),
        _Field('notify.clientSecret', 'AppSecret', 'text'),
        _Field('notify.targetType', '发送对象', 'select', ['c2c', 'group']),
        _Field('notify.targetOpenid', '接收人 openid（c2c）/ 群 openid（group）', 'text'),
        _Field('notify.events', '推送事件（逗号分隔：awaiting-answer / gate / crashed）', 'csv'),
        _Field('notify.stayOnline', '机器人常驻在线（WebSocket 网关）', 'switch', null, true),
        _Field('notify.dedupeMs', '去重窗口（毫秒）', 'number', null, 120000),
        _Field('notify.minIntervalMs', '最小发送间隔（毫秒）', 'number', null, 1500),
        _Field('notify.qqPermission', 'QQ 消息权限（full＝落指令并推进 / confirm＝只落指令 / readonly＝只回执）', 'select', ['full', 'confirm', 'readonly']),
        _Field('notify.maxAttachments', '附件最多几个', 'number', null, 3),
        _Field('notify.maxAttachmentBytes', '单个附件大小上限（字节）', 'number', null, 12582912),
      ]),
  _Group('其他', '固定随机种子 / 日志级别 / 在线升级自动检查 / 对话窗轮询间隔 / 夜间全自动测试 / 段循环粗细', [
    _Field('other.seed', '固定随机种子（留空=随机）', 'seed'),
    _Field('other.logLevel', '日志级别', 'select', ['debug', 'info', 'warn', 'error']),
    _Field('update.autoCheck', '更新：自动检查', 'switch', null, true),
    _Field('ui.intervenePollSeconds', '对话窗轮询间隔（秒，默认 4；无新内容自动降频到 15 秒封顶）', 'number', null, 4),
    _Field('gates.autoApprove', '夜间全自动测试（打开＝自检/质检已过的确认卡自动通过，不停下等人；白天关掉）', 'switch', null, false),
    _Field('segment.maxNewPerCall', '段循环一次切几段（默认 1＝只取当前要用的那一段；调大＝循环变粗）', 'number', null, 1),
  ]),
];
