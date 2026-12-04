// agent 名称 / 消息来源的中文化映射（**唯一一份实现**）。
// 会话面板（sessions_panel）、会话翻译（session_mapper）、运行日志（log_mapper）、日志面板都用这一份，
// 避免"同一个东西两处各写一套"漂了。
//
// 消息来源口径（用户要求）：
//   · system   → 「系统」
//   · assistant→ 该会话所属 agent 的中文名（角色提取 / 场景提取 / …）
//   · user     → 子 agent 的 user 消息＝**导演（总控）下达**的 → 「导演」
//                 总控自己的 user 消息按结构再分：【用户原文】→「用户」、【上一轮工具结果】→「工具结果」、其余→「系统注入」
//   · summary  → 「历史摘要」；fact → 「事实」
const Map<String, String> _agentNames = {
  'roles': '角色提取',
  // 内容/结构两步拆分（materials.js）：会话文件是 roles_content / roles_struct
  'roles:content': '角色·内容',
  'roles:struct': '角色·结构',
  'scenes': '场景提取',
  'scenes:content': '场景·内容',
  'scenes:struct': '场景·结构',
  'props': '道具提取',
  'props:content': '道具·内容',
  'props:struct': '道具·结构',
  'segment': '分段',
  'segment:cut': '分段·切段',
  'segment:annotate': '分段·标注',
  'script': '编剧',
  // 剧本分步产出（scriptProject.js）：每步一个独立会话
  'script:strategy': '剧本·策略',
  'script:skeleton': '剧本·骨架',
  'script:events': '剧本·事件',
  'script:insert': '剧本·补写',
  'style': '美术总监',
  'sound': '声音设计师',
  'sound:patch': '声线修补',
  'dialogue': '台词归属',
  'transitions': '转场设计',
  'enrich': '段内细化',
  'enrich:refs': '选参考图',
  'enrich:acting': '表演细化',
  'qc:extract': '提取质检',
  'qc:segment': '段产物质检',
  'qc:segment.fix': '段产物质检·改词',
  'qc:video': '成片校验',
  'qc:image': '参考图质检',
  'qc:transitions': '转场质检',
  // 段内镜头设计三环节（shots.js）
  'shots:cand': '段内镜头方案',
  'shots:review': '段内镜头评审',
  'shots:director': '段内镜头定稿',
  'conductor': '总控（导演）',
  'media': '媒体层',
  // 3D 预演流水线（会话文件名：previs_xxx / previs_video.assemble_mv…）
  'previs:inventory': '预演清单',
  'previs:space.layout': '3D 布局',
  'previs:space': '3D 尺寸与颜色',
  // 看图就地追加一处体量（门/窗/门框…）：只追加 + 只重渲，不整场重做
  'previs:space.add': '3D 补建',
  // 检查机位 + 人物站位（2026-10-27 合成一步）
  'previs:placement': '预演机位与站位',
  // 本轮看图自检（体量/机位/站位一次核完；模型自己判定要不要第二轮）
  'previs:review': '预演复核',
  'previs:qc': '白模质检',
  'previs:shots': '预演镜头方案',
  'previs:blocking': '预演走位',
  'previs:shots.review': '预演镜头评审',
  'previs:video.scene': '预演·空间光线',
  'previs:video.performance': '预演·表演',
  'previs:video.voice': '预演·声线台词',
  'previs:video.assemble': '预演·出片提示词',
  // 位置关系图视觉校验（positionMap.js）
  'position:qc': '位置图质检',
  // 记录员（recorder.js：复核/记录，不推进流水线）
  'ops:recorder': '记录员',
};

/// 会话文件名把 id 里的 `:` 安全化成 `_`（服务端 lib/paths.js:sessionFile → safeName），
/// 故会话列表 / 会话来源拿到的是 `qc_extract`、`sound_patch` 这种形态。
/// 这里**从同一张表派生**还原（不另立第二份名称表）：有 `:` 的键同时登记其下划线形态。
final Map<String, String> _agentNamesBySessionId = {
  for (final e in _agentNames.entries)
    if (e.key.contains(':')) e.key.replaceAll(':', '_'): e.value,
};

/// 内部：id → 中文名（认不出返回空串）。同时认「规范 id（qc:segment）」与「会话文件名形态（qc_segment）」。
String _lookupAgentName(String key) => _agentNames[key] ?? _agentNamesBySessionId[key] ?? '';

/// 去掉会话文件尾部的**运行 id**（同一 agent 每次 run 一个文件：`previs_video.assemble_mvl36kf2hhzq`；
/// 运行时传给 agentSession 的原 id 则是 `previs:video.assemble:mvl36kf2hhzq`）。两种分隔符都要认。
/// 运行 id 都以 `mv` 开头（如 mvl36kf2hhzq / mvlyjr），长度 ≥6。
String _stripRunTag(String key) =>
    key.replaceFirst(RegExp(r'[_:]mv[0-9a-z]{4,}$', caseSensitive: false), '');

