import CoreGraphics

struct TileCoord: Hashable {
    let x: Int
    let y: Int
}

struct TileExtent: Equatable {
    let originX: Int
    let originY: Int
    let width: Int
    let height: Int
}

struct TileGrid {
    let canvasSize: CGSize
    let tileSize: Int
    let columns: Int
    let rows: Int

    init(canvasSize: CGSize, tileSize: Int = 512) {
        self.canvasSize = canvasSize
        self.tileSize = tileSize
        self.columns = Int(ceil(canvasSize.width / CGFloat(tileSize)))
        self.rows = Int(ceil(canvasSize.height / CGFloat(tileSize)))
    }

    var totalTileCount: Int {
        columns * rows
    }

    func affectedCoords(for positions: [SIMD2<Float>], radius: CGFloat) -> [TileCoord] {
        var coords: Set<TileCoord> = []

        for position in positions {
            let x = CGFloat(position.x)
            let y = CGFloat(position.y)
            let minColumn = clampedColumn(Int(floor((x - radius) / CGFloat(tileSize))))
            let maxColumn = clampedColumn(Int(floor((x + radius) / CGFloat(tileSize))))
            let minRow = clampedRow(Int(floor((y - radius) / CGFloat(tileSize))))
            let maxRow = clampedRow(Int(floor((y + radius) / CGFloat(tileSize))))

            for tileY in minRow...maxRow {
                for tileX in minColumn...maxColumn {
                    coords.insert(TileCoord(x: tileX, y: tileY))
                }
            }
        }

        return coords.sorted { lhs, rhs in
            if lhs.y == rhs.y {
                return lhs.x < rhs.x
            }
            return lhs.y < rhs.y
        }
    }

    func extent(for coord: TileCoord) -> TileExtent {
        let originX = coord.x * tileSize
        let originY = coord.y * tileSize
        let width = min(tileSize, Int(canvasSize.width) - originX)
        let height = min(tileSize, Int(canvasSize.height) - originY)
        return TileExtent(originX: originX, originY: originY, width: width, height: height)
    }

    private func clampedColumn(_ value: Int) -> Int {
        min(max(value, 0), columns - 1)
    }

    private func clampedRow(_ value: Int) -> Int {
        min(max(value, 0), rows - 1)
    }
}
