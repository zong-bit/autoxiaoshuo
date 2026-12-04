import Cocoa
import FlutterMacOS

class MainFlutterWindow: NSWindow {
  override func awakeFromNib() {
    let flutterViewController = FlutterViewController()
    let windowFrame = NSRect(x: 0, y: 0, width: 1440, height: 900)
    self.contentViewController = flutterViewController
    // 画布/表格要横向空间：默认 1440×900，最小 1100×720（比 Flutter 默认 800×600 大）。
    self.setFrame(windowFrame, display: true)
    self.minSize = NSSize(width: 1100, height: 720)
    self.center()

    RegisterGeneratedPlugins(registry: flutterViewController)

    super.awakeFromNib()
  }
}
