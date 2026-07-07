import MetalKit
import QuartzCore
import UIKit

final class SutuMetalCanvasView: MTKView, MTKViewDelegate {
    private(set) var controller: CanvasController!
    var metricsHandler: ((CanvasMetrics) -> Void)?

    private let inputController = PencilInputController()
    private var lastLayerStateGeneration = -1
    private var lastClearLayerGeneration = 0
    private var lastBenchmarkGeneration = 0
    private var lastUndoGeneration = 0
    private var lastRedoGeneration = 0
    private var canvasTransform = CanvasTransform()
    private var previousGestureCentroid: CGPoint?
    private var previousGestureDistance: CGFloat?
    private var isPencilStrokeActive = false
    private let metricsDispatchInterval: CFTimeInterval = 0.25
    private var lastMetricsDispatchTime: CFTimeInterval = 0
    private var pendingMetrics: CanvasMetrics?
    private var isMetricsDispatchScheduled = false

    init() {
        guard let device = MTLCreateSystemDefaultDevice() else {
            fatalError("Metal is required for SutuPad")
        }

        super.init(frame: .zero, device: device)

        colorPixelFormat = .bgra8Unorm
        framebufferOnly = true
        preferredFramesPerSecond = 120
        isPaused = true
        enableSetNeedsDisplay = true
        isMultipleTouchEnabled = true
        backgroundColor = .systemBackground
        delegate = self
        controller = CanvasController(view: self)

        controller.resize(viewSize: bounds.size, scale: contentScaleFactor)
    }

