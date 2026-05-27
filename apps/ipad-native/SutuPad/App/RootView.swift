import SwiftUI

struct RootView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        @Bindable var appState = appState

        ZStack(alignment: .topLeading) {
            CanvasHostView(
                brushSettings: appState.brushSettings,
                clearGeneration: appState.clearGeneration,
                benchmarkGeneration: appState.benchmarkGeneration,
                metrics: $appState.metrics
            )
            .ignoresSafeArea()

            BrushControlPanel(
                brushSettings: $appState.brushSettings,
                metrics: appState.metrics,
                clearAction: appState.requestClearCanvas,
                benchmarkAction: appState.requestTileBenchmark
            )
            .padding(20)
        }
        .background(Color(red: 0.11, green: 0.12, blue: 0.13))
    }
}
