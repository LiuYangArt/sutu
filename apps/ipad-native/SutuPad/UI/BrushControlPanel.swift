import SwiftUI

struct BrushControlPanel: View {
    @Binding var brushSettings: BrushSettings
    let metrics: CanvasMetrics
    let benchmarkAction: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("SutuPad")
                    .font(.headline)
                Spacer()
                Button("Benchmark", action: benchmarkAction)
                    .buttonStyle(.bordered)
            }

            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text("Size")
                    Spacer()
                    Text("\(Int(brushSettings.size)) px")
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
                Slider(value: $brushSettings.size, in: 2...120, step: 1)
            }

            VStack(alignment: .leading, spacing: 6) {
                sliderRow("Opacity", value: $brushSettings.opacity)
                sliderRow("Flow", value: $brushSettings.flow)
                HsvColorPicker(color: $brushSettings.color)
                Toggle("Pressure size", isOn: $brushSettings.pressureSizeEnabled)
                Toggle("Pressure opacity", isOn: $brushSettings.pressureOpacityEnabled)
                Toggle("Pressure flow", isOn: $brushSettings.pressureFlowEnabled)
            }

            VStack(alignment: .leading, spacing: 6) {
                Toggle("Stroke smoothing", isOn: $brushSettings.strokeSmoothingEnabled)
                percentSliderRow("Stabilization", value: $brushSettings.strokeStabilizationAmount)
                .disabled(!brushSettings.strokeSmoothingEnabled)
                percentSliderRow("Motion filtering", value: $brushSettings.strokeMotionFilteringAmount)
                .disabled(!brushSettings.strokeSmoothingEnabled)
                percentSliderRow("Expression", value: $brushSettings.strokeMotionFilteringExpression)
                .disabled(!brushSettings.strokeSmoothingEnabled)
            }

            Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
                metricRow("Frame", String(format: "%.2f ms", metrics.frameTimeMs))
                metricRow("Avg", String(format: "%.2f ms", metrics.averageFrameTimeMs))
                metricRow("Samples", "\(metrics.totalSamples)")
                metricRow("Pressure", String(format: "%.2f", metrics.lastPressure))
                metricRow("Predicted", "\(metrics.predictedSamples)")
                metricRow("Eff size", String(format: "%.1f", metrics.effectiveSize))
                metricRow("Eff opacity", String(format: "%.2f", metrics.effectiveOpacity))
                metricRow("Eff flow", String(format: "%.2f", metrics.effectiveFlow))
                metricRow("Active layer", metrics.activeLayerName)
                metricRow("Layers", "\(metrics.layerCount)")
                metricRow("Dirty tiles", "\(metrics.dirtyTileCount)")
                metricRow("Last tiles", "\(metrics.lastAffectedTileCount)")
                metricRow("Tile draws", "\(metrics.totalTileDrawCount)")
                if let benchmark = metrics.benchmark {
                    GridRow {
                        DisclosureGroup("Benchmark") {
                            Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
                                metricRow("Bench", String(format: "%.2f ms", benchmark.elapsedMs))
                                metricRow("Bench frame", String(format: "%.2f ms", benchmark.frameTimeMs))
                                metricRow("Bench tiles", "\(benchmark.affectedTileCount)/\(benchmark.dirtyTileCount)")
                                metricRow("Bench samples", "\(benchmark.sampleCount)")
                            }
                        }
                        Text("")
                    }
                }
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(.secondary)
        }
        .padding(16)
        .frame(width: 320)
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

    private func sliderRow(_ title: String, value: Binding<Float>) -> some View {
        floatSliderRow(title, value: value, range: 0.05...1, step: 0.01, suffix: "")
    }

    private func percentSliderRow(_ title: String, value: Binding<Float>) -> some View {
        let percentValue = Binding<Float>(
            get: { value.wrappedValue * 100 },
            set: { value.wrappedValue = min(max($0 / 100, 0), 1) }
        )
        return floatSliderRow(title, value: percentValue, range: 0...100, step: 0.1, suffix: "%")
    }

    private func floatSliderRow(_ title: String, value: Binding<Float>, range: ClosedRange<Float>, step: Float, suffix: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title)
                Spacer()
                Text(formattedValue(value.wrappedValue, step: step, suffix: suffix))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
            }
            Slider(value: value, in: range, step: step)
        }
    }

    private func formattedValue(_ value: Float, step: Float, suffix: String) -> String {
        let number = step >= 1 ? String(format: "%.0f", value) : String(format: "%.2f", value)
        return suffix.isEmpty ? number : "\(number) \(suffix)"
    }
}
