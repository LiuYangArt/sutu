import SwiftUI

struct CanvasHostView: UIViewRepresentable {
    let brushSettings: BrushSettings
    let layers: [LayerModel]
    let activeLayerId: String
    let layerStateGeneration: Int
    let clearLayerGeneration: Int
    let benchmarkGeneration: Int
    let undoGeneration: Int
    let redoGeneration: Int
    @Binding var metrics: CanvasMetrics

    func makeUIView(context: Context) -> SutuMetalCanvasView {
        let view = SutuMetalCanvasView()
        view.metricsHandler = { metrics in
            Task { @MainActor in
                self.metrics = metrics
            }
        }
        return view
    }

    func updateUIView(_ uiView: SutuMetalCanvasView, context: Context) {
        uiView.controller.brushSettings = brushSettings
        uiView.syncLayersIfNeeded(layers: layers, activeLayerId: activeLayerId, generation: layerStateGeneration)
        uiView.clearActiveLayerIfNeeded(clearLayerGeneration: clearLayerGeneration)
        uiView.runBenchmarkIfNeeded(benchmarkGeneration: benchmarkGeneration)
        uiView.undoIfNeeded(undoGeneration: undoGeneration)
        uiView.redoIfNeeded(redoGeneration: redoGeneration)
    }
}
