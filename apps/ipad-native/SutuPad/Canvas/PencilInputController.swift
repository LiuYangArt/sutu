import UIKit

struct PencilSample {
    let location: CGPoint
    let pressure: Float
    let timestamp: TimeInterval
}

@MainActor
final class PencilInputController {
    func samples(from touches: Set<UITouch>, event: UIEvent?, in view: UIView) -> [PencilSample] {
        guard let touch = touches.first else {
            return []
        }

        let coalesced = event?.coalescedTouches(for: touch) ?? [touch]
        return coalesced.map { makeSample(from: $0, in: view) }
    }

    private func makeSample(from touch: UITouch, in view: UIView) -> PencilSample {
        let pressure: Float
        if touch.maximumPossibleForce > 0 {
            pressure = Float(touch.force / touch.maximumPossibleForce)
        } else {
            pressure = 1
        }

        return PencilSample(
            location: touch.location(in: view),
            pressure: pressure,
            timestamp: touch.timestamp
        )
    }
}
