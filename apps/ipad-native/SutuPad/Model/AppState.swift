import Observation

@Observable
final class AppState {
    var brushSettings = BrushSettings()
    var document = DocumentModel()
    var benchmarkGeneration: Int = 0
    var metrics = CanvasMetrics()

    func requestTileBenchmark() {
        benchmarkGeneration += 1
    }
}

struct CanvasMetrics: Equatable {
    var frameTimeMs: Double = 0
    var averageFrameTimeMs: Double = 0
    var totalSamples: Int = 0
    var lastPressure: Float = 0
    var predictedSamples: Int = 0
    var dirtyTileCount: Int = 0
    var lastAffectedTileCount: Int = 0
    var lastTileDrawCount: Int = 0
    var totalTileDrawCount: Int = 0
    var effectiveSize: Float = 0
    var effectiveOpacity: Float = 0
    var effectiveFlow: Float = 0
    var activeLayerName: String = "Layer 1"
    var layerCount: Int = 1
    var benchmark: TileBenchmarkResult?
}

struct TileBenchmarkResult: Equatable {
    var elapsedMs: Double
    var frameTimeMs: Double
    var sampleCount: Int
    var affectedTileCount: Int
    var tileDrawCount: Int
    var dirtyTileCount: Int
}
