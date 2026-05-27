struct LayerPropsSnapshot: Equatable {
    var opacity: Float
    var isVisible: Bool
    var isLocked: Bool
}

enum DocumentHistoryEntry: Equatable {
    case addLayer(sequence: Int, layer: LayerModel, index: Int, previousActiveLayerId: String)
    case deleteLayer(sequence: Int, layer: LayerModel, index: Int, previousActiveLayerId: String, nextActiveLayerId: String)
    case layerProps(sequence: Int, layerId: String, before: LayerPropsSnapshot, after: LayerPropsSnapshot)
    case layerOrder(sequence: Int, beforeLayers: [LayerModel], beforeActiveLayerId: String, afterLayers: [LayerModel], afterActiveLayerId: String)

    var sequence: Int {
        switch self {
        case let .addLayer(sequence, _, _, _),
             let .deleteLayer(sequence, _, _, _, _),
             let .layerProps(sequence, _, _, _),
             let .layerOrder(sequence, _, _, _, _):
            sequence
        }
    }
}
