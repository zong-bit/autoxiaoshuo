// 数据模型：只承接 v2 只读服务端返回的 JSON 形状（**不造内容、不补默认真值**）。
// 字段缺了就是空串/空列表/0，界面据此如实显示"没有"。
import 'dart:typed_data';

/// 本地选中的文件（桌面有 path；Web 只有 bytes）。上传时按平台取对应字段。
class LocalPick {
  const LocalPick({required this.name, this.path = '', this.bytes});
  final String name;
  final String path;
  final Uint8List? bytes;
}

class RefImage {
  RefImage({required this.type, required this.name, required this.imageId, required this.file, required this.ready, this.source = '', this.bytes = 0});
  final String type;
  final String name;
  final String imageId;
  final String file; // 相对 job 根的路径；空＝该参考图未出图
  final bool ready;
  final String source; // "user"＝用户提供的参考图；空/其它＝agent 生成
  final int bytes; // 文件字节数（缓存钥匙：图被覆盖重出后 URL 变，客户端才会重新拉新图）

  bool get isUser => source == 'user';

  factory RefImage.fromJson(Map<String, dynamic> j) => RefImage(
        type: (j['type'] ?? '').toString(),
        name: (j['name'] ?? '').toString(),
        imageId: (j['imageId'] ?? '').toString(),
        file: (j['file'] ?? '').toString(),
        ready: j['ready'] == true,
        source: (j['source'] ?? '').toString(),
        bytes: (j['bytes'] as num?)?.toInt() ?? 0,
      );
}

// 段号展示（**唯一口径**，与服务端 paths.segLabel 一致）：
//   拆段后段号是 12.1 / 12.2 → 显示 `12-1` / `12-2`；整数仍是 `12`。
String segNoLabel(num? n) {
  if (n == null) return '';
  final s = n.toString();
  final parts = s.split('.');
  if (parts.length == 2 && parts[1].isNotEmpty) {
    return '${parts[0]}-${parts[1].split('').join('-')}';
  }
  return s;
}

class Segment {
  Segment({
    required this.index,
    required this.scene,
    required this.estSeconds,
    required this.stage,
    required this.stageLabel,
    required this.step,
    required this.phase,
    required this.phaseLabel,
    required this.phaseReasons,
    required this.hasPrompt,
    required this.hasVideo,
    required this.hasTail,
    required this.refsReady,
    required this.videoRel,
    required this.images,
    this.draftTier,
    this.finalTier,
  });
  final num index;
  String get label => segNoLabel(index);
  final String scene;
  final num? estSeconds;
  final String stage; // segmented / refined / images / video / tail
  final String stageLabel; // 中文说明
  final String step; // 服务端给的原始描述
  final String phase; // 统一阶段：segmented / acting / refined / ready / rendered / review
  final String phaseLabel; // 统一阶段的中文名（与后端 segmentStage.js 同一口径）
  final List<String> phaseReasons; // 为什么是这个阶段（只记结构原因）
  final bool hasPrompt;
  final bool hasVideo;
  final bool hasTail;
  final bool? refsReady;
  final String videoRel; // 成片（正片档）相对路径；空＝无成片
  final List<RefImage> images;
  final SegmentTier? draftTier; // 草稿档状态（哪档出了、分辨率/步数）
  final SegmentTier? finalTier; // 正片档状态（成片）

  factory Segment.fromJson(Map<String, dynamic> j) {
    final has = (j['has'] as Map?) ?? const {};
    final files = (j['files'] as Map?) ?? const {};
    final raw = (j['images'] as List?) ?? const [];
    final tiers = (j['tiers'] as Map?) ?? const {};
    SegmentTier? tierOf(String key) {
      final value = tiers[key];
      return value is Map ? SegmentTier.fromJson(Map<String, dynamic>.from(value)) : null;
    }
    return Segment(
      index: (j['index'] as num?) ?? 0,
      scene: (j['scene'] ?? '').toString(),
      estSeconds: j['estSeconds'] as num?,
      stage: (j['stage'] ?? '').toString(),
      stageLabel: (j['stageLabel'] ?? '').toString(),
      step: (j['step'] ?? '').toString(),
      phase: (j['phase'] ?? '').toString(),
      phaseLabel: (j['phaseLabel'] ?? '').toString(),
      phaseReasons: ((j['phaseReasons'] as List?) ?? const []).map((e) => e.toString()).toList(),
      hasPrompt: has['prompt'] == true,
      hasVideo: has['video'] == true,
      hasTail: has['tail'] == true,
      refsReady: has['refsReady'] as bool?,
      videoRel: (files['video'] ?? '').toString(),
      images: raw.map((e) => RefImage.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      draftTier: tierOf('draft'),
      finalTier: tierOf('final'),
    );
  }
}

// 出片一档（草稿 / 正片）在某段的状态：产物在不在 + 该档倍率/步数 + 对应模板节点号 + 文件字节数。
class SegmentTier {
  SegmentTier({
    required this.tier,
    required this.exists,
    required this.megapixels,
    required this.width,
    required this.height,
    required this.approxPixels,
    required this.aspectRatio,
    required this.steps,
    required this.file,
    required this.resolutionNode,
    required this.stepsNode,
    required this.legacyFile,
    required this.bytes,
    required this.legacyBytes,
  });
  final String tier; // draft / final
  final bool exists; // 该档产物是否已落盘
  final double megapixels; // 该档倍率（权威口径）
  final int width; // 由倍率 × 画幅换算的近似像素
  final int height;
  final String approxPixels; // "1024×576"
  final String aspectRatio; // "16:9"
  final int steps;
  final String file; // 该档产物相对路径（video.draft.mp4 / video.final.mp4）
  final String resolutionNode; // 该档倍率写进的模板节点（草稿 26 / 正片 27）
  final String stepsNode; // 该档步数写进的模板节点（草稿 22 / 正片 23）
  final String legacyFile; // 历史回退文件（老任务 video.mp4），空＝无
  final int bytes; // 该档产物字节数（未产出＝0）
  final int legacyBytes; // 历史回退文件字节数

  factory SegmentTier.fromJson(Map<String, dynamic> j) {
    final w = (j['width'] as num?)?.toInt() ?? 0;
    final h = (j['height'] as num?)?.toInt() ?? 0;
    return SegmentTier(
      tier: (j['tier'] ?? '').toString(),
      exists: j['exists'] == true,
      megapixels: (j['megapixels'] as num?)?.toDouble() ?? 0,
      width: w,
      height: h,
      approxPixels: (j['approxPixels'] ?? (w > 0 ? '$w×$h' : '')).toString(),
      aspectRatio: (j['aspectRatio'] ?? '').toString(),
      steps: (j['steps'] as num?)?.toInt() ?? 0,
      file: (j['file'] ?? '').toString(),
      resolutionNode: (j['resolutionNode'] ?? '').toString(),
      stepsNode: (j['stepsNode'] ?? '').toString(),
      legacyFile: (j['legacyFile'] ?? '').toString(),
      bytes: (j['bytes'] as num?)?.toInt() ?? 0,
      legacyBytes: (j['legacyBytes'] as num?)?.toInt() ?? 0,
    );
  }
}

class Job {
  Job({
    required this.id,
    required this.mtime,
    required this.hasStory,
    required this.sessionCount,
    required this.segmented,
    required this.segmentError,
    required this.videoCount,
    required this.segments,
    this.running = false,
    this.preparing = false,
    this.storyStartTime = '',
    this.storyStartTimeSpecified = false,
    this.stopReason,
    this.directives = const [],
    this.pendingDirectiveCount = 0,
    this.attention = const [],
    this.handling = const [],
    this.gates = const [],
    this.pendingGateCount = 0,
  });
  final String id;
  final String mtime;
  final bool hasStory;
  final int sessionCount;
  final bool segmented;
  final String segmentError; // 未分段时的原因（服务端如实给）
  final int videoCount;
  final List<Segment> segments;
  final bool running; // 该任务的总控当前是否在跑（服务端如实给）
  final bool preparing; // 总控没在跑、但后台准备链/出片任务还在干（服务端如实给）
  final String storyStartTime; // 任务级「正文起始时间」（用户指定；空＝未指定）
  final bool storyStartTimeSpecified;
  final JobStopReason? stopReason; // 停止原因（只读，复用既有事件）
  final List<JobDirective> directives; // 人工「介入」指令
  final int pendingDirectiveCount; // 未消费（待下一轮总控带上）的指令数
  final List<JobAttention> attention; // 待处置事项（升级事件，只读）
  final List<JobHandling> handling; // 处理链（质检结论 → 之后有没有重出；只读）
  final List<JobGate> gates; // 分步确认：待确认卡（通过 / 让模型改 / 驳回）
  final int pendingGateCount; // 待确认的工序数（>0 = 已停下等人；客户端响闹钟提醒）

