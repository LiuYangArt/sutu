// Probe only supported WKWebView and CALayer API in a nonpersistent window.
import AppKit
import WebKit
import QuartzCore

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 360, height: 220),
                      styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Sutu WebKit probe"
window.center()
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let view = WKWebView(frame: window.contentView!.bounds, configuration: config)
window.contentView = view
window.orderFrontRegardless()
let file = URL(fileURLWithPath: "scripts/v2/surface/probe.html")
view.loadFileURL(file, allowingReadAccessTo: file)
func metalCount(_ layer: CALayer?) -> Int {
    guard let layer else { return 0 }
    return (layer is CAMetalLayer ? 1 : 0) + (layer.sublayers ?? []).map(metalCount).reduce(0,+)
}
DispatchQueue.main.asyncAfter(deadline: .now() + 6) {
    view.callAsyncJavaScript("return await window.inspectSurface()", arguments: [:], in: nil,
                            in: .page) { result in
        do {
            var payload = try result.get() as! [String: Any]
            payload["publicMetalLayerCount"] = metalCount(view.layer)
            payload["windowId"] = window.windowNumber
            payload["pid"] = ProcessInfo.processInfo.processIdentifier
            let data = try JSONSerialization.data(withJSONObject:payload, options:[.sortedKeys])
            FileHandle.standardOutput.write(data)
            DispatchQueue.main.asyncAfter(deadline: .now()+15) { exit(0) }
        } catch {
            FileHandle.standardError.write(Data(String(describing:error).utf8))
            exit(2)
        }
    }
}
DispatchQueue.main.asyncAfter(deadline: .now() + 35) { exit(3) }
app.run()
