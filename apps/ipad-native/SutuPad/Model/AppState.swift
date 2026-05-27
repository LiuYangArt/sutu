import Observation

@Observable
@MainActor
final class AppState {
    var brushSettings = BrushSettings()
    var document = DocumentModel()
    var benchmarkGeneration: Int = 0
    var undoGeneration: Int = 0
    var redoGeneration: Int = 0
    var metrics = CanvasMetrics()

    func requestTileBenchmark() {
        benchmarkGeneration += 1
    }

    func requestUndo() {
        if document.nextUndoSequence > metrics.nextStrokeUndoSequence {
            document.undo()
        } else {
            undoGeneration += 1
        }
    }

    func requestRedo() {
        if document.nextRedoSequence > metrics.nextStrokeRedoSequence {
            document.redo()
        } else {
            redoGeneration += 1
        }
    }

    var canUndo: Bool {
        document.canUndo || metrics.canUndo
    }

    var canRedo: Bool {
        document.canRedo || metrics.canRedo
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
    var canUndo: Bool = false
    var canRedo: Bool = false
    var nextStrokeUndoSequence: Int = -1
    var nextStrokeRedoSequence: Int = -1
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
