import SwiftUI

struct CanvasHostView: UIViewRepresentable {
    let brushSize: Float
    let clearGeneration: Int
    let benchmarkGeneration: Int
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
        uiView.controller.brushSize = brushSize
        uiView.clearCanvasIfNeeded(clearGeneration: clearGeneration)
        uiView.runBenchmarkIfNeeded(benchmarkGeneration: benchmarkGeneration)
    }
}
