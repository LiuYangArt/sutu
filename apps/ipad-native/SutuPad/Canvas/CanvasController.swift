import CoreGraphics
import Foundation
import MetalKit

@MainActor
final class CanvasController {
    static let a4CanvasSize = CGSize(width: 2480, height: 3508)

    var brushSettings = BrushSettings()

    private let renderer: MetalRenderer
    private var layerModels = [LayerModel(name: "Layer 1")]
    private var activeLayerId: String
    private var frameTimes: [Double] = []
    private var totalSamples = 0
    private var lastPressure: Float = 0
    private var lastEffectiveParameters = EffectiveBrushParameters(size: 18, opacity: 0.92, flow: 0.65, color: BrushColor(red: 0.02, green: 0.018, blue: 0.016))
    private var predictedSampleCount = 0
    private var previousBrushSample: BrushSample?
    private var lastBenchmark: TileBenchmarkResult?
    private var canvasTransform = CanvasTransform()
    private let strokeSmoother = TailFrozenBezierStrokeSmoother()
    private var isStrokeActive = false
    private var lastSmoothingSettings = TailFrozenBezierSmoothingSettings.fallback

    init(view: MTKView) {
        activeLayerId = layerModels[0].id
        renderer = MetalRenderer(view: view, canvasSize: Self.a4CanvasSize)
        renderer.syncLayers(layerModels, activeLayerId: activeLayerId)
    }

    func syncLayers(_ layers: [LayerModel], activeLayerId: String) {
        layerModels = layers
        self.activeLayerId = activeLayerId
        renderer.syncLayers(layers, activeLayerId: activeLayerId)
    }

    func resize(viewSize: CGSize, scale: CGFloat) {
        renderer.resize(viewSize: viewSize, scale: scale)
    }

    func setCanvasTransform(_ transform: CanvasTransform) {
        canvasTransform = transform
        renderer.setCanvasTransform(transform)
    }

    func clearActiveLayer() {
        renderer.clearActiveLayer()
        resetStrokeState()
        totalSamples = 0
        predictedSampleCount = 0
        lastBenchmark = nil
    }

    func draw(samples: [PencilSample], predictedSamples: [PencilSample], in viewSize: CGSize) {
        let mappedSamples = samples.compactMap { map(sample: $0, viewSize: viewSize) }
        let mappedPredictedSamples = predictedSamples.compactMap { map(sample: $0, viewSize: viewSize) }
        totalSamples += mappedSamples.count
        lastPressure = mappedSamples.last?.pressure ?? lastPressure
        predictedSampleCount = mappedPredictedSamples.count
        guard !mappedSamples.isEmpty else {
            return
        }
        if !isStrokeActive {
            startStroke()
        }

        guard brushSettings.strokeSmoothingEnabled else {
            let continuousSamples = interpolate(samples: mappedSamples)
            renderer.draw(samples: continuousSamples, predictedSamples: mappedPredictedSamples, brushSettings: brushSettings)
            if let last = continuousSamples.last {
                lastEffectiveParameters = last.effectiveParameters
            }
            return
        }

        let settings = smoothingSettings(viewSize: viewSize)
        lastSmoothingSettings = settings
        let update = strokeSmoother.append(mappedSamples.map(strokeSmoothingSample), settings: settings)
        let committedSamples = update.committedSamples.map(makeBrushSample)
        let tailSamples = update.tailSamples.map(makeBrushSample)
        renderer.drawActiveStrokeCommitted(samples: committedSamples, brushSettings: brushSettings)
        renderer.replaceActiveStrokeTail(samples: tailSamples, brushSettings: brushSettings)
        if let last = tailSamples.last ?? committedSamples.last {
            lastEffectiveParameters = last.effectiveParameters
        }
    }

    func endStroke() {
        if isStrokeActive, brushSettings.strokeSmoothingEnabled {
            let finalUpdate = strokeSmoother.finalize(settings: lastSmoothingSettings)
            renderer.drawActiveStrokeCommitted(samples: finalUpdate.committedSamples.map(makeBrushSample), brushSettings: brushSettings)
            renderer.replaceActiveStrokeTail(samples: [], brushSettings: brushSettings)
        }
        renderer.endStroke(opacity: brushSettings.opacity)
        resetStrokeState()
    }

    func undo() {
        renderer.undo()
        resetStrokeState()
    }

    func redo() {
        renderer.redo()
        resetStrokeState()
    }

    var canUndoStroke: Bool { renderer.canUndo }
    var canRedoStroke: Bool { renderer.canRedo }
    var nextStrokeUndoSequence: Int { renderer.nextUndoSequence }
    var nextStrokeRedoSequence: Int { renderer.nextRedoSequence }

    func runTileBenchmark() {
        resetStrokeState()
        lastBenchmark = renderer.runTileBenchmark(brushSettings: brushSettings)
        totalSamples += lastBenchmark?.sampleCount ?? 0
    }

