import 'package:flutter/material.dart';

/// 设计令牌：1:1 复刻 React 版 src/styles.css 的 :root 变量（浅色），
/// 深色主题为同一套语义色相按暗色对比度重调（.uicraft.md 约定）。
class AppTokens {
  AppTokens._();

  static const double panelRadius = 12;
  static const double controlRadius = 8;
  static const double topbarHeight = 58;
  static const double gap = 12;
  static const double hpad = 14;

  // 分段卡四色循环（nth-child(4n+1..4)）：(accent, soft, bg)
  static const List<(Color, Color, Color)> segCycle = [
    (Color(0xFF0F766E), Color(0xFFD9EFEA), Color(0xFFF8FCFA)),
    (Color(0xFFB45309), Color(0xFFFBE7C8), Color(0xFFFFFBF4)),
    (Color(0xFF1D4ED8), Color(0xFFDBE7FF), Color(0xFFF8FAFF)),
    (Color(0xFF9D174D), Color(0xFFFBE1ED), Color(0xFFFFF8FB)),
  ];

  static ThemeData light() => _build(
        bg: const Color(0xFFF3F5F7),
        surface: Colors.white,
        surface2: const Color(0xFFF8FAFB),
        surface3: const Color(0xFFEDF2F4),
        ink: const Color(0xFF1A2027),
        inkSoft: const Color(0xFF7A8598),
        muted: const Color(0xFF5B6870),
        line: const Color(0xFFE3E9EE),
        lineStrong: const Color(0xFFD2DCE3),
        teal: const Color(0xFF0E9384),
        tealDark: const Color(0xFF0A6F64),
        tealSoft: const Color(0xFFD7F0EC),
        amber: const Color(0xFFB26A00),
        amberSoft: const Color(0xFFFBEED2),
        red: const Color(0xFFC03A2B),
        redSoft: const Color(0xFFFBE5E1),
        green: const Color(0xFF158A60),
        greenSoft: const Color(0xFFD9F2E6),
        cardBgForSeg: false,
      );

  static ThemeData dark() => _build(
        bg: const Color(0xFF14181D),
        surface: const Color(0xFF1D232A),
        surface2: const Color(0xFF232A32),
        surface3: const Color(0xFF2A323B),
        ink: const Color(0xFFE6EAF0),
        inkSoft: const Color(0xFF9AA5B1),
        muted: const Color(0xFF98A4AF),
        line: const Color(0xFF303943),
        lineStrong: const Color(0xFF3E4954),
        teal: const Color(0xFF2DBFAE),
        tealDark: const Color(0xFF57D6C6),
        tealSoft: const Color(0xFF153B38),
        amber: const Color(0xFFE0A340),
        amberSoft: const Color(0xFF3A2E17),
        red: const Color(0xFFE4695A),
        redSoft: const Color(0xFF3C211D),
        green: const Color(0xFF4CBF8A),
        greenSoft: const Color(0xFF17352A),
        cardBgForSeg: true,
      );

  static ThemeData _build({
    required Color bg,
    required Color surface,
    required Color surface2,
    required Color surface3,
    required Color ink,
    required Color inkSoft,
    required Color muted,
    required Color line,
    required Color lineStrong,
    required Color teal,
    required Color tealDark,
    required Color tealSoft,
    required Color amber,
    required Color amberSoft,
    required Color red,
    required Color redSoft,
    required Color green,
    required Color greenSoft,
    required bool cardBgForSeg,
  }) {
    final scheme = ColorScheme(
      brightness: cardBgForSeg ? Brightness.dark : Brightness.light,
      primary: teal,
      onPrimary: Colors.white,
      secondary: amber,
      onSecondary: Colors.white,
      surface: surface,
      onSurface: ink,
      error: red,
      onError: Colors.white,
    );
    return ThemeData(
      useMaterial3: true,
      colorScheme: scheme,
      scaffoldBackgroundColor: bg,
      fontFamily: 'Microsoft YaHei',
      extensions: [
        Tokens(
          bg: bg,
          surface: surface,
          surface2: surface2,
          surface3: surface3,
          ink: ink,
          inkSoft: inkSoft,
          muted: muted,
          line: line,
          lineStrong: lineStrong,
          teal: teal,
          tealDark: tealDark,
          tealSoft: tealSoft,
          amber: amber,
          amberSoft: amberSoft,
          red: red,
          redSoft: redSoft,
          green: green,
          greenSoft: greenSoft,
          segDark: cardBgForSeg,
        ),
      ],
      sliderTheme: SliderThemeData(
        activeTrackColor: teal,
        inactiveTrackColor: line,
        thumbColor: teal,
        overlayColor: tealSoft.withValues(alpha: 0.4),
      ),
      tooltipTheme: const TooltipThemeData(waitDuration: Duration(milliseconds: 400)),
    );
  }
}

