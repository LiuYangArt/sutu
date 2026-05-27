import SwiftUI

struct RootView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        @Bindable var appState = appState

        ZStack(alignment: .topLeading) {
            CanvasHostView(
                brushSettings: appState.brushSettings,
                layers: appState.document.layers,
                activeLayerId: appState.document.activeLayerId,
                layerStateGeneration: appState.document.layerStateGeneration,
                clearLayerGeneration: appState.document.clearLayerGeneration,
                benchmarkGeneration: appState.benchmarkGeneration,
                metrics: $appState.metrics
            )
            .ignoresSafeArea()

            BrushControlPanel(
                brushSettings: $appState.brushSettings,
                metrics: appState.metrics,
                benchmarkAction: appState.requestTileBenchmark
            )
            .padding(20)

            VStack {
                Spacer()
                LayerPanel(document: appState.document)
                    .padding(20)
            }
        }
        .background(Color(red: 0.11, green: 0.12, blue: 0.13))
    }
}
