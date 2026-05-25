import SwiftUI

struct RootView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        @Bindable var appState = appState

        ZStack(alignment: .topLeading) {
            CanvasHostView(
                brushSize: appState.brushSize,
                clearGeneration: appState.clearGeneration,
                metrics: $appState.metrics
            )
            .ignoresSafeArea()

            BrushControlPanel(
                brushSize: $appState.brushSize,
                metrics: appState.metrics,
                clearAction: appState.requestClearCanvas
            )
            .padding(20)
        }
        .background(Color(red: 0.11, green: 0.12, blue: 0.13))
    }
}
