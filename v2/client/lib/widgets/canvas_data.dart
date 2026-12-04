// 画布数据：只承接 GET /api/jobs/<id>/canvas 的 JSON 形状。
// 缺字段就是空列表/0——界面据此如实说"没有"，不补默认、不猜。
class CanvasFile {
  const CanvasFile({required this.rel, required this.name, required this.bytes});
  final String rel; // 相对任务根的路径（/media/<job>/<rel>）
  final String name;
  final int bytes;

  factory CanvasFile.fromJson(Map<String, dynamic> j) => CanvasFile(
        rel: (j['rel'] ?? '').toString(),
        name: (j['name'] ?? '').toString(),
        bytes: (j['bytes'] as num?)?.toInt() ?? 0,
      );
}

class CanvasScene {
  const CanvasScene({
    required this.key,
    required this.scene,
    required this.renders,
    required this.storyboards,
    required this.videos,
    required this.rounds,
    required this.progress,
  });
  final String key; // scene3d 下的目录名（safeName 版）
  final String scene; // 原始场景名（scenes.json 回表；翻不到＝key）
  final List<CanvasFile> renders; // 白模机位图
  final List<CanvasFile> storyboards; // 分镜图
  final List<CanvasFile> videos; // 3D 预演视频
  final List<CanvasRound> rounds; // 每轮归档（第 N 轮）
  final CanvasSceneProgress? progress; // 最近的建模进度（第几轮 / 什么阶段）

  int get count => renders.length + storyboards.length + videos.length;

  factory CanvasScene.fromJson(Map<String, dynamic> j) => CanvasScene(
        key: (j['key'] ?? '').toString(),
        scene: (j['scene'] ?? '').toString(),
        renders: _files(j['renders']),
        storyboards: _files(j['storyboards']),
        videos: _files(j['videos']),
        rounds: ((j['rounds'] as List?) ?? const [])
            .map((e) => CanvasRound.fromJson(Map<String, dynamic>.from(e as Map)))
            .toList(),
        progress: j['progress'] is Map
            ? CanvasSceneProgress.fromJson(Map<String, dynamic>.from(j['progress'] as Map))
            : null,
      );
}

class CanvasRound {
  const CanvasRound({required this.round, required this.files});
  final int round;
  final List<CanvasFile> files;
  factory CanvasRound.fromJson(Map<String, dynamic> j) => CanvasRound(
        round: (j['round'] as num?)?.toInt() ?? 0,
        files: _files(j['files']),
      );
}

class CanvasSceneProgress {
  const CanvasSceneProgress({required this.round, required this.rounds, required this.phase, required this.at});
  final int round;
  final int rounds;
  final String phase;
  final String at;
  factory CanvasSceneProgress.fromJson(Map<String, dynamic> j) => CanvasSceneProgress(
        round: (j['round'] as num?)?.toInt() ?? 0,
        rounds: (j['rounds'] as num?)?.toInt() ?? 0,
        phase: (j['phase'] ?? '').toString(),
        at: (j['at'] ?? '').toString(),
      );
}

class CanvasData {
  const CanvasData({
    required this.uploads,
    required this.images,
    required this.transitions,
    required this.scenes,
    required this.sceneImages,
  });
  final List<CanvasFile> uploads; // 用户提供
  final List<CanvasFile> images; // agent 生成（参考图 / 机位匹配版场景图）
  final List<CanvasFile> transitions; // 转场图
  final List<CanvasScene> scenes; // 3D 预演
  final List<CanvasSceneImage> sceneImages; // 场景表每条的场景图状态（缺图/待确认/已确认）

  int get assetCount => uploads.length + images.length + transitions.length;
  int get previsCount => scenes.fold(0, (sum, s) => sum + s.count);
  int get missingSceneImages => sceneImages.where((s) => s.missing).length;

  /// 结构签名（名字 + 字节数 + 场景图状态）：定时刷新时只在这几样真变了才重建界面。
  String get signature => [
        ...uploads.map((f) => '${f.rel}:${f.bytes}'),
        ...images.map((f) => '${f.rel}:${f.bytes}'),
        ...transitions.map((f) => '${f.rel}:${f.bytes}'),
        ...scenes.expand((s) => [
              ...s.renders.map((f) => '${f.rel}:${f.bytes}'),
              ...s.storyboards.map((f) => '${f.rel}:${f.bytes}'),
              ...s.videos.map((f) => '${f.rel}:${f.bytes}'),
              ...s.rounds.expand((r) => r.files.map((f) => 'r${r.round}:${f.rel}:${f.bytes}')),
              'p:${s.progress?.round}:${s.progress?.phase}:${s.progress?.rounds}',
            ]),
        ...sceneImages.map((s) => '${s.name}:${s.file}:${s.status}'),
      ].join('|');

  factory CanvasData.fromJson(Map<String, dynamic> j) {
    final assets = (j['assets'] as Map?) ?? const {};
    final rawScenes = (j['previs'] as List?) ?? const [];
    final rawSceneImages = (j['sceneImages'] as List?) ?? const [];
    return CanvasData(
      uploads: _files(assets['uploads']),
      images: _files(assets['images']),
      transitions: _files(assets['transitions']),
      scenes: rawScenes.map((e) => CanvasScene.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      sceneImages: rawSceneImages.map((e) => CanvasSceneImage.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
    );
  }
}

// 一个场景的场景图状态（来自 /canvas 的 sceneImages；status: missing / pending / approved）。
class CanvasSceneImage {
  const CanvasSceneImage({
    required this.name,
    required this.file,
    required this.source,
    required this.status,
    required this.approvedBy,
    required this.extras,
  });
  final String name;
  final String file;
  final String source; // user / agent
  final String status;
  final String approvedBy;
  final List<CanvasSceneExtra> extras; // 辅助局部特写（用户补充）

  bool get missing => status == 'missing' || file.isEmpty;
  bool get approved => status == 'approved';
  bool get fromUser => source == 'user';

  factory CanvasSceneImage.fromJson(Map<String, dynamic> j) => CanvasSceneImage(
        name: (j['name'] ?? '').toString(),
        file: (j['file'] ?? '').toString(),
        source: (j['source'] ?? '').toString(),
        status: (j['status'] ?? '').toString(),
        approvedBy: (j['approvedBy'] ?? '').toString(),
        extras: ((j['extras'] as List?) ?? const [])
            .map((e) => CanvasSceneExtra.fromJson(Map<String, dynamic>.from(e as Map)))
            .toList(),
      );
}

class CanvasSceneExtra {
  const CanvasSceneExtra({required this.file, required this.usage});
  final String file;
  final String usage;
  factory CanvasSceneExtra.fromJson(Map<String, dynamic> j) => CanvasSceneExtra(
        file: (j['file'] ?? '').toString(),
        usage: (j['usage'] ?? '').toString(),
      );
}

List<CanvasFile> _files(Object? raw) => ((raw as List?) ?? const [])
    .map((e) => CanvasFile.fromJson(Map<String, dynamic>.from(e as Map)))
    .toList();