    func drawFrame() -> CanvasMetrics {
        let frameTime = renderer.drawFrame()
        frameTimes.append(frameTime)
        if frameTimes.count > 120 {
            frameTimes.removeFirst(frameTimes.count - 120)
        }
        let average = frameTimes.reduce(0, +) / Double(max(frameTimes.count, 1))
        let tileStats = renderer.tileStats()
        let activeLayer = layerModels.first { $0.id == activeLayerId }
        return CanvasMetrics(
            frameTimeMs: frameTime,
            averageFrameTimeMs: average,
            totalSamples: totalSamples,
            lastPressure: lastPressure,
            predictedSamples: predictedSampleCount,
            dirtyTileCount: tileStats.dirtyTileCount,
            lastAffectedTileCount: tileStats.lastAffectedTileCount,
            lastTileDrawCount: tileStats.lastTileDrawCount,
            totalTileDrawCount: tileStats.totalTileDrawCount,
            effectiveSize: lastEffectiveParameters.size,
            effectiveOpacity: lastEffectiveParameters.opacity,
            effectiveFlow: lastEffectiveParameters.flow,
            activeLayerName: activeLayer?.name ?? "No layer",
            layerCount: layerModels.count,
            canUndo: renderer.canUndo,
            canRedo: renderer.canRedo,
            nextStrokeUndoSequence: renderer.nextUndoSequence,
            nextStrokeRedoSequence: renderer.nextRedoSequence,
            benchmark: lastBenchmark
        )
    }

    private func map(sample: PencilSample, viewSize: CGSize) -> BrushSample? {
        guard viewSize.width > 0, viewSize.height > 0 else {
            return nil
        }

        let canvasSize = Self.a4CanvasSize
        guard let point = canvasTransform.canvasPoint(from: sample.location, viewSize: viewSize, canvasSize: canvasSize) else {
            return nil
        }
        let canvasX = point.x
        let canvasY = point.y

        guard canvasX >= 0, canvasY >= 0, canvasX <= canvasSize.width, canvasY <= canvasSize.height else {
            return nil
        }

        let pressure = max(0.05, min(sample.pressure, 1))
        let effectiveParameters = BrushPressureMapper.effectiveParameters(settings: brushSettings, pressure: pressure)

        return BrushSample(
            position: SIMD2<Float>(Float(canvasX), Float(canvasY)),
            pressure: pressure,
            isPredicted: sample.isPredicted,
            effectiveParameters: effectiveParameters
        )
    }

    private func smoothingSettings(viewSize: CGSize) -> TailFrozenBezierSmoothingSettings {
        let displayScale = max(Float(canvasTransform.displayScale(viewSize: viewSize, canvasSize: Self.a4CanvasSize)), 0.0001)
        let canvasUnitsPerScreenPoint = 1 / displayScale
        return TailFrozenBezierSmoothingSettings(
            mutableRadiusCanvas: brushSettings.strokeMutableRadiusScreen * canvasUnitsPerScreenPoint,
            fitErrorCanvas: brushSettings.strokeFitErrorScreen * canvasUnitsPerScreenPoint,
            maxTailSamples: 256,
            basicSmoothingEnabled: brushSettings.strokeBaseSmoothingEnabled,
            basicSmoothingStepCanvas: 6 * canvasUnitsPerScreenPoint,
            featureSpacingCanvas: max(1.2 * canvasUnitsPerScreenPoint, brushSettings.size * 0.03),
            outputSpacingCanvas: max(0.5, brushSettings.size * 0.06),
            tailStability: brushSettings.strokeTailStability
        )
    }

    private func startStroke() {
        strokeSmoother.reset()
        previousBrushSample = nil
        isStrokeActive = true
    }

    private func resetStrokeState() {
        strokeSmoother.reset()
        isStrokeActive = false
        previousBrushSample = nil
    }

    private func strokeSmoothingSample(_ sample: BrushSample) -> StrokeSmoothingSample {
        StrokeSmoothingSample(position: sample.position, pressure: sample.pressure)
    }

    private func makeBrushSample(_ sample: StrokeSmoothingSample) -> BrushSample {
        BrushSample(
            position: sample.position,
            pressure: sample.pressure,
            isPredicted: false,
            effectiveParameters: BrushPressureMapper.effectiveParameters(settings: brushSettings, pressure: sample.pressure)
        )
    }

    private func interpolate(samples: [BrushSample]) -> [BrushSample] {
        var output: [BrushSample] = []
        let spacing = max(0.5, brushSettings.size * 0.06)

        for sample in samples {
            guard let previousBrushSample else {
                output.append(sample)
                self.previousBrushSample = sample
                continue
            }

            let delta = sample.position - previousBrushSample.position
            let distance = length(delta)
            let steps = max(1, Int(ceil(distance / spacing)))

            for step in 1...steps {
                let t = Float(step) / Float(steps)
                let pressure = previousBrushSample.pressure + (sample.pressure - previousBrushSample.pressure) * t
                output.append(
                    BrushSample(
                        position: previousBrushSample.position + delta * t,
                        pressure: pressure,
                        isPredicted: false,
                        effectiveParameters: BrushPressureMapper.effectiveParameters(settings: brushSettings, pressure: pressure)
                    )
                )
            }

            self.previousBrushSample = sample
        }

        return output
    }
}
