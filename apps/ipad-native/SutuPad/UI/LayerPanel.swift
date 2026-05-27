import SwiftUI

struct LayerPanel: View {
    @Bindable var document: DocumentModel

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Layers")
                    .font(.headline)
                Spacer()
                Button(action: document.addLayer) {
                    Image(systemName: "plus")
                }
                Button(action: document.deleteActiveLayer) {
                    Image(systemName: "trash")
                }
                .disabled(document.layers.count <= 1)
            }

            ForEach(document.layers.reversed()) { layer in
                layerRow(layer)
            }

            HStack {
                Button("Down", action: document.moveActiveLayerDown)
                Button("Up", action: document.moveActiveLayerUp)
                Spacer()
                Button("Clear", action: document.clearActiveLayer)
                    .buttonStyle(.borderedProminent)
            }
            .font(.caption)
        }
        .padding(14)
        .frame(width: 280)
        .background(.regularMaterial)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func layerRow(_ layer: LayerModel) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Button(action: { document.setVisibility(layerId: layer.id, isVisible: !layer.isVisible) }) {
                    Image(systemName: layer.isVisible ? "eye" : "eye.slash")
                }
                .buttonStyle(.plain)

                Button(action: { document.selectLayer(layer.id) }) {
                    HStack {
                        Text(layer.name)
                        Spacer()
                        if layer.id == document.activeLayerId {
                            Image(systemName: "checkmark.circle.fill")
                        }
                    }
                }
                .buttonStyle(.plain)
            }

            HStack {
                Text("Opacity")
                Slider(
                    value: Binding(
                        get: { layer.opacity },
                        set: { document.setOpacity(layerId: layer.id, opacity: $0) }
                    ),
                    in: 0...1,
                    step: 0.01
                )
                Text(String(format: "%.0f%%", layer.opacity * 100))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
            }
            .font(.caption)
        }
        .padding(8)
        .background(layer.id == document.activeLayerId ? Color.accentColor.opacity(0.18) : Color.black.opacity(0.12))
        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
    }
}

