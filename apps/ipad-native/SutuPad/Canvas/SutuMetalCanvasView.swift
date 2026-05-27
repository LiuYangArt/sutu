import MetalKit
import UIKit

final class SutuMetalCanvasView: MTKView, MTKViewDelegate {
    private(set) var controller: CanvasController!
    var metricsHandler: ((CanvasMetrics) -> Void)?

    private let inputController = PencilInputController()
    private var lastLayerStateGeneration = -1
    private var lastClearLayerGeneration = 0
    private var lastBenchmarkGeneration = 0

    init() {
        guard let device = MTLCreateSystemDefaultDevice() else {
            fatalError("Metal is required for SutuPad")
        }

        super.init(frame: .zero, device: device)

        colorPixelFormat = .bgra8Unorm
        framebufferOnly = false
        preferredFramesPerSecond = 120
        isMultipleTouchEnabled = true
        backgroundColor = .systemBackground
        delegate = self
        controller = CanvasController(view: self)

        controller.resize(viewSize: bounds.size, scale: contentScaleFactor)
    }

    required init(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func syncLayersIfNeeded(layers: [LayerModel], activeLayerId: String, generation: Int) {
        guard generation != lastLayerStateGeneration else {
            return
        }
        lastLayerStateGeneration = generation
        controller.syncLayers(layers, activeLayerId: activeLayerId)
    }

    func clearActiveLayerIfNeeded(clearLayerGeneration: Int) {
        guard clearLayerGeneration != lastClearLayerGeneration else {
            return
        }
        lastClearLayerGeneration = clearLayerGeneration
        controller.clearActiveLayer()
    }

    func runBenchmarkIfNeeded(benchmarkGeneration: Int) {
        guard benchmarkGeneration != lastBenchmarkGeneration else {
            return
        }
        lastBenchmarkGeneration = benchmarkGeneration
        controller.runTileBenchmark()
        metricsHandler?(controller.drawFrame())
    }

    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {
        controller.resize(viewSize: bounds.size, scale: contentScaleFactor)
    }

    func draw(in view: MTKView) {
        metricsHandler?(controller.drawFrame())
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        controller.resize(viewSize: bounds.size, scale: contentScaleFactor)
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        handle(touches: touches, event: event)
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        handle(touches: touches, event: event)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        handle(touches: touches, event: event)
        controller.endStroke()
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        handle(touches: touches, event: event)
        controller.endStroke()
    }

    private func handle(touches: Set<UITouch>, event: UIEvent?) {
        let pencilTouches = touches.filter { $0.type == .pencil }
        let activeTouches = pencilTouches.isEmpty ? touches : Set(pencilTouches)
        let (samples, predictedSamples) = inputController.samples(from: activeTouches, event: event, in: self)
        controller.draw(samples: samples, predictedSamples: predictedSamples, in: bounds.size)
    }
}
