import SwiftUI

struct BrushControlPanel: View {
    @Binding var brushSize: Float
    let metrics: CanvasMetrics
    let clearAction: () -> Void
    let benchmarkAction: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("SutuPad")
                    .font(.headline)
                Spacer()
                Button("Benchmark", action: benchmarkAction)
                    .buttonStyle(.bordered)
                Button("Clear", action: clearAction)
                    .buttonStyle(.borderedProminent)
            }

            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text("Brush")
                    Spacer()
                    Text("\(Int(brushSize)) px")
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
                Slider(value: $brushSize, in: 2...120, step: 1)
            }

            Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
                metricRow("Frame", String(format: "%.2f ms", metrics.frameTimeMs))
                metricRow("Avg", String(format: "%.2f ms", metrics.averageFrameTimeMs))
                metricRow("Samples", "\(metrics.totalSamples)")
                metricRow("Pressure", String(format: "%.2f", metrics.lastPressure))
                metricRow("Predicted", "\(metrics.predictedSamples)")
                metricRow("Dirty tiles", "\(metrics.dirtyTileCount)")
                metricRow("Last tiles", "\(metrics.lastAffectedTileCount)")
                metricRow("Tile draws", "\(metrics.totalTileDrawCount)")
                if let benchmark = metrics.benchmark {
                    metricRow("Bench", String(format: "%.2f ms", benchmark.elapsedMs))
                    metricRow("Bench frame", String(format: "%.2f ms", benchmark.frameTimeMs))
                    metricRow("Bench tiles", "\(benchmark.affectedTileCount)/\(benchmark.dirtyTileCount)")
                    metricRow("Bench samples", "\(benchmark.sampleCount)")
                }
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(.secondary)
        }
        .padding(16)
        .frame(width: 280)
        .background(.regularMaterial)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func metricRow(_ title: String, _ value: String) -> some View {
        GridRow {
            Text(title)
            Text(value)
                .foregroundStyle(.primary)
        }
    }
}
