import Observation

@Observable
final class AppState {
    var brushSize: Float = 18
    var clearGeneration: Int = 0
    var metrics = CanvasMetrics()

    func requestClearCanvas() {
        clearGeneration += 1
    }
}

struct CanvasMetrics: Equatable {
    var frameTimeMs: Double = 0
    var averageFrameTimeMs: Double = 0
    var totalSamples: Int = 0
    var lastPressure: Float = 0
    var predictedSamples: Int = 0
}