/// ThemeExtension：业务侧用 Tokens.of(context) 取语义色。
@immutable
class Tokens extends ThemeExtension<Tokens> {
  const Tokens({
    required this.bg,
    required this.surface,
    required this.surface2,
    required this.surface3,
    required this.ink,
    required this.inkSoft,
    required this.muted,
    required this.line,
    required this.lineStrong,
    required this.teal,
    required this.tealDark,
    required this.tealSoft,
    required this.amber,
    required this.amberSoft,
    required this.red,
    required this.redSoft,
    required this.green,
    required this.greenSoft,
    required this.segDark,
  });

  final Color bg;
  final Color surface;
  final Color surface2;
  final Color surface3;
  final Color ink;
  final Color inkSoft;
  final Color muted;
  final Color line;
  final Color lineStrong;
  final Color teal;
  final Color tealDark;
  final Color tealSoft;
  final Color amber;
  final Color amberSoft;
  final Color red;
  final Color redSoft;
  final Color green;
  final Color greenSoft;

  /// 分段卡是否处于深色主题（四色循环需要暗色变体）
  final bool segDark;

  static Tokens of(BuildContext context) =>
      Theme.of(context).extension<Tokens>()!;

  /// 分段卡四色循环（暗色主题下用低饱和变体，避免刺眼）
  (Color, Color, Color) segColors(int index) {
    final base = AppTokens.segCycle[index % 4];
    if (!segDark) return base;
    // 暗色：强调色提亮，soft 用主色低透明度，卡底用 surface2
    final accents = const [
      Color(0xFF3FBFB0),
      Color(0xFFD9A04A),
      Color(0xFF7FA6F0),
      Color(0xFFD978A8),
    ];
    return (accents[index % 4], base.$2.withValues(alpha: 0.14), surface2);
  }

  @override
  Tokens copyWith({
    Color? bg,
    Color? surface,
    Color? surface2,
    Color? surface3,
    Color? ink,
    Color? inkSoft,
    Color? muted,
    Color? line,
    Color? lineStrong,
    Color? teal,
    Color? tealDark,
    Color? tealSoft,
    Color? amber,
    Color? amberSoft,
    Color? red,
    Color? redSoft,
    Color? green,
    Color? greenSoft,
    bool? segDark,
  }) {
    return Tokens(
      bg: bg ?? this.bg,
      surface: surface ?? this.surface,
      surface2: surface2 ?? this.surface2,
      surface3: surface3 ?? this.surface3,
      ink: ink ?? this.ink,
      inkSoft: inkSoft ?? this.inkSoft,
      muted: muted ?? this.muted,
      line: line ?? this.line,
      lineStrong: lineStrong ?? this.lineStrong,
      teal: teal ?? this.teal,
      tealDark: tealDark ?? this.tealDark,
      tealSoft: tealSoft ?? this.tealSoft,
      amber: amber ?? this.amber,
      amberSoft: amberSoft ?? this.amberSoft,
      red: red ?? this.red,
      redSoft: redSoft ?? this.redSoft,
      green: green ?? this.green,
      greenSoft: greenSoft ?? this.greenSoft,
      segDark: segDark ?? this.segDark,
    );
  }

  @override
  Tokens lerp(covariant Tokens? other, double t) {
    if (other == null) return this;
    Color c(Color a, Color b) => Color.lerp(a, b, t)!;
    return Tokens(
      bg: c(bg, other.bg),
      surface: c(surface, other.surface),
      surface2: c(surface2, other.surface2),
      surface3: c(surface3, other.surface3),
      ink: c(ink, other.ink),
      inkSoft: c(inkSoft, other.inkSoft),
      muted: c(muted, other.muted),
      line: c(line, other.line),
      lineStrong: c(lineStrong, other.lineStrong),
      teal: c(teal, other.teal),
      tealDark: c(tealDark, other.tealDark),
      tealSoft: c(tealSoft, other.tealSoft),
      amber: c(amber, other.amber),
      amberSoft: c(amberSoft, other.amberSoft),
      red: c(red, other.red),
      redSoft: c(redSoft, other.redSoft),
      green: c(green, other.green),
      greenSoft: c(greenSoft, other.greenSoft),
      segDark: t < 0.5 ? segDark : other.segDark,
    );
  }
}

/// 通用文本样式（对齐 React 版 14px 基准 / 1.45 行高）
class Txt {
  Txt._();

  static const base = TextStyle(fontSize: 14, height: 1.45);
  static const small = TextStyle(fontSize: 12, height: 1.45);
  static const tiny = TextStyle(fontSize: 11, height: 1.4);
  static const panelTitle = TextStyle(fontSize: 14, fontWeight: FontWeight.w700);
  static const brandTitle = TextStyle(
      fontSize: 16, fontWeight: FontWeight.w700, letterSpacing: 0);
}
