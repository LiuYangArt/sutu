import UIKit

struct PencilSample {
    let location: CGPoint
    let pressure: Float
    let timestamp: TimeInterval
    let isPredicted: Bool
}

@MainActor
final class PencilInputController {
    func samples(from touches: Set<UITouch>, event: UIEvent?, in view: UIView) -> ([PencilSample], [PencilSample]) {
        guard let touch = touches.first else {
            return ([], [])
        }

        let coalesced = event?.coalescedTouches(for: touch) ?? [touch]
        let predicted = event?.predictedTouches(for: touch) ?? []

        return (
            coalesced.map { makeSample(from: $0, in: view, isPredicted: false) },
            predicted.map { makeSample(from: $0, in: view, isPredicted: true) }
        )
    }

    private func makeSample(from touch: UITouch, in view: UIView, isPredicted: Bool) -> PencilSample {
        let pressure: Float
        if touch.maximumPossibleForce > 0 {
            pressure = Float(touch.force / touch.maximumPossibleForce)
        } else {
            pressure = 1
        }

        return PencilSample(
            location: touch.location(in: view),
            pressure: pressure,
            timestamp: touch.timestamp,
            isPredicted: isPredicted
        )
    }
}
