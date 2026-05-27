import CoreGraphics
import Testing
@testable import SutuPad

struct CanvasTransformTests {
    @Test
    func defaultTransformMapsViewCenterToCanvasCenter() throws {
        let transform = CanvasTransform()
        let point = try #require(transform.canvasPoint(
            from: CGPoint(x: 512, y: 384),
            viewSize: CGSize(width: 1024, height: 768),
            canvasSize: CGSize(width: 400, height: 200)
        ))

        #expect(abs(point.x - 200) < 0.001)
        #expect(abs(point.y - 100) < 0.001)
    }

    @Test
    func pinchKeepsPreviousCanvasPointUnderCurrentCentroid() throws {
        var transform = CanvasTransform()
        let viewSize = CGSize(width: 1024, height: 768)
        let canvasSize = CGSize(width: 400, height: 200)
        let previousCentroid = CGPoint(x: 512, y: 384)
        let currentCentroid = CGPoint(x: 532, y: 404)
        let oldPoint = try #require(transform.canvasPoint(from: previousCentroid, viewSize: viewSize, canvasSize: canvasSize))

        transform.applyPinch(
            previousCentroid: previousCentroid,
            currentCentroid: currentCentroid,
            scaleFactor: 2,
            viewSize: viewSize,
            canvasSize: canvasSize
        )
        let newPoint = try #require(transform.canvasPoint(from: currentCentroid, viewSize: viewSize, canvasSize: canvasSize))

        #expect(abs(transform.zoom - 2) < 0.001)
        #expect(abs(newPoint.x - oldPoint.x) < 0.001)
        #expect(abs(newPoint.y - oldPoint.y) < 0.001)
    }
}
