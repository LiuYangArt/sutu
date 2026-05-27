import Foundation

struct LayerModel: Identifiable, Equatable {
    let id: String
    var name: String
    var opacity: Float
    var isVisible: Bool
    var isLocked: Bool

    init(
        id: String = UUID().uuidString,
        name: String,
        opacity: Float = 1,
        isVisible: Bool = true,
        isLocked: Bool = false
    ) {
        self.id = id
        self.name = name
        self.opacity = opacity
        self.isVisible = isVisible
        self.isLocked = isLocked
    }
}

