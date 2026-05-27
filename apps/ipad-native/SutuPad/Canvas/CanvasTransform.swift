import CoreGraphics

struct CanvasTransform {
    var zoom: CGFloat = 1
    var offset: CGPoint = .zero

    static let minZoom: CGFloat = 0.25
    static let maxZoom: CGFloat = 8

    func displayScale(viewSize: CGSize, canvasSize: CGSize) -> CGFloat {
        min(viewSize.width / canvasSize.width, viewSize.height / canvasSize.height) * zoom
    }

    func displayOrigin(viewSize: CGSize, canvasSize: CGSize) -> CGPoint {
        let scale = displayScale(viewSize: viewSize, canvasSize: canvasSize)
        let displayedSize = CGSize(width: canvasSize.width * scale, height: canvasSize.height * scale)
        return CGPoint(
            x: (viewSize.width - displayedSize.width) * 0.5 + offset.x,
            y: (viewSize.height - displayedSize.height) * 0.5 + offset.y
        )
    }

    func canvasPoint(from viewPoint: CGPoint, viewSize: CGSize, canvasSize: CGSize) -> CGPoint? {
        let scale = displayScale(viewSize: viewSize, canvasSize: canvasSize)
        guard scale > 0 else {
            return nil
        }

        let origin = displayOrigin(viewSize: viewSize, canvasSize: canvasSize)
        return CGPoint(x: (viewPoint.x - origin.x) / scale, y: (viewPoint.y - origin.y) / scale)
    }

    mutating func applyPinch(previousCentroid: CGPoint, currentCentroid: CGPoint, scaleFactor: CGFloat, viewSize: CGSize, canvasSize: CGSize) {
        guard scaleFactor.isFinite, scaleFactor > 0 else {
            return
        }

        let oldCanvasPoint = canvasPoint(from: previousCentroid, viewSize: viewSize, canvasSize: canvasSize)
        zoom = min(max(zoom * scaleFactor, Self.minZoom), Self.maxZoom)
        guard let oldCanvasPoint else {
            return
        }

        let newScale = displayScale(viewSize: viewSize, canvasSize: canvasSize)
        let displayedSize = CGSize(width: canvasSize.width * newScale, height: canvasSize.height * newScale)
        let centeredOrigin = CGPoint(
            x: (viewSize.width - displayedSize.width) * 0.5,
            y: (viewSize.height - displayedSize.height) * 0.5
        )
        let targetOrigin = CGPoint(
            x: currentCentroid.x - oldCanvasPoint.x * newScale,
            y: currentCentroid.y - oldCanvasPoint.y * newScale
        )
        offset = CGPoint(x: targetOrigin.x - centeredOrigin.x, y: targetOrigin.y - centeredOrigin.y)
    }
}
