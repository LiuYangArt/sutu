import Metal

struct MetalTile {
    let coord: TileCoord
    let origin: SIMD2<Float>
    let size: SIMD2<Float>
    let texture: MTLTexture
}

struct TileDrawStats: Equatable {
    var dirtyTileCount: Int = 0
    var lastAffectedTileCount: Int = 0
    var lastTileDrawCount: Int = 0
    var totalTileDrawCount: Int = 0
}

@MainActor
final class MetalTileStore {
    private let device: MTLDevice
    private let tileGrid: TileGrid
    private let clearColor: MTLClearColor
    private var tiles: [TileCoord: MetalTile] = [:]
    private var dirtyTiles: Set<TileCoord> = []
    private var newlyCreatedTiles: Set<TileCoord> = []

    init(device: MTLDevice, canvasSize: CGSize, tileSize: Int = 512, clearColor: MTLClearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)) {
        self.device = device
        self.tileGrid = TileGrid(canvasSize: canvasSize, tileSize: tileSize)
        self.clearColor = clearColor
    }

    var dirtyTileCount: Int {
        dirtyTiles.count
    }

    func reset() {
        tiles.removeAll(keepingCapacity: true)
        dirtyTiles.removeAll(keepingCapacity: true)
        newlyCreatedTiles.removeAll(keepingCapacity: true)
    }

    func existingTiles() -> [MetalTile] {
        tiles.values.sorted { lhs, rhs in
            lhs.coord.y == rhs.coord.y ? lhs.coord.x < rhs.coord.x : lhs.coord.y < rhs.coord.y
        }
    }

    func existingTileCoords() -> [TileCoord] {
        existingTiles().map(\.coord)
    }

    func tiles(for coords: [TileCoord]) -> [MetalTile] {
        coords.map { tile(for: $0) }
    }

    func tile(forExistingOrNew coord: TileCoord) -> MetalTile {
        tile(for: coord)
    }

    func tile(forExisting coord: TileCoord) -> MetalTile? {
        tiles[coord]
    }

    func markDirty(_ coords: [TileCoord]) {
        dirtyTiles.formUnion(coords)
    }

    func renderClearColor() -> MTLClearColor {
        clearColor
    }

    func drainNewlyCreatedTileCoords() -> Set<TileCoord> {
        let coords = newlyCreatedTiles
        newlyCreatedTiles.removeAll(keepingCapacity: true)
        return coords
    }

    func tiles(affectedBy samples: [BrushSample], brushSize: Float) -> [MetalTile] {
        let radius = CGFloat(max(1, brushSize))
        let positions = samples.map(\.position)
        let coords = tileGrid.affectedCoords(for: positions, radius: radius)
        dirtyTiles.formUnion(coords)
        return coords.map { tile(for: $0) }
    }

    private func tile(for coord: TileCoord) -> MetalTile {
        if let existing = tiles[coord] {
            return existing
        }

        let extent = tileGrid.extent(for: coord)
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .bgra8Unorm,
            width: extent.width,
            height: extent.height,
            mipmapped: false
        )
        descriptor.usage = [.renderTarget, .shaderRead, .shaderWrite]
        descriptor.storageMode = .private

        guard let texture = device.makeTexture(descriptor: descriptor) else {
            fatalError("Failed to create tile texture at \(coord.x),\(coord.y)")
        }

        let tile = MetalTile(
            coord: coord,
            origin: SIMD2(Float(extent.originX), Float(extent.originY)),
            size: SIMD2(Float(extent.width), Float(extent.height)),
            texture: texture
        )
        tiles[coord] = tile
        newlyCreatedTiles.insert(coord)
        return tile
    }
}
