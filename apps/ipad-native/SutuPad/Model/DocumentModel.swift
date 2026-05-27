import Observation

@Observable
@MainActor
final class DocumentModel {
    var layers: [LayerModel]
    var activeLayerId: String
    var layerStateGeneration = 0
    var clearLayerGeneration = 0
    private var undoStack: [DocumentHistoryEntry] = []
    private var redoStack: [DocumentHistoryEntry] = []
    private let maxHistorySize = 50

    init() {
        let baseLayer = LayerModel(name: "Layer 1")
        layers = [baseLayer]
        activeLayerId = baseLayer.id
    }

    var activeLayer: LayerModel? {
        layers.first { $0.id == activeLayerId }
    }

    var canUndo: Bool { !undoStack.isEmpty }
    var canRedo: Bool { !redoStack.isEmpty }
    var nextUndoSequence: Int { undoStack.last?.sequence ?? -1 }
    var nextRedoSequence: Int { redoStack.last?.sequence ?? -1 }

    func addLayer() {
        let layer = LayerModel(name: "Layer \(layers.count + 1)")
        let insertIndex = (layers.firstIndex { $0.id == activeLayerId } ?? layers.count - 1) + 1
        let previousActiveLayerId = activeLayerId
        layers.insert(layer, at: min(insertIndex, layers.count))
        activeLayerId = layer.id
        pushHistory(.addLayer(sequence: HistorySequenceGenerator.next(), layer: layer, index: insertIndex, previousActiveLayerId: previousActiveLayerId))
        layerStateGeneration += 1
    }

    func deleteActiveLayer() {
        guard layers.count > 1, let index = activeLayerIndex() else {
            return
        }
        let deletedLayer = layers.remove(at: index)
        let previousActiveLayerId = activeLayerId
        activeLayerId = layers[min(index, layers.count - 1)].id
        pushHistory(.deleteLayer(sequence: HistorySequenceGenerator.next(), layer: deletedLayer, index: index, previousActiveLayerId: previousActiveLayerId, nextActiveLayerId: activeLayerId))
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
        updateLayerProps(layerId) { $0.isVisible = isVisible }
    }

    func setOpacity(layerId: String, opacity: Float) {
        updateLayerProps(layerId) { $0.opacity = min(max(opacity, 0), 1) }
    }

    func clearActiveLayer() {
        clearLayerGeneration += 1
    }

    func moveActiveLayerUp() {
        guard let index = activeLayerIndex(), index < layers.count - 1 else {
            return
        }
        let beforeLayers = layers
        let beforeActiveLayerId = activeLayerId
        layers.swapAt(index, index + 1)
        pushHistory(.layerOrder(sequence: HistorySequenceGenerator.next(), beforeLayers: beforeLayers, beforeActiveLayerId: beforeActiveLayerId, afterLayers: layers, afterActiveLayerId: activeLayerId))
        layerStateGeneration += 1
    }

    func moveActiveLayerDown() {
        guard let index = activeLayerIndex(), index > 0 else {
            return
        }
        let beforeLayers = layers
        let beforeActiveLayerId = activeLayerId
        layers.swapAt(index, index - 1)
        pushHistory(.layerOrder(sequence: HistorySequenceGenerator.next(), beforeLayers: beforeLayers, beforeActiveLayerId: beforeActiveLayerId, afterLayers: layers, afterActiveLayerId: activeLayerId))
        layerStateGeneration += 1
    }

    func undo() {
        guard let entry = undoStack.popLast() else {
            return
        }
        applyUndo(entry)
        redoStack.append(entry)
    }

    func redo() {
        guard let entry = redoStack.popLast() else {
            return
        }
        applyRedo(entry)
        undoStack.append(entry)
    }

    private func activeLayerIndex() -> Int? {
        layers.firstIndex { $0.id == activeLayerId }
    }

    private func updateLayerProps(_ id: String, mutate: (inout LayerModel) -> Void) {
        guard let index = layers.firstIndex(where: { $0.id == id }) else {
            return
        }
        let before = propsSnapshot(layers[index])
        mutate(&layers[index])
        let after = propsSnapshot(layers[index])
        guard before != after else {
            return
        }
        pushLayerPropsHistory(layerId: id, before: before, after: after)
        layerStateGeneration += 1
    }

    private func propsSnapshot(_ layer: LayerModel) -> LayerPropsSnapshot {
        LayerPropsSnapshot(opacity: layer.opacity, isVisible: layer.isVisible, isLocked: layer.isLocked)
    }

    private func pushLayerPropsHistory(layerId: String, before: LayerPropsSnapshot, after: LayerPropsSnapshot) {
        if redoStack.isEmpty,
           let last = undoStack.last,
           case let .layerProps(_, lastLayerId, lastBefore, _) = last,
           lastLayerId == layerId {
            undoStack[undoStack.count - 1] = .layerProps(sequence: last.sequence, layerId: layerId, before: lastBefore, after: after)
            return
        }
        pushHistory(.layerProps(sequence: HistorySequenceGenerator.next(), layerId: layerId, before: before, after: after))
    }

    private func pushHistory(_ entry: DocumentHistoryEntry) {
        undoStack.append(entry)
        if undoStack.count > maxHistorySize {
            undoStack.removeFirst(undoStack.count - maxHistorySize)
        }
        redoStack.removeAll(keepingCapacity: true)
    }

    private func applyUndo(_ entry: DocumentHistoryEntry) {
        switch entry {
        case let .addLayer(_, layer, _, previousActiveLayerId):
            layers.removeAll { $0.id == layer.id }
            activeLayerId = layers.contains { $0.id == previousActiveLayerId } ? previousActiveLayerId : (layers.last?.id ?? activeLayerId)
        case let .deleteLayer(_, layer, index, previousActiveLayerId, _):
            layers.insert(layer, at: min(index, layers.count))
            activeLayerId = previousActiveLayerId
        case let .layerProps(_, layerId, before, _):
            applyProps(layerId: layerId, props: before)
        case let .layerOrder(_, beforeLayers, beforeActiveLayerId, _, _):
            layers = beforeLayers
            activeLayerId = beforeActiveLayerId
        }
        layerStateGeneration += 1
    }

    private func applyRedo(_ entry: DocumentHistoryEntry) {
        switch entry {
        case let .addLayer(_, layer, index, _):
            layers.insert(layer, at: min(index, layers.count))
            activeLayerId = layer.id
        case let .deleteLayer(_, layer, _, _, nextActiveLayerId):
            layers.removeAll { $0.id == layer.id }
            activeLayerId = layers.contains { $0.id == nextActiveLayerId } ? nextActiveLayerId : (layers.last?.id ?? activeLayerId)
        case let .layerProps(_, layerId, _, after):
            applyProps(layerId: layerId, props: after)
        case let .layerOrder(_, _, _, afterLayers, afterActiveLayerId):
            layers = afterLayers
            activeLayerId = afterActiveLayerId
        }
        layerStateGeneration += 1
    }

    private func applyProps(layerId: String, props: LayerPropsSnapshot) {
        guard let index = layers.firstIndex(where: { $0.id == layerId }) else {
            return
        }
        layers[index].opacity = props.opacity
        layers[index].isVisible = props.isVisible
        layers[index].isLocked = props.isLocked
    }
}
