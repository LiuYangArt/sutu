import Metal

struct MetalStrokeHistorySnapshot {
    let coord: TileCoord
    let beforeTexture: MTLTexture
    let afterTexture: MTLTexture
}

struct MetalStrokeHistoryEntry {
    let sequence: Int
    let layerId: String
    let snapshots: [MetalStrokeHistorySnapshot]
}

@MainActor
final class MetalStrokeHistoryStore {
    private let maxHistorySize: Int
    private var undoStack: [MetalStrokeHistoryEntry] = []
    private var redoStack: [MetalStrokeHistoryEntry] = []

    init(maxHistorySize: Int = 50) {
        self.maxHistorySize = maxHistorySize
    }

    var canUndo: Bool { !undoStack.isEmpty }
    var canRedo: Bool { !redoStack.isEmpty }
    var nextUndoSequence: Int { undoStack.last?.sequence ?? -1 }
    var nextRedoSequence: Int { redoStack.last?.sequence ?? -1 }

    func push(_ entry: MetalStrokeHistoryEntry) {
        guard !entry.snapshots.isEmpty else {
            return
        }
        undoStack.append(entry)
        if undoStack.count > maxHistorySize {
            undoStack.removeFirst(undoStack.count - maxHistorySize)
        }
        redoStack.removeAll(keepingCapacity: true)
    }

    func undo() -> MetalStrokeHistoryEntry? {
        guard let entry = undoStack.popLast() else {
            return nil
        }
        redoStack.append(entry)
        return entry
    }

    func redo() -> MetalStrokeHistoryEntry? {
        guard let entry = redoStack.popLast() else {
            return nil
        }
        undoStack.append(entry)
        return entry
    }

    func clear() {
        undoStack.removeAll(keepingCapacity: true)
        redoStack.removeAll(keepingCapacity: true)
    }
}
