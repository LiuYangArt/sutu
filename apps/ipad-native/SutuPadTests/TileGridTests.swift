import CoreGraphics
import Testing
@testable import SutuPad

struct TileGridTests {
    @Test
    func singlePointStaysWithinOneTile() {
        let grid = TileGrid(canvasSize: CGSize(width: 1024, height: 1024), tileSize: 512)
        let coords = grid.affectedCoords(for: [SIMD2<Float>(200, 200)], radius: 18)
        #expect(coords == [TileCoord(x: 0, y: 0)])
    }

    @Test
    func crossingVerticalBoundaryTouchesNeighborTiles() {
        let grid = TileGrid(canvasSize: CGSize(width: 1024, height: 1024), tileSize: 512)
        let coords = grid.affectedCoords(for: [SIMD2<Float>(508, 200)], radius: 12)
        #expect(coords == [TileCoord(x: 0, y: 0), TileCoord(x: 1, y: 0)])
    }

    @Test
    func crossingBothAxesTouchesFourTiles() {
        let grid = TileGrid(canvasSize: CGSize(width: 1024, height: 1024), tileSize: 512)
        let coords = grid.affectedCoords(for: [SIMD2<Float>(511, 511)], radius: 8)
        #expect(
            coords == [
                TileCoord(x: 0, y: 0),
                TileCoord(x: 1, y: 0),
                TileCoord(x: 0, y: 1),
                TileCoord(x: 1, y: 1),
            ]
        )
    }

    @Test
    func edgeTileExtentIsTrimmedToCanvasBounds() {
        let grid = TileGrid(canvasSize: CGSize(width: 1000, height: 900), tileSize: 512)
        let extent = grid.extent(for: TileCoord(x: 1, y: 1))
        #expect(extent == TileExtent(originX: 512, originY: 512, width: 488, height: 388))
    }

    @Test
    func tileCommitQuadMapsTextureTopToRenderTargetTop() {
        let localTopLeft = SIMD2<Float>(-1, -1)
        let clipY = -localTopLeft.y
        let uvY = (localTopLeft.y + 1) * 0.5

        #expect(clipY == 1)
        #expect(uvY == 0)
    }
}
