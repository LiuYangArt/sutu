import Observation

@Observable
final class DocumentModel {
    var layers: [LayerModel]
    var activeLayerId: String
    var layerStateGeneration = 0
    var clearLayerGeneration = 0

    init() {
        let baseLayer = LayerModel(name: "Layer 1")
        layers = [baseLayer]
        activeLayerId = baseLayer.id
    }

    var activeLayer: LayerModel? {
        layers.first { $0.id == activeLayerId }
    }

    func addLayer() {
        let layer = LayerModel(name: "Layer \(layers.count + 1)")
        let insertIndex = (layers.firstIndex { $0.id == activeLayerId } ?? layers.count - 1) + 1
        layers.insert(layer, at: min(insertIndex, layers.count))
        activeLayerId = layer.id
        layerStateGeneration += 1
    }

    func deleteActiveLayer() {
        guard layers.count > 1, let index = activeLayerIndex() else {
            return
        }
        layers.remove(at: index)
        activeLayerId = layers[min(index, layers.count - 1)].id
        layerStateGeneration += 1
    }

    func selectLayer(_ id: String) {
        guard layers.contains(where: { $0.id == id }) else {
            return
        }
        activeLayerId = id
        layerStateGeneration += 1
    }

    func setVisibility(layerId: String, isVisible: Bool) {
        updateLayer(layerId) { $0.isVisible = isVisible }
    }

    func setOpacity(layerId: String, opacity: Float) {
        updateLayer(layerId) { $0.opacity = min(max(opacity, 0), 1) }
    }

    func clearActiveLayer() {
        clearLayerGeneration += 1
    }

    func moveActiveLayerUp() {
        guard let index = activeLayerIndex(), index < layers.count - 1 else {
            return
        }
        layers.swapAt(index, index + 1)
        layerStateGeneration += 1
    }

    func moveActiveLayerDown() {
        guard let index = activeLayerIndex(), index > 0 else {
            return
        }
        layers.swapAt(index, index - 1)
        layerStateGeneration += 1
    }

    private func activeLayerIndex() -> Int? {
        layers.firstIndex { $0.id == activeLayerId }
    }

    private func updateLayer(_ id: String, mutate: (inout LayerModel) -> Void) {
        guard let index = layers.firstIndex(where: { $0.id == id }) else {
            return
        }
        mutate(&layers[index])
        layerStateGeneration += 1
    }
}