  int get segmentCount => segments.length;

  factory Job.fromJson(Map<String, dynamic> j) {
    final raw = (j['segments'] as List?) ?? const [];
    final dirRaw = (j['directives'] as Map?) ?? const {};
    final dirItems = (dirRaw['items'] as List?) ?? const [];
    return Job(
      id: (j['id'] ?? '').toString(),
      mtime: (j['mtime'] ?? '').toString(),
      hasStory: j['hasStory'] == true,
      sessionCount: (j['sessionCount'] as num?)?.toInt() ?? 0,
      segmented: j['segmented'] == true,
      segmentError: (j['segmentError'] ?? '').toString(),
      videoCount: (j['videoCount'] as num?)?.toInt() ?? 0,
      segments: raw.map((e) => Segment.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      running: j['running'] == true,
      preparing: j['preparing'] == true,
      storyStartTime: (j['storyStartTime'] ?? '').toString(),
      storyStartTimeSpecified: j['storyStartTimeSpecified'] == true,
      stopReason: j['stopReason'] is Map ? JobStopReason.fromJson(Map<String, dynamic>.from(j['stopReason'] as Map)) : null,
      directives: dirItems.map((e) => JobDirective.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      pendingDirectiveCount: (dirRaw['pendingCount'] as num?)?.toInt() ?? 0,
      attention: ((j['attention'] as List?) ?? const []).map((e) => JobAttention.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      handling: ((j['handling'] as List?) ?? const []).map((e) => JobHandling.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      gates: ((((j['gates'] as Map?) ?? const {})['items'] as List?) ?? const [])
          .map((e) => JobGate.fromJson(Map<String, dynamic>.from(e as Map)))
          .toList(),
      pendingGateCount: ((((j['gates'] as Map?) ?? const {})['pendingCount']) as num?)?.toInt() ?? 0,
    );
  }
}

// 停止原因（服务端从 log 事件如实推出来；拿不到就是"未记录"）。
class JobStopReason {
  JobStopReason({required this.running, required this.stopped, required this.code, required this.label, required this.reason, required this.at});
  final bool running;
  final bool stopped;
  final String code;
  final String label; // 人话短标：已完成 / 已取消 / 总控已停下 / 未记录运行结论 …
  final String reason; // 详细原因（升级/崩溃原文）
  final String at;
  factory JobStopReason.fromJson(Map<String, dynamic> j) => JobStopReason(
        running: j['running'] == true,
        stopped: j['stopped'] == true,
        code: (j['code'] ?? '').toString(),
        label: (j['label'] ?? '').toString(),
        reason: (j['reason'] ?? '').toString(),
        at: (j['at'] ?? '').toString(),
      );
}

// 人工「介入」指令（落盘 + 下一轮总控输入带上）。
class JobDirective {
  JobDirective({required this.id, required this.text, required this.at, required this.by, required this.consumedAt});
  final String id;
  final String text;
  final String at;
  final String by;
  final String consumedAt;
  bool get pending => consumedAt.isEmpty;
  factory JobDirective.fromJson(Map<String, dynamic> j) => JobDirective(
        id: (j['id'] ?? '').toString(),
        text: (j['text'] ?? '').toString(),
        at: (j['at'] ?? '').toString(),
        by: (j['by'] ?? '').toString(),
        consumedAt: (j['consumedAt'] ?? '').toString(),
      );
}

// 人 ↔ 总控的**对话**消息（GET /api/jobs/<id>/conversation，来源 conversation.jsonl，唯一一份）。
// by：user（你说的话）/ conductor（总控的回答）。
class ConvMessage {
  ConvMessage({required this.at, required this.by, required this.text, required this.round});
  final String at;
  final String by;
  final String text;
  final int round;
  bool get isYou => by == 'user';
  factory ConvMessage.fromJson(Map<String, dynamic> j) => ConvMessage(
        at: (j['at'] ?? '').toString(),
        by: (j['by'] ?? '').toString(),
        text: (j['text'] ?? '').toString(),
        round: (j['round'] as num?)?.toInt() ?? 0,
      );
}

// 闸门产物（服务端 lib/gates.js 存的结构：{kind, path, editTarget}）。
// 客户端据此把「已出图」的图**直接显示在确认卡上**（用户 2026-10-11：光说「已出图，请确认」却看不到图）。
class JobArtifact {
  JobArtifact({
    required this.kind, required this.path, required this.editTarget,
    this.bytes = 0, this.scene = '', this.note = '',
  });
  final String kind; // image …
  final String path; // 任务目录内相对路径（如 images/character-高个赏金猎人.png、segments/1/frame.png）
  final String editTarget; // 改哪（角色名 / 段号…；可为空）
  final int bytes; // 文件字节数（缓存钥匙：图被覆盖重出后 URL 变，客户端才会重新拉新图）
  final String scene; // 这张图属于哪个场景（闸门产物里有；用于卡片标题，避免多张 scene.png 分不清）
  final String note; // 产物备注（例：场景图九宫格）
  bool get isImage => kind == 'image' && path.isNotEmpty;
  // 视频产物（3D 预演视频卡的 `kind:"video"`）：确认卡上必须**能点开看**——
  //   只认图片时，视频卡会变成"什么都不显示，完事还弹出来让我确认"（用户 2026-10-21 报障）。
  bool get isVideo => kind == 'video' && path.isNotEmpty;
  factory JobArtifact.fromJson(Map<String, dynamic> j) => JobArtifact(
        kind: (j['kind'] ?? '').toString(),
        path: (j['path'] ?? '').toString(),
        editTarget: (j['editTarget'] ?? '').toString(),
        bytes: (j['bytes'] as num?)?.toInt() ?? 0,
        scene: (j['scene'] ?? '').toString(),
        note: (j['note'] ?? '').toString(),
      );
}

// 分步确认闸门（Gate，用户 2026-10-10）：某道工序产出后建的「待确认卡」。
// status：pending（等你确认）/ approved（你已通过）/ revise（你要求改）/ rejected（你驳回）。
class JobGate {
  JobGate({
    required this.gateId,
    required this.step,
    required this.scope,
    required this.status,
    required this.explain,
    required this.note,
    required this.askedAt,
    required this.decidedAt,
    this.artifacts = const [],
  });
  final String gateId;
  final String step; // video / scene_image / storyboard_image / previs …
  final String scope; // 针对谁（如 seg-3 / 场景名）
  final String status;
  final String explain; // 给人看的一句说明
  final String note; // 人的批注原文
  final String askedAt;
  final String decidedAt;
  final List<JobArtifact> artifacts; // 该工序的产物（图等）——确认卡上要**看得见**

  List<JobArtifact> get imageArtifacts => artifacts.where((a) => a.isImage).toList();
  List<JobArtifact> get videoArtifacts => artifacts.where((a) => a.isVideo).toList();
  // 既不是图也不是视频的产物（如清单/文本）：也要在卡上如实列出来，不许静默留白。
  List<JobArtifact> get otherArtifacts => artifacts.where((a) => !a.isImage && !a.isVideo && a.path.isNotEmpty).toList();

  bool get pending => status == 'pending';
  String get stepLabel {
    switch (step) {
      case 'positions':
        return '站位/机位';
      case 'video':
        return '成片';
      // 段循环的"准备包"：一张卡里含提示词/参考图/镜头表/机位/预演（用户 2026-10-22 定）。
      case 'segment-ready':
        return '本段准备确认';
      case 'scene_image':
        return '场景图';
      case 'previs_scenes':
        return '场景图（批量）';
      case 'character_image':
        return '角色定妆图';
      case 'prop_image':
        return '道具单品图';
      case 'frame_image':
        return '开场锚/起始帧';
      // 镜头参考图（字段 storyboard，旧称"分镜图"）——别与"段内镜头 [Shot N]"混。
      case 'storyboard_image':
        return '镜头参考图';
      case 'previs':
        return '3D 预演';
      case 'previs_model':
        return '3D 白模';
      case 'previs_video':
        return '3D 预演视频';
      default:
        return step.isEmpty ? '工序' : step;
    }
  }

  factory JobGate.fromJson(Map<String, dynamic> j) => JobGate(
        gateId: (j['gateId'] ?? '').toString(),
        step: (j['step'] ?? '').toString(),
        scope: (j['scope'] ?? '').toString(),
        status: (j['status'] ?? '').toString(),
        explain: (j['explain'] ?? '').toString(),
        note: (j['note'] ?? '').toString(),
        askedAt: (j['askedAt'] ?? '').toString(),
        decidedAt: (j['decidedAt'] ?? '').toString(),
        artifacts: ((j['artifacts'] as List?) ?? const [])
            .whereType<Map>()
            .map((m) => JobArtifact.fromJson(Map<String, dynamic>.from(m)))
            .toList(),
      );
}

// 待处置事项（只读：总控升级 / 质检升级事件）。
class JobAttention {
  JobAttention({required this.kind, required this.at, required this.segment, required this.text, required this.agent});
  final String kind;
  final String at;
  final num? segment;
  final String text;
  final String agent;
  factory JobAttention.fromJson(Map<String, dynamic> j) => JobAttention(
        kind: (j['kind'] ?? '').toString(),
        at: (j['at'] ?? '').toString(),
        segment: j['segment'] as num?,
        text: (j['text'] ?? '').toString(),
        agent: (j['agent'] ?? '').toString(),
      );
}

// 一条质检结论之后的**重出结果**（服务端 handlingChain.buildChain 算好；只做结构，不解读内容）。
class HandlingReout {
  HandlingReout({required this.done, required this.ok, required this.count, required this.at, required this.detail});
  final bool done; // 质检结论之后有没有发生对应的重出（call_media 图/片）
  final bool ok; // 重出是否成功（done=true 才有意义）
  final int count; // 重出次数
  final String at; // 最近一次重出时间（ISO）
  final String detail; // 人话详情（服务端给；如"已重出（第 3 段正片出片）"）
  factory HandlingReout.fromJson(Map<String, dynamic> j) => HandlingReout(
        done: j['done'] == true,
        ok: j['ok'] == true,
        count: (j['count'] as num?)?.toInt() ?? 0,
        at: (j['at'] ?? '').toString(),
        detail: (j['detail'] ?? '').toString(),
      );
}

// 总控对"质检升级"的**裁决**（服务端 record_decision 落盘；没有＝还没裁决）。
// 为什么要它：裁决此前只在总控自己那段话里，客户端只能显示 ⚠️「尚未重出」，
// 分不清"总控已裁决接受"和"根本没人管"（用户 2026-10-07 报障）。
class HandlingDecision {
  HandlingDecision({required this.decision, required this.reason, required this.at});
  final String decision; // accept（接受现状、不重出）/ rerender（要重出）
  final String reason; // 依据（服务端强制非空）
  final String at; // 裁决时间（ISO）

  factory HandlingDecision.fromJson(Map<String, dynamic> j) => HandlingDecision(
        decision: (j['decision'] ?? '').toString(),
        reason: (j['reason'] ?? '').toString(),
        at: (j['at'] ?? '').toString(),
      );
}

// 「处理链」一条：某段/某产物 → 质检结论（含升级条目）→ 之后有没有重出（**尚未重出会如实留空**）→ 总控裁决（有无）。
class JobHandling {
  JobHandling({
    required this.segment,
    required this.agent,
    required this.status,
    required this.targetLabel,
    required this.summary,
    required this.verdictAt,
    required this.escalations,
    required this.reout,
    required this.decision,
  });
  final num? segment; // 关联的段号（图类产物可能为 null）
  final String agent; // 哪个质检（如 qc:video）
  final String status; // pass / fixed / escalated
  final String targetLabel; // 针对的产物（如「第 3 段正片」「角色图「宗馨薇」」）
  final String summary; // 质检结论摘要
  final String verdictAt; // 质检结论时间（ISO）
  final List<JobAttention> escalations; // 升级条目（复用同一小模型）
  final HandlingReout reout;
  final HandlingDecision? decision; // 总控裁决（null＝还没裁决）

  factory JobHandling.fromJson(Map<String, dynamic> j) => JobHandling(
        segment: j['segment'] as num?,
        agent: (j['agent'] ?? '').toString(),
        status: (j['status'] ?? '').toString(),
        targetLabel: (j['targetLabel'] ?? '').toString(),
        summary: (j['summary'] ?? '').toString(),
        verdictAt: (j['verdictAt'] ?? '').toString(),
        escalations: ((j['escalations'] as List?) ?? const [])
            .map((e) => Map<String, dynamic>.from(e as Map))
            .map((m) => JobAttention(kind: 'escalation', at: '', segment: null, text: '${m['problem'] ?? ''}（${m['needs'] ?? ''}）', agent: (m['needs'] ?? '').toString()))
            .toList(),
        reout: j['reout'] is Map ? HandlingReout.fromJson(Map<String, dynamic>.from(j['reout'] as Map)) : HandlingReout(done: false, ok: false, count: 0, at: '', detail: ''),
        decision: j['decision'] is Map ? HandlingDecision.fromJson(Map<String, dynamic>.from(j['decision'] as Map)) : null,
      );
}

// —— 工作台「agent 分组 + 段循环」状态（GET /api/jobs/<id>/pipeline；服务端 lib/pipelineStatus.js）——
// 某个具体 agent 的思考开关（一行可能对应多个 agent，例如「白模」＝清单/布局/尺寸/机位/复核/质检）。
class PipelineThinking {
  PipelineThinking({required this.id, required this.on});
  final String id;
  final bool on;
  factory PipelineThinking.fromJson(Map<String, dynamic> j) => PipelineThinking(
        id: (j['id'] ?? '').toString(),
        on: j['on'] == true,
      );
}

class PipelineAgent {
  PipelineAgent({
    required this.id,
    required this.label,
    required this.state,
    required this.thinking,
    required this.thinkingIds,
    required this.phase,
    required this.lastAt,
    required this.reworks,
    required this.count,
    required this.segment,
    required this.scene,
    required this.live,
  });
  final String id;
  final String label;
  final String state;
  final bool? thinking;
  final List<PipelineThinking> thinkingIds;
  final String phase;
  final String lastAt;
  final int reworks;
  final int count;
  final num? segment; // 这个 agent 最近在处理的段号（没有则为 null）
  final String scene; // 最近处理的场景名（可能为空）
  final bool live; // 此刻是否正在实时输出

  bool get isActive => state == 'active';
  // running＝此刻真的在跑（呼吸灯）；active＝本轮跑过、现在已经收工（静态、比 running 淡）。
  bool get isRunning => state == 'running';
  bool get isAlive => isActive || isRunning;
  bool get isRework => state == 'rework';

  factory PipelineAgent.fromJson(Map<String, dynamic> j) => PipelineAgent(
        id: (j['id'] ?? '').toString(),
        label: (j['label'] ?? '').toString(),
        state: (j['state'] ?? 'idle').toString(),
        thinking: j['thinking'] is bool ? j['thinking'] as bool : null,
        thinkingIds: ((j['thinkingIds'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => PipelineThinking.fromJson(Map<String, dynamic>.from(e)))
            .toList(),
        phase: (j['phase'] ?? '').toString(),
        lastAt: (j['lastAt'] ?? '').toString(),
        reworks: (j['reworks'] as num?)?.toInt() ?? 0,
        count: (j['count'] as num?)?.toInt() ?? 0,
        segment: j['segment'] as num?,
        scene: (j['scene'] ?? '').toString(),
        live: j['live'] == true,
      );
}

class PipelineGroup {
  PipelineGroup({required this.id, required this.label, required this.note, required this.agents});
  final String id;
  final String label;
  final String note;
  final List<PipelineAgent> agents;

  factory PipelineGroup.fromJson(Map<String, dynamic> j) => PipelineGroup(
        id: (j['id'] ?? '').toString(),
        label: (j['label'] ?? '').toString(),
        note: (j['note'] ?? '').toString(),
        agents: ((j['agents'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => PipelineAgent.fromJson(Map<String, dynamic>.from(e)))
            .toList(),
      );
}

class PipelineStep {
  PipelineStep({required this.id, required this.label, required this.state, required this.done, required this.current, required this.count});
  final String id;
  final String label;
  final String state;
  final bool done;
  final bool current;
  final int count;

  factory PipelineStep.fromJson(Map<String, dynamic> j) => PipelineStep(
        id: (j['id'] ?? '').toString(),
        label: (j['label'] ?? '').toString(),
        state: (j['state'] ?? 'idle').toString(),
        done: j['done'] == true,
        current: j['current'] == true,
        count: (j['count'] as num?)?.toInt() ?? 0,
      );
}

// 「卡住的环节」一条：同一段同一环节连续失败 ≥3 次（服务端判好的结构事实）。
// 为什么要它（用户 2026-11-17）：面板不能只说"后台在跑"，要说清**哪个环节卡了、为什么卡**。
class PipelineBlocked {
  PipelineBlocked({required this.segment, required this.stage, required this.reason, required this.count, required this.lastAt});
  final num? segment; // 段号（拿不到为 null）
  final String stage; // 环节（目前只有 prepare；后端后续可能扩展，界面按标签表显示）
  final String reason; // 具体原因原文（如「previs:shots：走位几何校验未通过…」）
  final int count; // 连续失败次数
  final String lastAt; // 最近一次失败时间（ISO）

  factory PipelineBlocked.fromJson(Map<String, dynamic> j) => PipelineBlocked(
        segment: j['segment'] as num?,
        stage: (j['stage'] ?? '').toString(),
        reason: (j['reason'] ?? '').toString(),
        count: (j['count'] as num?)?.toInt() ?? 0,
        lastAt: (j['lastAt'] ?? '').toString(),
      );
}

// 每段每环节最近一次状态：用来在跑着的节点下面显示「已跑多久」（用户 2026-11-17）。
// state：running / queued / done / failed / blocked；startedAt 是本环节开始时间（算时长用）。
class PipelineStage {
  PipelineStage({
    required this.segment,
    required this.scene,
    required this.stage,
    required this.state,
    required this.reason,
    required this.startedAt,
    required this.elapsedMs,
    required this.at,
  });
  final num? segment;
  final String scene;
  final String stage; // segment / prepare / prompt / draft / final / acting / shotlist …
  final String state;
  final String reason;
  final String startedAt; // ISO；空＝拿不到开始时间（界面就不显示时长）
  final int elapsedMs; // 服务端算的已跑毫秒（客户端仍按 startedAt 重算，轮询时更实时）
  final String at; // 最近一次状态时间（ISO）

  bool get isRunning => state == 'running';

  factory PipelineStage.fromJson(Map<String, dynamic> j) => PipelineStage(
        segment: j['segment'] as num?,
        scene: (j['scene'] ?? '').toString(),
        stage: (j['stage'] ?? '').toString(),
        state: (j['state'] ?? '').toString(),
        reason: (j['reason'] ?? '').toString(),
        startedAt: (j['startedAt'] ?? '').toString(),
        elapsedMs: (j['elapsedMs'] as num?)?.toInt() ?? 0,
        at: (j['at'] ?? '').toString(),
      );
}

// 3D 建模队列（用户 2026-11-18）：建模是串行大任务，「正在建谁 / 还排着谁 / 谁缺参考图」要一眼看到。
// 服务端只给结构事实（lib/modelingQueue.js）；缺字段（老后端）→ 全默认空，界面不崩也不显示这一块。
class ModelingQueueItem {
  ModelingQueueItem({required this.scene, required this.hasRef});
  final String scene;
  final bool hasRef;

  factory ModelingQueueItem.fromJson(Map<String, dynamic> j) => ModelingQueueItem(
        scene: (j['scene'] ?? '').toString(),
        hasRef: j['hasRef'] == true,
      );
}

class ModelingQueue {
  const ModelingQueue({
    this.serial = 1,
    this.running = const [],
    this.queued = const [],
    this.missingRefs = const [],
    this.modeled = const [],
    this.countRunning = 0,
    this.countQueued = 0,
    this.countMissingRefs = 0,
    this.countModeled = 0,
    this.countTotal = 0,
  });
  final int serial; // 并发上限：1＝串行
  final List<String> running; // 正在建（在建模任务里）
  final List<ModelingQueueItem> queued; // 未建完、不在建（剧本顺序）
  final List<String> missingRefs; // 未建完且没有参考图（永远建不了，要人补图）
  final List<String> modeled; // 已建完
  final int countRunning;
  final int countQueued;
  final int countMissingRefs;
  final int countModeled;
  final int countTotal;

  bool get hasData => countTotal > 0 || running.isNotEmpty || queued.isNotEmpty;

  factory ModelingQueue.fromJson(Map<String, dynamic> j) {
    final counts = (j['counts'] as Map?) ?? const {};
    List<String> names(String key) => ((j[key] as List?) ?? const [])
        .map((e) => (e ?? '').toString())
        .where((s) => s.isNotEmpty)
        .toList();
    final queued = ((j['queued'] as List?) ?? const [])
        .whereType<Map>()
        .map((e) => ModelingQueueItem.fromJson(Map<String, dynamic>.from(e)))
        .toList();
    int n(String key) => (counts[key] as num?)?.toInt() ?? 0;
    return ModelingQueue(
      serial: (j['serial'] as num?)?.toInt() ?? 1,
      running: names('running'),
      queued: queued,
      missingRefs: names('missingRefs'),
      modeled: names('modeled'),
      // counts 缺失时用列表长度兜底（老后端/半截数据也不显示成 0）。
      countRunning: counts.containsKey('running') ? n('running') : names('running').length,
      countQueued: counts.containsKey('queued') ? n('queued') : queued.length,
      countMissingRefs: counts.containsKey('missingRefs') ? n('missingRefs') : names('missingRefs').length,
      countModeled: counts.containsKey('modeled') ? n('modeled') : names('modeled').length,
      countTotal: counts.containsKey('total')
          ? n('total')
          : names('running').length + queued.length + names('modeled').length,
    );
  }
}

// 每段「材料是否就绪」（用户 2026-11-18）：进准备链＝有表演+镜头表；可写提示词＝有白模+镜头表。
// 服务端只判文件在不在（lib/materialStatus.js）；缺字段（老后端）→ 空结构，界面不崩也不显示这一块。
class MaterialRow {
  MaterialRow({
    required this.index,
    required this.scene,
    required this.title,
    required this.readyForPrepare,
    required this.readyForPrompt,
    required this.missing,
    required this.missingInputs,
    required this.state,
    required this.finished,
    required this.rework,
    required this.reworkTier,
    this.why = const [],
  });
  final num index;
  String get segLabel => segNoLabel(index);
  final String scene;
  final String title;
  final bool readyForPrepare; // 有 acting.md + shotlist.json
  final bool readyForPrompt; // 有白模 + 镜头表
  final List<String> missing; // 中文词：表演 / 镜头表 / 提示词 / 参考图 / 白模 / 草稿 / 正片
  final List<String> missingInputs; // 上游输入缺项（不含草稿/正片）
  final String state; // 下一步：待出正片 / 待出草稿 / 待写提示词 / 缺材料 / 已出正片 / 质检要重出…
  final bool finished; // 已出正片：列表里不再展示
  final bool rework; // 质检要求重出（rerender.json 未消费）→ 红色
  final String reworkTier; // draft / final
  // **为什么还没出**（服务端 lib/segmentWhy.js）：提示词过期 / 等确认卡 / 连续失败封期 / 等 Blender…
  final List<String> why;

  // 「场景/标题」：有场景就优先场景，退标题；都空就不显示。
  String get label {
    final s = scene.trim();
    final t = title.trim();
    if (s.isNotEmpty && t.isNotEmpty && s != t) return '$s/$t';
    return s.isNotEmpty ? s : t;
  }

  factory MaterialRow.fromJson(Map<String, dynamic> j) => MaterialRow(
        index: (j['index'] as num?) ?? 0,
        scene: (j['scene'] ?? '').toString(),
        title: (j['title'] ?? '').toString(),
        readyForPrepare: j['readyForPrepare'] == true,
        readyForPrompt: j['readyForPrompt'] == true,
        missing: ((j['missing'] as List?) ?? const [])
            .map((e) => (e ?? '').toString())
            .where((s) => s.isNotEmpty)
            .toList(),
        state: (j['state'] ?? '').toString(),
        // 服务端给了 finished 就按它（正片被质检判要重出时会故意给 false，不能再用 hasFinal 盖回去）。
        finished: j.containsKey('finished') ? j['finished'] == true : j['hasFinal'] == true,
        rework: j['rework'] == true,
        reworkTier: (j['reworkTier'] ?? '').toString(),
        why: ((j['why'] as List?) ?? const [])
            .map((e) => e is Map ? (e['text'] ?? '').toString() : (e ?? '').toString())
            .where((s) => s.isNotEmpty)
            .toList(),
        missingInputs: ((j['missingInputs'] as List?) ?? const [])
            .map((e) => (e ?? '').toString())
            .where((s) => s.isNotEmpty)
            .toList(),
      );
}

class MaterialStatus {
  const MaterialStatus({
    this.rows = const [],
    this.countTotal = 0,
    this.countReadyForPrepare = 0,
    this.countReadyForPrompt = 0,
    this.countReadyForDraft = 0,
    this.countFinished = 0,
    this.countPending = 0,
    this.countRework = 0,
  });
  final List<MaterialRow> rows; // 段号升序
  final int countTotal;
  final int countReadyForPrepare; // 进准备链
  final int countReadyForPrompt; // 可写提示词
  final int countReadyForDraft; // 可出片
  final int countFinished; // 已出正片（列表不展示）
  final int countPending; // 还没出正片
  final int countRework; // 质检要求重出（红色）

  bool get hasData => rows.isNotEmpty || countTotal > 0;

  factory MaterialStatus.fromJson(Map<String, dynamic> j) {
    final counts = (j['counts'] as Map?) ?? const {};
    final rows = ((j['rows'] as List?) ?? const [])
        .whereType<Map>()
        .map((e) => MaterialRow.fromJson(Map<String, dynamic>.from(e)))
        .toList();
    int n(String key) => (counts[key] as num?)?.toInt() ?? 0;
    return MaterialStatus(
      rows: rows,
      // counts 缺失时用行/默认兜底（老后端/半截数据也不显示成 0）。
      countTotal: counts.containsKey('total') ? n('total') : rows.length,
      countReadyForPrepare: counts.containsKey('readyForPrepare')
          ? n('readyForPrepare')
          : rows.where((r) => r.readyForPrepare).length,
      countReadyForPrompt: counts.containsKey('readyForPrompt')
          ? n('readyForPrompt')
          : rows.where((r) => r.readyForPrompt).length,
      countReadyForDraft: n('readyForDraft'),
      countFinished: counts.containsKey('finished') ? n('finished') : rows.where((r) => r.finished).length,
      countPending: counts.containsKey('pending') ? n('pending') : rows.where((r) => !r.finished).length,
      countRework: counts.containsKey('rework') ? n('rework') : rows.where((r) => r.rework).length,
    );
  }
}

class PipelineStatus {
  PipelineStatus({
    required this.running,
    required this.busy,
    required this.round,
    required this.conductorThinking,
    required this.groups,
    required this.steps,
    required this.current,
    required this.total,
    required this.promptCount,
    required this.draftCount,
    required this.finalCount,
    this.liveCalls = 0,
    this.blocked = const [],
    this.stages = const [],
    this.modeling = const ModelingQueue(),
    this.materials = const MaterialStatus(),
  });
  final bool running;
  // busy＝任务此刻真的在干活（总控在跑 / 后台任务在跑 / 准备链在跑）；running 只表示总控这一轮在跑。
  final bool busy;
  final int round;
  final bool conductorThinking;
  final List<PipelineGroup> groups;
  final List<PipelineStep> steps;
  final String current;
  final int total;
  final int promptCount;
  final int draftCount;
  final int finalCount;
  // 此刻在跑的 LLM 调用条数（同一 agent 多场景并发算多条）。老后端没有该字段 → 0（不显示）。
  final int liveCalls;
  // 卡住的环节（连续失败 ≥3 次；空＝没有卡住）与每段每环节最近状态。
  // 老后端没有这两个字段 → 空数组，界面照常显示，不崩（向后兼容）。
  final List<PipelineBlocked> blocked;
  final List<PipelineStage> stages;
  // 3D 建模队列（串行）：在建模 / 排队 / 缺参考图 / 已建完。老后端没有该字段 → 空结构，不显示这一块。
  final ModelingQueue modeling;
  // 材料已就绪的段（进准备链 / 可写提示词 / 每条缺什么）。老后端没有该字段 → 空结构，不显示这一块。
  final MaterialStatus materials;

  factory PipelineStatus.fromJson(Map<String, dynamic> j) {
    final loop = (j['loop'] as Map?) ?? const {};
    final counts = (j['counts'] as Map?) ?? const {};
    final conductor = (j['conductor'] as Map?) ?? const {};
    return PipelineStatus(
      running: j['running'] == true,
      busy: j['busy'] == true,
      round: (j['round'] as num?)?.toInt() ?? 0,
      conductorThinking: conductor['thinking'] == true,
      groups: ((j['groups'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => PipelineGroup.fromJson(Map<String, dynamic>.from(e)))
          .toList(),
      steps: ((loop['steps'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => PipelineStep.fromJson(Map<String, dynamic>.from(e)))
          .toList(),
      current: (loop['current'] ?? '').toString(),
      total: (counts['total'] as num?)?.toInt() ?? 0,
      promptCount: (counts['prompt'] as num?)?.toInt() ?? 0,
      draftCount: (counts['draft'] as num?)?.toInt() ?? 0,
      finalCount: (counts['final'] as num?)?.toInt() ?? 0,
      liveCalls: (j['liveCalls'] as num?)?.toInt() ?? 0,
      // 缺字段（老后端）→ 空列表：多出来的两块 UI 自然不显示。
      blocked: ((j['blocked'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => PipelineBlocked.fromJson(Map<String, dynamic>.from(e)))
          .toList(),
      stages: ((j['stages'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => PipelineStage.fromJson(Map<String, dynamic>.from(e)))
          .toList(),
      // 缺字段（老后端）→ 全默认空：这一块自然不显示（modeling.hasData=false）。
      modeling: (j['modeling'] is Map)
          ? ModelingQueue.fromJson(Map<String, dynamic>.from(j['modeling'] as Map))
          : const ModelingQueue(),
      // 同上：materials 缺失 → 空结构（materials.hasData=false）。
      materials: (j['materials'] is Map)
          ? MaterialStatus.fromJson(Map<String, dynamic>.from(j['materials'] as Map))
          : const MaterialStatus(),
    );
  }

  // 结构签名：状态没变就不重建（5 秒轮询不闪）。段号/实时标记也算结构的一部分。
  String get signature {
    final g = groups.map((x) => '${x.id}:${x.agents.map((a) => '${a.id}=${a.state}/${a.segment ?? ''}/${a.live ? 1 : 0}/${a.thinkingIds.map((t) => t.on ? 1 : 0).join()}').join(',')}').join('|');
    final s = steps.map((x) => '${x.id}=${x.state}${x.current ? '*' : ''}${x.done ? '+' : ''}${x.count}').join(',');
    // 卡住清单与环节时长也必须参与签名：否则"卡住/解卡"不会触发重建，面板会一直显示旧结论。
    // elapsedMs 按 5 秒取整——只在时长文案真的该变时才重建，不引入每秒闪烁。
    final b = blocked.map((x) => '${x.segment ?? ''}/${x.stage}/${x.count}/${x.reason}').join(',');
    final st = stages.map((x) => '${x.segment ?? ''}/${x.stage}/${x.state}/${x.startedAt}/${x.elapsedMs ~/ 5000}').join(',');
    // 建模队列也参与签名：在建模/排队/缺图一变就要重建（否则面板一直显示旧队列）。
    final m = '${modeling.running.join("/")}|${modeling.queued.map((x) => '${x.scene}:${x.hasRef ? 1 : 0}').join(",")}|${modeling.modeled.length}';
    // 材料清单也参与签名：某段补齐 acting/shotlist 就要重建（否则面板一直显示旧的"缺…"）。
    final mt = materials.rows.map((x) => '${x.index}:${x.readyForPrepare ? 1 : 0}${x.readyForPrompt ? 1 : 0}:${x.missing.join("/")}').join(',');
    return '$running|$busy|$round|$g|$s|$total|$promptCount|$draftCount|$finalCount|$b|$st|$m|$mt';
  }
}

// —— 实时输出（GET /api/jobs/<id>/live；只含最近调用过 LLM 的 agent）——
// content / reasoning 都是**尾部最多 8000 字符**，chars 是总量；running=false 表示这一轮已结束（保留最后一轮内容）。
class LiveAgent {
  LiveAgent({
    required this.id,
    required this.key,
    required this.running,
    required this.startedAt,
    required this.updatedAt,
    required this.seq,
    required this.chars,
    required this.content,
    required this.reasoning,
    required this.ok,
    required this.error,
  });
  final String id;
  // key＝这一次调用的唯一键（后端给：agent id 或 sessionKey）。
  //   同一 agent 并发处理多个对象（多场景建模）时会有**多条**，按 key 分行；旧后端没这个字段时退回 id。
  final String key;
  final bool running;
  final String startedAt; // 本轮开始时间（换轮就变，用来判"新的一轮"）
  final String updatedAt;
  final int seq;
  final int chars;
  final String content; // 正文尾部
  final String reasoning; // 思考尾部
  final bool? ok; // null＝还没结论
  final String error;

  factory LiveAgent.fromJson(Map<String, dynamic> j) => LiveAgent(
        id: (j['id'] ?? '').toString(),
        key: ((j['key'] ?? j['id']) ?? '').toString(),
        running: j['running'] == true,
        startedAt: (j['startedAt'] ?? '').toString(),
        updatedAt: (j['updatedAt'] ?? '').toString(),
        seq: (j['seq'] as num?)?.toInt() ?? 0,
        chars: (j['chars'] as num?)?.toInt() ?? 0,
        content: (j['content'] ?? '').toString(),
        reasoning: (j['reasoning'] ?? '').toString(),
        ok: j['ok'] is bool ? j['ok'] as bool : null,
        error: (j['error'] ?? '').toString(),
      );
}

class LiveSnapshot {
  LiveSnapshot({required this.at, required this.agents});
  final String at;
  final List<LiveAgent> agents;

  factory LiveSnapshot.fromJson(Map<String, dynamic> j) => LiveSnapshot(
        at: (j['at'] ?? '').toString(),
        agents: ((j['agents'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => LiveAgent.fromJson(Map<String, dynamic>.from(e)))
            .toList(),
      );

  // 按 agent id 归组（**不是** Map<String, LiveAgent>）：同一 agent 可能同时有多路并发调用，
  //   每一路都要单独成行（用户 2026-11-16 实障：6 路在跑只显示 2 个）。
  Map<String, List<LiveAgent>> get byAgent {
    final out = <String, List<LiveAgent>>{};
    for (final a in agents) {
      (out[a.id] ??= <LiveAgent>[]).add(a);
    }
    return out;
  }

  // 结构签名：每秒轮询只在内容/状态真的变了时才重建面板（没变就不 setState；at/updatedAt 每秒都变，不参与签名）。
  //   key 必须参与：同一 agent 的多路并发靠 key 区分，否则换了一条也不刷新。
  String get signature => agents.map((a) => '${a.key}:${a.running ? 1 : 0}/${a.seq}/${a.chars}/${a.ok}/${a.error}').join(',');
}

class AgentInfo {
  AgentInfo({required this.id, required this.entries, required this.chars, required this.lastAt, required this.lastRole, required this.lastText});
  final String id;
  final int entries;
  final int chars;
  final String lastAt;
  final String lastRole;
  final String lastText;

  factory AgentInfo.fromJson(Map<String, dynamic> j) => AgentInfo(
        id: (j['id'] ?? '').toString(),
        entries: (j['entries'] as num?)?.toInt() ?? 0,
        chars: (j['chars'] as num?)?.toInt() ?? 0,
        lastAt: (j['lastAt'] ?? '').toString(),
        lastRole: (j['lastRole'] ?? '').toString(),
        lastText: (j['lastText'] ?? '').toString(),
      );
}

class SessionEntry {
  SessionEntry({required this.role, required this.at, required this.text});
  final String role;
  final String at;
  final String text;

  factory SessionEntry.fromJson(Map<String, dynamic> j) => SessionEntry(
        role: (j['role'] ?? '').toString(),
        at: (j['at'] ?? '').toString(),
        text: (j['text'] ?? '').toString(),
      );
}

// 任务「参考图」条目：某任务 uploads/ 或各表 image 引用的一条图（**不是**资产集）。
class AssetItem {
  AssetItem({
    required this.type,
    required this.typeLabel,
    required this.name,
    required this.owner,
    required this.usage,
    required this.imageId,
    required this.file,
    required this.ready,
    required this.bytes,
    required this.note,
    required this.jobId,
    this.origin = 'agent',
    this.referencedBy = const [],
  });
  final String type; // character/scene/prop/transition/upload
  final String typeLabel; // 角色定妆图 / 场景底图 / 道具单品图 / 转场图 / 用户上传素材
  final String name;
  final String owner; // 道具归属角色（有则显示）
  final String usage; // 用途（来自条目 image.usage）
  final String imageId;
  final String file; // 相对 job 根路径；空＝该条目还没有图
  final bool ready; // 文件是否真的在
  final int bytes;
  final String note; // 例如 worn/dressing 不出图的如实说明
  final String jobId;
  final String origin; // "user"＝用户提供；"agent"＝agent 生成
  final List<int> referencedBy; // 被哪些段（refs.json）引用

  bool get isUser => origin == 'user';

  factory AssetItem.fromJson(Map<String, dynamic> j) => AssetItem(
        type: (j['type'] ?? '').toString(),
        typeLabel: (j['typeLabel'] ?? '').toString(),
        name: (j['name'] ?? '').toString(),
        owner: (j['owner'] ?? '').toString(),
        usage: (j['usage'] ?? '').toString(),
        imageId: (j['imageId'] ?? '').toString(),
        file: (j['file'] ?? '').toString(),
        ready: j['ready'] == true,
        bytes: (j['bytes'] as num?)?.toInt() ?? 0,
        note: (j['note'] ?? '').toString(),
        jobId: (j['jobId'] ?? '').toString(),
        origin: (j['origin'] ?? 'agent').toString(),
        referencedBy: ((j['referencedBy'] as List?) ?? const []).map((e) => (e as num).toInt()).toList(),
      );
}

// 资产集（全局素材库）条目：v2/data/_assets/<id>/meta.json（跨任务、独立存在）。
class LibraryAsset {
  LibraryAsset({
    required this.id,
    required this.name,
    required this.kind,
    required this.kindLabel,
    required this.note,
    required this.filename,
    required this.width,
    required this.height,
    required this.bytes,
    required this.createdAt,
    required this.updatedAt,
    required this.sourceJobId,
    required this.ready,
    required this.usedBy,
  });
  final String id;
  final String name; // 素材名（可改）
  final String kind; // character/scene/prop/transition/other
  final String kindLabel; // 角色/场景/道具/转场/其它
  final String note; // 用途备注（可改）
  final String filename; // 库内原图文件名（v2/data/_assets/<id>/<filename>）
  final int width;
  final int height;
  final int bytes; // 真实文件大小（读取时算出；文件不在＝0）
  final String createdAt;
  final String updatedAt;
  final String sourceJobId; // 从哪个任务收纳来的（可空）；**不隶属**那个任务
  final bool ready; // 原图是否真的在
  final List<String> usedBy; // 被哪些任务引用（无则空列表＝暂无引用记录）

  // 音频参考（kind=audio）：无宽高、不做图片缩略图，界面上用"试听"代替看图。
  bool get isAudio => kind == 'audio';

  // 角色表（kind=cast）：用户手写的多行文本表格（性别/年龄段/声线这类"只有作者知道"的信息），
  // 无图可看——界面按文本素材处理（预览前几行、编辑全文），不放进大图查看列表。
  bool get isCast => kind == 'cast';

  factory LibraryAsset.fromJson(Map<String, dynamic> j) => LibraryAsset(
        id: (j['id'] ?? '').toString(),
        name: (j['name'] ?? '').toString(),
        kind: (j['kind'] ?? '').toString(),
        kindLabel: (j['kindLabel'] ?? '').toString(),
        note: (j['note'] ?? '').toString(),
        // 库内文件名：老/图库接口给 `filename`，角色表等文本素材的契约给 `file`——两者都认（谁在就用谁）。
        filename: (j['filename'] ?? j['file'] ?? '').toString(),
        width: (j['width'] as num?)?.toInt() ?? 0,
        height: (j['height'] as num?)?.toInt() ?? 0,
        bytes: (j['bytes'] as num?)?.toInt() ?? 0,
        createdAt: (j['createdAt'] ?? '').toString(),
        updatedAt: (j['updatedAt'] ?? '').toString(),
        sourceJobId: (j['sourceJobId'] ?? '').toString(),
        ready: j['ready'] == true,
        usedBy: ((j['usedBy'] as List?) ?? const []).map((e) => e.toString()).toList(),
      );

  // 从任务集的素材引用派生（**唯一一份**映射）：任务集「一键填表」/「改图」用它把选中的素材做成 LibraryAsset。
  // 只用于「从资产集选图」组件的初始勾选（它按 id 匹配），故仅需 id/name/kind/kindLabel。
  factory LibraryAsset.fromPresetRef(PresetAssetRef r) => LibraryAsset(
        id: r.id, name: r.name, kind: r.kind, kindLabel: r.kindLabel, note: '',
        filename: '', width: 0, height: 0, bytes: 0, createdAt: '', updatedAt: '',
        sourceJobId: '', ready: r.exists, usedBy: const [],
      );
}

// 角色资产表条目（跨任务复用的角色库 v2/data/_assets/characters.json）。
// 承载「剧本给不出、只有作者知道」的字段（性别呈现/年龄段/身高/声线）；`missing` 如实列出**空着的关键字段**
// （程序只报事实，不替作者填）。
class CharacterEntry {
  CharacterEntry({
    required this.id,
    required this.name,
    required this.aliases,
    required this.gender,
    required this.age,
    required this.height,
    required this.build,
    required this.voice,
    required this.voiceOnly,
    required this.appearance,
    required this.imageAssetId,
    required this.note,
    required this.missing,
    required this.updatedAt,
  });
  final String id;
  final String name; // 主名（唯一）
  final List<String> aliases; // 别名（早期叫法，用于匹配）
  final String gender; // 性别呈现
  final String age; // 年龄段
  final String height; // 身高
  final String build; // 体型（可选）
  final String voice; // 声线（性别呈现 + 年龄段 + 音色…）
  final bool voiceOnly; // 无实体形象（只闻其声）
  final String appearance; // 外观锚点（可选）
  final String imageAssetId; // 关联资产库图片素材 id（可空）
  final String note;
  final List<String> missing; // 空着的关键字段（gender/age/height/voice），如实报
  final String updatedAt;

  factory CharacterEntry.fromJson(Map<String, dynamic> j) => CharacterEntry(
        id: (j['id'] ?? '').toString(),
        name: (j['name'] ?? '').toString(),
        aliases: ((j['aliases'] as List?) ?? const []).map((e) => e.toString()).toList(),
        gender: (j['gender'] ?? '').toString(),
        age: (j['age'] ?? '').toString(),
        height: (j['height'] ?? '').toString(),
        build: (j['build'] ?? '').toString(),
        voice: (j['voice'] ?? '').toString(),
        voiceOnly: j['voiceOnly'] == true,
        appearance: (j['appearance'] ?? '').toString(),
        imageAssetId: (j['imageAssetId'] ?? '').toString(),
        note: (j['note'] ?? '').toString(),
        missing: ((j['missing'] as List?) ?? const []).map((e) => e.toString()).toList(),
        updatedAt: (j['updatedAt'] ?? '').toString(),
      );

  // 关键字段的中文名（界面显示"还缺什么"用）。
  static const fieldLabels = <String, String>{
    'gender': '性别呈现',
    'age': '年龄段',
    'height': '身高',
    'voice': '声线',
  };
}

// 角色资产表整体：列表 + 全表缺项清单（供"提问回路"用：缺什么就问什么）。
class CharacterResult {
  CharacterResult({required this.count, required this.characters, required this.missing});
  final int count;
  final List<CharacterEntry> characters;
  final List<Map<String, dynamic>> missing;

  factory CharacterResult.fromJson(Map<String, dynamic> j) {
    final raw = (j['characters'] as List?) ?? const [];
    final missReport = ((j['missing'] as List?) ?? const []).whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    final missById = <String, List<String>>{};
    for (final m in missReport) {
      missById[(m['id'] ?? '').toString()] = ((m['missing'] as List?) ?? const []).map((e) => e.toString()).toList();
    }
    final list = raw.whereType<Map>().map((e) {
      final mm = Map<String, dynamic>.from(e);
      mm['missing'] = missById[(mm['id'] ?? '').toString()] ?? const <String>[];
      return CharacterEntry.fromJson(mm);
    }).toList();
    return CharacterResult(count: (j['count'] as num?)?.toInt() ?? list.length, characters: list, missing: missReport);
  }
}

// 任务集（可复用的一套「原文 ＋ 参考图 id（＋起始时间）」）：v2/data/_presets/<id>/，**独立于任务、与资产集同级**。
// 只**记 assetIds**（引用不拷贝）；素材被删后仍留着 id，读取时如实给 missingAssetCount（不静默忽略）。
class Preset {
  Preset({
    required this.id,
    required this.name,
    required this.storyChars,
    required this.assetCount,
    required this.assetIds,
    required this.thumbAssetId,
    required this.missingAssetCount,
    required this.storyStartTime,
    required this.notes,
    required this.createdAt,
    required this.updatedAt,
    required this.lastUsedAt,
    required this.useCount,
    this.audioAssetIds = const [],
    this.audioAssets = const [],
    this.missingAudioAssetCount = 0,
    this.castSheetChars = 0,
  });
  final String id;
  final String name;
  final int storyChars;
  final int assetCount;
  final List<String> assetIds;
  final String thumbAssetId; // 第一张仍在库的素材（列表缩略图用）；都删了＝空
  final int missingAssetCount; // 已被删除的素材数（如实）
  final String storyStartTime;
  final String notes;
  final String createdAt;
  final String updatedAt;
  final String lastUsedAt; // 最近使用（空＝从未用过）
  final int useCount;
  final List<String> audioAssetIds; // 音频参考（资产集 kind=audio 的素材 id；最多 3 条，空＝未设）
  final List<PresetAssetRef> audioAssets; // 解析后的音频素材（名/是否存在）；未设＝空列表
  final int missingAudioAssetCount; // 设了 id 但素材已被删的条数（如实标"音频已删除"，不静默）
  // 用户角色表字数（**列表只给字数**；全文在详情 preset.castSheet 里）。
  // 口径提醒：一份角色表＝**整体文本**；"表里每行"才是一个角色（表名≠角色名）。
  final int castSheetChars;

  factory Preset.fromJson(Map<String, dynamic> j) => Preset(
        id: (j['id'] ?? '').toString(),
        name: (j['name'] ?? '').toString(),
        storyChars: (j['storyChars'] as num?)?.toInt() ?? 0,
        assetCount: (j['assetCount'] as num?)?.toInt() ?? 0,
        assetIds: ((j['assetIds'] as List?) ?? const []).map((e) => e.toString()).toList(),
        thumbAssetId: (j['thumbAssetId'] ?? '').toString(),
        missingAssetCount: (j['missingAssetCount'] as num?)?.toInt() ?? 0,
        storyStartTime: (j['storyStartTime'] ?? '').toString(),
        notes: (j['notes'] ?? '').toString(),
        createdAt: (j['createdAt'] ?? '').toString(),
        updatedAt: (j['updatedAt'] ?? '').toString(),
        lastUsedAt: (j['lastUsedAt'] ?? '').toString(),
        useCount: (j['useCount'] as num?)?.toInt() ?? 0,
        audioAssetIds: ((j['audioAssetIds'] as List?) ?? const []).map((e) => e.toString()).toList(),
        audioAssets: ((j['audioAssets'] as List?) ?? const []).map((e) => PresetAssetRef.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
        missingAudioAssetCount: (j['missingAudioAssetCount'] as num?)?.toInt() ?? 0,
        castSheetChars: (j['castSheetChars'] as num?)?.toInt() ?? 0,
      );
}

class PresetListResult {
  PresetListResult({required this.count, required this.dir, required this.items});
  final int count;
  final String dir;
  final List<Preset> items;
}

// 任务集里的素材明细（详情用）：素材名/类型/是否存在（被删＝exists:false → 界面照实标"素材已删除"）。
class PresetAssetRef {
  PresetAssetRef({required this.id, required this.name, required this.kind, required this.kindLabel, required this.exists});
  final String id;
  final String name;
  final String kind;
  final String kindLabel;
  final bool exists; // 该素材是否仍在资产集里
  factory PresetAssetRef.fromJson(Map<String, dynamic> j) => PresetAssetRef(
        id: (j['id'] ?? '').toString(),
        name: (j['name'] ?? '').toString(),
        kind: (j['kind'] ?? '').toString(),
        kindLabel: (j['kindLabel'] ?? '').toString(),
        exists: j['exists'] == true,
      );
}

// 任务集详情（含原文全文 + 素材明细 + **用户角色表全文**）。
class PresetDetail {
  PresetDetail({required this.preset, required this.story, required this.assets, this.castSheet = ''});
  final Preset preset;
  final String story;
  final List<PresetAssetRef> assets;
  // 用户角色表**全文**（服务端 preset.castSheet；空＝未提供）。原样带出，客户端不改写。
  final String castSheet;
  // 【形状口径，唯一实现】服务端 `GET /api/presets/<id>` 实际返回
  //   { "ok": true, "preset": { ...摘要字段..., "story": "…", "assets": [ … ] } }
  // —— 原文与素材明细**都在 `preset` 里面**（见 v2/lib/presets.js 的 getPreset）。
  // 曾经按扁平读（j['id']/j['story']），导致详情里 id/name/story/assets 全空：
  // 界面只显示得出「列表带来的名字」，原文与图全丢（2026-10-06 实测 bug）。
  // 这里同时兼容"already flat"的入参（顶层带 story/assets），只此一处，不写两套。
  factory PresetDetail.fromJson(Map<String, dynamic> j) {
    final inner = j['preset'];
    final m = inner is Map ? Map<String, dynamic>.from(inner) : j;
    final rawAssets = (m['assets'] ?? j['assets']) as List? ?? const [];
    return PresetDetail(
      preset: Preset.fromJson(m),
      story: (m['story'] ?? j['story'] ?? '').toString(),
      assets: rawAssets.map((e) => PresetAssetRef.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      castSheet: (m['castSheet'] ?? j['castSheet'] ?? '').toString(),
    );
  }
}

// 某任务用到的「用户角色表」（只读）：内容本体 + 如实来源/字数。
// 服务端 GET /api/jobs/<id>/castSheet 返回；present=false 时 text 为空串（没有就如实说没有）。
class JobCastSheet {
  JobCastSheet({required this.present, required this.chars, required this.source, required this.text});
  final bool present; // 这份任务到底带没带角色表
  final int chars;
  final String source; // "payload"＝新建时直接给 / "preset:<id>"＝从任务集带出 / ""＝没有
  final String text; // 全文（原样）
  factory JobCastSheet.fromJson(Map<String, dynamic> j) => JobCastSheet(
        present: j['present'] == true,
        chars: (j['chars'] as num?)?.toInt() ?? 0,
        source: (j['source'] ?? '').toString(),
        text: (j['text'] ?? '').toString(),
      );
}

// 媒体真实信息（ffprobe 实测）；拿不到时 ok=false + error 原样带出。
class MediaInfo {
  MediaInfo({required this.ok, required this.width, required this.height, required this.durationSeconds, required this.bytes, required this.tool, required this.error});
  final bool ok;
  final int width;
  final int height;
  final double? durationSeconds;
  final int bytes;
  final String tool;
  final String error;

  factory MediaInfo.fromJson(Map<String, dynamic> j) => MediaInfo(
        ok: j['ok'] == true,
        width: (j['width'] as num?)?.toInt() ?? 0,
        height: (j['height'] as num?)?.toInt() ?? 0,
        durationSeconds: (j['durationSeconds'] as num?)?.toDouble(),
        bytes: (j['bytes'] as num?)?.toInt() ?? 0,
        tool: (j['tool'] ?? '').toString(),
        error: (j['error'] ?? '').toString(),
      );
}
