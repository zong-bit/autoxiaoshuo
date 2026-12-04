// 分辨率口径（**唯一一份实现**，与服务端 lib/settings.js 对齐）：
//   · 出图/出片的尺寸都用「倍率(megapixels)」表达；
//   · 倍率 → 像素＝面积 = MP × 1e6，按画幅比例算宽高后各自取 **32 的倍数**（模板 ResolutionSelector 的 multiple）；
//   · 换算结果是**近似值**（与 ComfyUI 节点内部取整可能差一两像素）→ 界面一律标「≈」。
import 'dart:math' as math;

const int resolutionMultiple = 32;

class Pixels {
  const Pixels(this.width, this.height);
  final int width;
  final int height;
  @override
  String toString() => '$width×$height';
}

Pixels pixelsForMegapixels(double megapixels, double ratioW, double ratioH, {int multiple = resolutionMultiple}) {
  final area = math.max(0.001, megapixels) * 1e6;
  final rw = ratioW > 0 ? ratioW : 16.0;
  final rh = ratioH > 0 ? ratioH : 9.0;
  int round(int v, int m) => math.max(m, (v / m).round() * m);
  final width = round(math.sqrt(area * (rw / rh)).round(), multiple);
  final height = round((width * (rh / rw)).round(), multiple);
  return Pixels(width, height);
}

class AspectPreset {
  const AspectPreset(this.value, this.label, this.ratio, this.w, this.h, {this.supported = true, this.note = ''});
  final String value; // 传给模板 aspect_ratio 的字符串
  final String label; // 界面中文名
  final String ratio; // 人读比例（如 16:9）
  final double w;
  final double h;
  final bool supported; // 模板节点是否真的接受（false＝标出来，不假装支持）
  final String note;
}

// 与 ComfyUI `ResolutionSelector` 的 aspect_ratio 可选项严格对齐（本机 object_info 实测 8 种）。
// 用户点名的 2.35:1 不在可选项里 → supported:false 如实标注。
const List<AspectPreset> aspectPresets = [
  AspectPreset('16:9 (Widescreen)', '16:9 横屏宽幅', '16:9', 16, 9),
  AspectPreset('9:16 (Portrait Widescreen)', '9:16 竖屏', '9:16', 9, 16),
  AspectPreset('4:3 (Standard)', '4:3 传统', '4:3', 4, 3),
  AspectPreset('3:4 (Portrait Standard)', '3:4 竖构图', '3:4', 3, 4),
  AspectPreset('1:1 (Square)', '1:1 方形', '1:1', 1, 1),
  AspectPreset('3:2 (Photo)', '3:2 摄影', '3:2', 3, 2),
  AspectPreset('2:3 (Portrait Photo)', '2:3 竖版摄影', '2:3', 2, 3),
  AspectPreset('21:9 (Ultrawide)', '21:9 超宽', '21:9', 21, 9),
  AspectPreset(
    '2.35:1', '2.35:1 电影宽银幕', '2.35:1', 2.35, 1,
    supported: false, note: '模板 ResolutionSelector 不接受该值（只认上面 8 种）——选了不会生效',
  ),
];

AspectPreset? aspectPresetOf(String value) {
  for (final p in aspectPresets) {
    if (p.value == value) return p;
  }
  return null;
}

/// 画幅值 → 比例；认不出的按 16:9。
({double w, double h, String ratio}) aspectKeyOf(String value) {
  final p = aspectPresetOf(value);
  if (p != null) return (w: p.w, h: p.h, ratio: p.ratio);
  return (w: 16, h: 9, ratio: '16:9');
}

/// 倍率 + 画幅 → 人话标签，例如：`0.6 MP ≈1024×576 @16:9（取 32 的倍数）`。
String megapixelsLabel(double megapixels, String aspectValue) {
  final a = aspectKeyOf(aspectValue);
  final px = pixelsForMegapixels(megapixels, a.w, a.h);
  final mp = megapixels.toStringAsFixed(2);
  return '$mp MP ≈$px @${a.ratio}（取 32 的倍数）';
}
