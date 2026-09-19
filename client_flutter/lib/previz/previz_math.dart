// 3D 预演的最小数学底座：向量、四元数、4x4 矩阵、相机。
//
// 为什么自己写而不引 3D 引擎（2026-09-17 定稿）：预演只需要「方块 + 胶囊人」，
// 自绘才能保证拖视角零延迟、零新依赖、安装包不膨胀。坐标约定与 glTF 一致：
// 右手系、+Y 朝上、相机看向 -Z；长度单位＝米。
import 'dart:math' as math;

class V3 {
  const V3(this.x, this.y, this.z);

  final double x;
  final double y;
  final double z;

  static const V3 zero = V3(0, 0, 0);
  static const V3 up = V3(0, 1, 0);

  V3 operator +(V3 o) => V3(x + o.x, y + o.y, z + o.z);
  V3 operator -(V3 o) => V3(x - o.x, y - o.y, z - o.z);
  V3 operator *(double s) => V3(x * s, y * s, z * s);
  V3 operator -() => V3(-x, -y, -z);

  double dot(V3 o) => x * o.x + y * o.y + z * o.z;
  V3 cross(V3 o) => V3(y * o.z - z * o.y, z * o.x - x * o.z, x * o.y - y * o.x);

  double get length => math.sqrt(x * x + y * y + z * z);
  V3 get normalized {
    final l = length;
    return l <= 1e-9 ? V3.zero : V3(x / l, y / l, z / l);
  }

  V3 lerp(V3 o, double t) => V3(x + (o.x - x) * t, y + (o.y - y) * t, z + (o.z - z) * t);

  /// 水平朝向角（弧度，绕 +Y，0 = 朝 +Z）。
  /// 骨架正面朝 +Z（由 smoke_pose_library 的「脚趾指向」验证：静置与走路都偏 +Z 轴 0.0°），
  /// 所以要让人物面朝方向 d，角度就是 atan2(d.x, d.z)。
  /// **不要写成 atan2(-x, -z)** —— 那是"正面朝 -Z"的约定，人物会倒着走（实测踩过）。
  double get yaw => math.atan2(x, z);

  @override
  String toString() => '(${x.toStringAsFixed(2)}, ${y.toStringAsFixed(2)}, ${z.toStringAsFixed(2)})';
}

/// 四元数（x, y, z, w）——与 glTF 动画数据同一套表示。
class Quat {
  const Quat(this.x, this.y, this.z, this.w);

  final double x;
  final double y;
  final double z;
  final double w;

  static const Quat identity = Quat(0, 0, 0, 1);

  static Quat fromAxisAngle(V3 axis, double radians) {
    final a = axis.normalized;
    final half = radians / 2;
    final s = math.sin(half);
    return Quat(a.x * s, a.y * s, a.z * s, math.cos(half));
  }

  /// 绕 Y 轴的朝向（摆人物面向用）
  static Quat fromYaw(double radians) => fromAxisAngle(const V3(0, 1, 0), radians);

  /// 行主序 3x3 旋转（不含缩放的纯旋转矩阵）
  List<double> toMatrix() {
    final xx = x * x, yy = y * y, zz = z * z;
    final xy = x * y, xz = x * z, yz = y * z;
    final wx = w * x, wy = w * y, wz = w * z;
    return <double>[
      1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy),
      2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx),
      2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy),
    ];
  }
}

/// 4x4 矩阵，行主序：[row * 4 + col]。
class M4 {
  M4(this.m);

  final List<double> m;

  static M4 identity() => M4(<double>[
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
      ]);

  static M4 translate(V3 t) => M4(<double>[
        1, 0, 0, t.x,
        0, 1, 0, t.y,
        0, 0, 1, t.z,
        0, 0, 0, 1,
      ]);

  /// 用 3x3 旋转 + 平移组成变换（骨骼局部矩阵就是这个形态：T × R）
  static M4 fromRotationTranslation(List<double> r, V3 t) => M4(<double>[
        r[0], r[1], r[2], t.x,
        r[3], r[4], r[5], t.y,
        r[6], r[7], r[8], t.z,
        0, 0, 0, 1,
      ]);

  static M4 scale(double sx, double sy, double sz) => M4(<double>[
        sx, 0, 0, 0,
        0, sy, 0, 0,
        0, 0, sz, 0,
        0, 0, 0, 1,
      ]);

  M4 operator *(M4 o) {
    final out = List<double>.filled(16, 0);
    for (var r = 0; r < 4; r += 1) {
      for (var c = 0; c < 4; c += 1) {
        var sum = 0.0;
        for (var k = 0; k < 4; k += 1) {
          sum += m[r * 4 + k] * o.m[k * 4 + c];
        }
        out[r * 4 + c] = sum;
      }
    }
    return M4(out);
  }

  V3 transformPoint(V3 p) => V3(
        m[0] * p.x + m[1] * p.y + m[2] * p.z + m[3],
        m[4] * p.x + m[5] * p.y + m[6] * p.z + m[7],
        m[8] * p.x + m[9] * p.y + m[10] * p.z + m[11],
      );

  /// 只转方向（不叠加平移）
  V3 transformDirection(V3 p) => V3(
        m[0] * p.x + m[1] * p.y + m[2] * p.z,
        m[4] * p.x + m[5] * p.y + m[6] * p.z,
        m[8] * p.x + m[9] * p.y + m[10] * p.z,
      );

  V3 get translation => V3(m[3], m[7], m[11]);
}

/// 相机：一个位置 + 一个看向的目标点 + 焦段，其余都算出来。
class PrevizCamera {
  PrevizCamera({
    required this.eye,
    required this.target,
    this.fovDeg = 50,
    this.near = 0.05,
    this.far = 400,
  });

  V3 eye;
  V3 target;
  double fovDeg;
  double near;
  double far;

  double aspect = 16 / 9;

  V3 get forward => (target - eye).normalized;
  V3 get right => forward.cross(V3.up).normalized;
  V3 get up => right.cross(forward).normalized;

  /// 世界 → 相机空间（右手系，相机看向 -Z）
  V3 toView(V3 p) {
    final d = p - eye;
    return V3(d.dot(right), d.dot(up), -d.dot(forward));
  }

  /// 相机空间 → 屏幕像素。z 必须 < 0（在相机前方）才有效。
  ({double x, double y, double depth}) project(V3 viewPoint, double width, double height) {
    final f = 1 / math.tan(fovDeg * math.pi / 360);
    final depth = -viewPoint.z;
    final ndcX = (viewPoint.x * f / aspect) / depth;
    final ndcY = (viewPoint.y * f) / depth;
    return (
      x: (ndcX * 0.5 + 0.5) * width,
      y: (1 - (ndcY * 0.5 + 0.5)) * height,
      depth: depth,
    );
  }

  /// 焦距（等效 35mm 全画幅，单位 mm）→ 垂直视场角。
  /// 分镜里写的是"85mm 中景"这种摄影语言，这里换算成渲染用的角度。
  static double fovFromLens(double millimeters) {
    final mm = millimeters <= 1 ? 50.0 : millimeters;
    return 2 * math.atan(24 / (2 * mm)) * 180 / math.pi;
  }
}
