// 预览（整片连播）与打包下载**共用**的「成片事实」口径（唯一一份，只此一处判"哪段哪档真有片"）：
//   · effectiveTier：某段某档的实际产物（正片档兼容老任务的 video.mp4 回退）——原在 preview_panel.dart，现收口到此。
//   · tierFilms：某档「已出片的段（按段号升序）」＋「未出片的段号」——整片播放列表与"缺段如实标注"都取这里。
//   · tierAvailability / defaultPackTier / packSummary：任务级哪些档真有片、打包默认档、各档段数与字节。
// 只做结构判断，不猜内容；缺就是缺，如实返回空列表 / 0。
import '../models.dart';

/// 某段某档的实际产物（正片档兼容老任务的 video.mp4 回退）。唯一口径，供面板/打包共用。
({bool exists, String file, int bytes, String label}) effectiveTier(Segment seg, String tier) {
  final t = tier == 'draft' ? seg.draftTier : seg.finalTier;
  final label = tier == 'draft' ? '草稿档' : '正片档（成片）';
  if (t == null) return (exists: false, file: '', bytes: 0, label: label);
  if (tier == 'final' && !t.exists && t.legacyFile.isNotEmpty) {
    return (exists: true, file: t.legacyFile, bytes: t.legacyBytes, label: '正片档（历史文件 video.mp4）');
  }
  return (exists: t.exists, file: t.file, bytes: t.bytes, label: label);
}

/// 任务级：两档是否真的出过片 + 各自段数。
({bool hasDraft, bool hasFinal, int draftCount, int finalCount}) tierAvailability(List<Segment> segments) {
  var d = 0, f = 0;
  for (final s in segments) {
    if (effectiveTier(s, 'draft').exists) d++;
    if (effectiveTier(s, 'final').exists) f++;
  }
  return (hasDraft: d > 0, hasFinal: f > 0, draftCount: d, finalCount: f);
}

/// 打包默认档（唯一口径）：两档都有 → final；只有草稿 → draft；一段都没有 → null。
/// （**仅供预览面板的"档位偏好"**；打包条的默认是 defaultPackMode 的 auto。）
String? defaultPackTier(List<Segment> segments) {
  final a = tierAvailability(segments);
  if (a.hasFinal) return 'final';
  if (a.hasDraft) return 'draft';
  return null;
}

/// 打包主入口默认档（唯一口径）：有任一档成片 → `auto`（＝**全部已出片子**：正片优先、只有草稿的段含草稿）；
/// 一段都没有 → null（按钮禁用并如实说明）。
String? defaultPackMode(List<Segment> segments) {
  final a = tierAvailability(segments);
  return (a.hasDraft || a.hasFinal) ? 'auto' : null;
}

/// 某档：已出片的段（按段号升序）与该档未出片的段号（整片播放列表 / 缺段如实标注的唯一来源）。
({List<Segment> films, List<num> missing}) tierFilms(List<Segment> segments, String tier) {
  final sorted = [...segments]..sort((a, b) => a.index.compareTo(b.index));
  final films = <Segment>[];
  final missing = <num>[];
  for (final s in sorted) {
    if (effectiveTier(s, tier).exists) {
      films.add(s);
    } else {
      missing.add(s.index);
    }
  }
  return (films: films, missing: missing);
}

/// **整片连播的播放列表（唯一口径）**：按段号升序，收录**任一档有片**的段。
/// 每段实际播放档 = `preference`（正片/草稿偏好）该段有片就用它，否则回退另一档
/// （于是「只有草稿的段」照样播草稿，不会被当缺段跳过）；`missing`＝两档都没出的段号（如实跳过）。
({List<({Segment seg, String tier})> items, List<num> missing}) wholePlaylist(List<Segment> segments, String preference) {
  final pref = preference == 'draft' ? 'draft' : 'final';
  final other = pref == 'draft' ? 'final' : 'draft';
  final sorted = [...segments]..sort((a, b) => a.index.compareTo(b.index));
  final items = <({Segment seg, String tier})>[];
  final missing = <num>[];
  for (final s in sorted) {
    if (effectiveTier(s, pref).exists) {
      items.add((seg: s, tier: pref));
    } else if (effectiveTier(s, other).exists) {
      items.add((seg: s, tier: other));
    } else {
      missing.add(s.index);
    }
  }
  return (items: items, missing: missing);
}

/// "16:9" → 1.777…；拿不到/非法 → null（不猜）。
double? parseAspect(String? s) {
  if (s == null || s.isEmpty) return null;
  final p = s.split(':');
  if (p.length != 2) return null;
  final a = double.tryParse(p[0]);
  final b = double.tryParse(p[1]);
  if (a == null || b == null || b == 0) return null;
  return a / b;
}

/// 画面宽高比：优先播放器实测宽高；否则按该段该档的 aspectRatio；再退 16:9（不猜）。
double aspectRatioOf(Segment? seg, String tier, {int? width, int? height}) {
  if (width != null && height != null && height > 0) return width / height;
  final t = tier == 'draft' ? seg?.draftTier : seg?.finalTier;
  return parseAspect(t?.aspectRatio) ?? 16 / 9;
}

/// 打包条用：所选档位将打包的文件数 / 总字节 / 缺片段号。
/// `auto`＝每段正片优先、只有草稿的段取草稿（默认）；`both`＝草稿档+正片档都算。
({int files, int bytes, List<num> missing}) packSummary(List<Segment> segments, String tier) {
  var files = 0, bytes = 0;
  final missing = <num>{};
  for (final s in segments) {
    if (tier == 'auto') {
      final f = effectiveTier(s, 'final');
      final d = effectiveTier(s, 'draft');
      if (f.exists) {
        files++; bytes += f.bytes;
      } else if (d.exists) {
        files++; bytes += d.bytes;
      } else {
        missing.add(s.index); // 两档都没有 → 如实记（不静默少文件）
      }
      continue;
    }
    final tiers = tier == 'both' ? const ['draft', 'final'] : [tier];
    for (final t in tiers) {
      final eff = effectiveTier(s, t);
      if (eff.exists) {
        files++;
        bytes += eff.bytes;
      } else {
        missing.add(s.index); // 该档这一段没出片 → 如实记（不静默少文件）
      }
    }
  }
  final list = missing.toList()..sort();
  return (files: files, bytes: bytes, missing: list);
}

String fmtBytes(int b) {
  if (b <= 0) return '大小未知';
  if (b < 1024) return '$b 字节';
  if (b < 1024 * 1024) return '${(b / 1024).toStringAsFixed(1)} KB';
  return '${(b / 1024 / 1024).toStringAsFixed(1)} MB';
}