    required init(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func requestRender() {
        setNeedsDisplay()
    }

    func syncLayersIfNeeded(layers: [LayerModel], activeLayerId: String, generation: Int) {
        guard generation != lastLayerStateGeneration else {
            return
        }
        lastLayerStateGeneration = generation
        controller.syncLayers(layers, activeLayerId: activeLayerId)
        requestRender()
    }

    func clearActiveLayerIfNeeded(clearLayerGeneration: Int) {
        guard clearLayerGeneration != lastClearLayerGeneration else {
            return
        }
        lastClearLayerGeneration = clearLayerGeneration
        controller.clearActiveLayer()
        requestRender()
    }

    func runBenchmarkIfNeeded(benchmarkGeneration: Int) {
        guard benchmarkGeneration != lastBenchmarkGeneration else {
            return
        }
        lastBenchmarkGeneration = benchmarkGeneration
        controller.runTileBenchmark()
        requestRender()
    }

    func undoIfNeeded(undoGeneration: Int) {
        guard undoGeneration != lastUndoGeneration else {
            return
        }
        lastUndoGeneration = undoGeneration
        controller.undo()
        requestRender()
    }

    func redoIfNeeded(redoGeneration: Int) {
        guard redoGeneration != lastRedoGeneration else {
            return
        }
        lastRedoGeneration = redoGeneration
        controller.redo()
        requestRender()
    }

    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {
        controller.resize(viewSize: bounds.size, scale: contentScaleFactor)
        requestRender()
    }

    func draw(in view: MTKView) {
        dispatchMetrics(controller.drawFrame())
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        controller.resize(viewSize: bounds.size, scale: contentScaleFactor)
        requestRender()
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        if containsFingerTouch(touches) {
            if isPencilStrokeActive {
                return
            }
            updateCanvasGesture(with: event)
            controller.endStroke()
            requestRender()
            return
        }
        isPencilStrokeActive = true
        handlePencil(touches: touches, event: event)
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        if containsFingerTouch(touches) {
            if isPencilStrokeActive {
                return
            }
            updateCanvasGesture(with: event)
            return
        }
        handlePencil(touches: touches, event: event)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        if containsFingerTouch(touches) {
            if isPencilStrokeActive {
                return
            }
            resetCanvasGestureIfNeeded(event: event)
            return
        }
        handlePencil(touches: touches, event: event)
        controller.endStroke()
        requestRender()
        isPencilStrokeActive = false
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        if containsFingerTouch(touches) {
            if isPencilStrokeActive {
                return
            }
            resetCanvasGesture()
            return
        }
        handlePencil(touches: touches, event: event)
        controller.endStroke()
        requestRender()
        isPencilStrokeActive = false
    }

    private func handlePencil(touches: Set<UITouch>, event: UIEvent?) {
        let pencilTouches = touches.filter { $0.type == .pencil }
        guard !pencilTouches.isEmpty else {
            return
        }
        let samples = inputController.samples(from: Set(pencilTouches), event: event, in: self)
        controller.draw(samples: samples, in: bounds.size)
        requestRender()
    }

    private func containsFingerTouch(_ touches: Set<UITouch>) -> Bool {
        touches.contains(where: isFingerTouch)
    }

    private func activeFingerTouches(event: UIEvent?) -> [UITouch] {
        guard let event else {
            return []
        }
        return event.allTouches?.filter { touch in
            touch.view === self && isFingerTouch(touch) && touch.phase != .ended && touch.phase != .cancelled
        } ?? []
    }

    private func isFingerTouch(_ touch: UITouch) -> Bool {
        touch.type != .pencil
    }

    private func updateCanvasGesture(with event: UIEvent?) {
        let touches = activeFingerTouches(event: event)
        guard touches.count >= 2 else {
            resetCanvasGesture()
            return
        }

        let points = touches.map { $0.location(in: self) }
        let centroid = gestureCentroid(points)
        let distance = gestureAverageDistance(points, centroid: centroid)

        guard let previousGestureCentroid, let previousGestureDistance, previousGestureDistance > 0 else {
            previousGestureCentroid = centroid
            previousGestureDistance = distance
            return
        }

        canvasTransform.applyPinch(
            previousCentroid: previousGestureCentroid,
            currentCentroid: centroid,
            scaleFactor: distance / previousGestureDistance,
            viewSize: bounds.size,
            canvasSize: CanvasController.a4CanvasSize
        )
        controller.setCanvasTransform(canvasTransform)
        requestRender()

        self.previousGestureCentroid = centroid
        self.previousGestureDistance = distance
    }

    private func resetCanvasGestureIfNeeded(event: UIEvent?) {
        if activeFingerTouches(event: event).count < 2 {
            resetCanvasGesture()
        }
    }

    private func resetCanvasGesture() {
        previousGestureCentroid = nil
        previousGestureDistance = nil
    }

    private func gestureCentroid(_ points: [CGPoint]) -> CGPoint {
        let sum = points.reduce(CGPoint.zero) { partial, point in
            CGPoint(x: partial.x + point.x, y: partial.y + point.y)
        }
        let count = CGFloat(points.count)
        return CGPoint(x: sum.x / count, y: sum.y / count)
    }

    private func gestureAverageDistance(_ points: [CGPoint], centroid: CGPoint) -> CGFloat {
        let total = points.reduce(CGFloat.zero) { partial, point in
            partial + hypot(point.x - centroid.x, point.y - centroid.y)
        }
        return max(total / CGFloat(points.count), 1)
    }

    private func dispatchMetrics(_ metrics: CanvasMetrics) {
        let now = CACurrentMediaTime()
        let elapsed = now - lastMetricsDispatchTime
        if elapsed >= metricsDispatchInterval {
            pendingMetrics = nil
            lastMetricsDispatchTime = now
            metricsHandler?(metrics)
            return
        }

        pendingMetrics = metrics
        guard !isMetricsDispatchScheduled else {
            return
        }
        isMetricsDispatchScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + (metricsDispatchInterval - elapsed)) { [weak self] in
            guard let self else {
                return
            }
            self.isMetricsDispatchScheduled = false
            guard let metrics = self.pendingMetrics else {
                return
            }
            self.pendingMetrics = nil
            self.lastMetricsDispatchTime = CACurrentMediaTime()
            self.metricsHandler?(metrics)
        }
    }
}
