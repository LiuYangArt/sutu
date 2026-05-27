import CoreGraphics
import Metal

struct MetalLayerEntry {
    let model: LayerModel
    let tileStore: MetalTileStore
}

@MainActor
final class MetalLayerStore {
    private let device: MTLDevice
    private let canvasSize: CGSize
    private var tileStoresByLayerId: [String: MetalTileStore] = [:]
    private var layers: [LayerModel] = []
    private var activeLayerId: String?

    init(device: MTLDevice, canvasSize: CGSize) {
        self.device = device
        self.canvasSize = canvasSize
    }

    func sync(layers: [LayerModel], activeLayerId: String) {
        self.layers = layers
        self.activeLayerId = activeLayerId

        let validIds = Set(layers.map(\.id))
        tileStoresByLayerId = tileStoresByLayerId.filter { validIds.contains($0.key) }

        for layer in layers where tileStoresByLayerId[layer.id] == nil {
            tileStoresByLayerId[layer.id] = MetalTileStore(device: device, canvasSize: canvasSize)
        }
    }

    func activeLayer() -> LayerModel? {
        guard let activeLayerId else {
            return nil
        }
        return layers.first { $0.id == activeLayerId }
    }

    func isActiveLayer(_ layerId: String) -> Bool {
        activeLayerId == layerId
    }

    func activeTileStore() -> MetalTileStore? {
        guard let activeLayerId else {
            return nil
        }
        return tileStoresByLayerId[activeLayerId]
    }

    func renderEntries() -> [MetalLayerEntry] {
        layers.compactMap { layer in
            guard let tileStore = tileStoresByLayerId[layer.id] else {
                return nil
            }
            return MetalLayerEntry(model: layer, tileStore: tileStore)
        }
    }

    func resetAll() {
        for store in tileStoresByLayerId.values {
            store.reset()
        }
    }

    func dirtyTileCount() -> Int {
        tileStoresByLayerId.values.reduce(0) { $0 + $1.dirtyTileCount }
    }
}