/// 会话 id → 规范 id（会话列表 `/api/jobs/<id>/sessions` 给的是**文件名**形态）。
/// 例：`previs_shots_2_mvl54iwubu3m` → `previs:shots:2`；`previs_video.assemble_mv…` → `previs:video.assemble`。
String _canonicalSessionId(String raw) {
  final s = _stripRunTag(raw.trim());
  // 文件名只把 `:` 换成 `_`（点保留）→ 把第一段 `xxx_` 还原成 `xxx:`；认不出就原样返回。
  for (final k in _agentNames.keys) {
    final sessionForm = k.replaceAll(':', '_');
    if (s == sessionForm) return k;
  }
  return s;
}

/// agent id → 中文名；认不出的原样返回（如实，不假装认识）。
String agentName(String id) {
  final key = id.trim();
  if (key.isEmpty) return '未知智能体';
  String name = _lookupAgentName(key);
  if (name.isEmpty) {
    final canon = _canonicalSessionId(key);
    if (canon != key) name = _lookupAgentName(canon);
  }
  // 多方案会话：`previs_shots_scene_1_mv…` / `previs_shots_1_mv…`（每套方案一个会话）——
  // 按"第 N 套"标出来，别把编号吞掉。
  if (name.isEmpty) {
    final multi = RegExp(r'^previs[_:]shots[_:](?:scene[_:])?(\d+)$').firstMatch(_stripRunTag(key));
    if (multi != null) name = '预演镜头方案（第 ${multi.group(1)} 套）';
  }
  // 走位同样按套开会话：`previs_blocking_scene_1_mv…`
  if (name.isEmpty) {
    final blk = RegExp(r'^previs[_:]blocking[_:](?:scene[_:])?(\d+)$').firstMatch(_stripRunTag(key));
    if (blk != null) name = '预演走位（第 ${blk.group(1)} 套）';
  }
  // 分集剧本：`script_ep-3_mv…`（每次一集一个会话）——按"第 N 集"标出来。
  if (name.isEmpty) {
    final ep = RegExp(r'^script[_:]ep-(\d+)$').firstMatch(_stripRunTag(key));
    if (ep != null) name = '剧本·第 ${ep.group(1)} 集';
  }
  return name.isEmpty ? key : name;
}

/// 「中文名 · 原始 id」（原始 id 供对照日志）；认不出的只给原样 id（不假装认识）。
String agentLabel(String id) {
  final key = id.trim();
  if (key.isEmpty) return '未知智能体';
  final name = agentName(key);
  return name == key ? key : '$name · $key';
}

/// 「待处置事项」的事件分类（服务端 lib/jobSummary.js:deriveAttention 的 kind）→ 人话（唯一一份）；
/// 认不出的原样返回。
const Map<String, String> _attentionKindLabels = {
  'conductor-escalated': '总控升级',
  'qc-escalation': '质检升级',
};

String attentionKindLabel(String kind) {
  final key = kind.trim();
  if (key.isEmpty) return '';
  return _attentionKindLabels[key] ?? key;
}

/// 闸门/段循环里的 scope → 人话（唯一一份）：`seg-3` → 「第 3 段」。
/// 场景名、任务级 scope（空串）等**原样返回**（它们本来就是中文/没说谁）。
String gateScopeLabel(String scope) {
  final s = scope.trim();
  final m = RegExp(r'^seg-(\d+)$', caseSensitive: false).firstMatch(s);
  if (m != null) return '第 ${m.group(1)} 段';
  return s;
}

// 参考图类别（refs.json 的 type / RefImage.type）→ 人话（唯一一份；界面别直接显示英文枚举）
const Map<String, String> _refTypeNames = {
  'character': '角色定妆图',
  'scene': '场景底图',
  'prop': '道具单品图',
  'transition': '转场图',
  'layout': '位置关系图',
  'prevTail': '上一段尾帧',
  'upload': '用户上传素材',
  'file': '直接文件',
};

String refTypeName(String type) {
  final k = type.trim();
  if (k.isEmpty) return '';
  return _refTypeNames[k] ?? k;
}

/// 一条会话消息的「谁发的」标签（唯一口径）。
String messageSourceLabel({required String agent, required String role, required String text}) {
  switch (role) {
    case 'system':
      return '系统';
    case 'assistant':
      return agentName(agent);
    case 'summary':
      return '历史摘要';
    case 'fact':
      return '事实';
    case 'user':
      if (agent != 'conductor') return '导演';
      final t = text.trimLeft();
      if (t.startsWith('【用户原文】')) return '用户';
      if (t.startsWith('【用户指令】')) return '用户';
      if (t.startsWith('【上一轮工具结果】')) return '工具结果';
      return '系统注入';
    default:
      return role.isEmpty ? '未知' : role;
  }
}
