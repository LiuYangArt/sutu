// A private NSWindow with a drawable we own. Never substitute this for a WebView.
import AppKit
import Metal
import QuartzCore

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 160, height: 90),
                      styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Sutu Metal probe"
window.center()
guard let gpu = MTLCreateSystemDefaultDevice(), let queue = gpu.makeCommandQueue(),
      let view = window.contentView else { fatalError("No Metal window") }
let layer = CAMetalLayer()
layer.device = gpu
layer.frame = view.bounds
layer.pixelFormat = .bgra8Unorm
layer.drawableSize = view.bounds.size
view.wantsLayer = true
view.layer = layer
window.orderFrontRegardless()
let marker = UUID().uuidString
func submit(_ index: Int) {
    guard let drawable = layer.nextDrawable(), let command = queue.makeCommandBuffer()
        else { exit(2) }
    let pass = MTLRenderPassDescriptor()
    pass.colorAttachments[0].texture = drawable.texture
    pass.colorAttachments[0].loadAction = .clear
    pass.colorAttachments[0].storeAction = .store
    pass.colorAttachments[0].clearColor = MTLClearColorMake(0.16, 0.35, 0.52, 1)
    guard let encoder = command.makeRenderCommandEncoder(descriptor: pass) else { exit(3) }
    encoder.endEncoding()
    command.label = marker
    let requested = CACurrentMediaTime()
    let id = drawable.drawableID
    let windowId = window.windowNumber
    let visible = window.occlusionState.contains(.visible)
    drawable.addPresentedHandler { shown in
        let observed = CACurrentMediaTime()
        let time = shown.presentedTime
        let same = shown.drawableID == id
        let valid = same && time > 0 && time >= requested && time <= observed
        let record: [String: Any] = ["scope":"native-probe", "visible":visible, "index":index, "hardwareApproval":false,
            "windowId":windowId, "drawableId":id, "marker":marker, "requested":requested,
            "presentedTime":time, "observed":observed, "sameDrawable":same, "valid":valid]
        let json = try! JSONSerialization.data(withJSONObject: record, options: [.sortedKeys])
        FileHandle.standardOutput.write(json + Data([10]))
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
            if index < 3 { submit(index + 1) } else { exit(valid ? 0 : 4) }
        }
    }
    command.present(drawable)
    command.commit()
}
DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { submit(1) }
DispatchQueue.main.asyncAfter(deadline: .now() + 8) { exit(5) }
app.run()
