import Foundation
import simd

struct StrokeSmoothingSample: Equatable {
    var position: SIMD2<Float>
    var pressure: Float
}

struct SmootherInputSample: Equatable {
    var position: SIMD2<Float>
    var pressure: Float
    var timestamp: TimeInterval
}

struct LeashSplineSmoothingSettings: Equatable {
    var stabilizationAmount: Float
    var motionFilteringAmount: Float
    var motionFilteringExpression: Float
    var leashRadiusCanvas: Float
    /// Speed (canvas units/sec) below which the leash radius stays at its minimum.
    var speedRadiusLowCanvas: Float
    /// Speed (canvas units/sec) at/above which the leash radius reaches full value.
    var speedRadiusHighCanvas: Float
    /// Fraction of leashRadiusCanvas used as the minimum radius at low speed (0..1).
    var minRadiusFraction: Float
    var controlSpacingCanvas: Float
    var outputSpacingCanvas: Float
    var dwellSpeedThresholdCanvas: Float
    var dwellActivationSeconds: Float
    var dwellCatchUpTau: Float

    static let fallback = LeashSplineSmoothingSettings(
        stabilizationAmount: 0,
        motionFilteringAmount: 0.01,
        motionFilteringExpression: 0.003,
        leashRadiusCanvas: 1.88,
        speedRadiusLowCanvas: 60,
        speedRadiusHighCanvas: 700,
        minRadiusFraction: 0.12,
        controlSpacingCanvas: 3,
        outputSpacingCanvas: 1.08,
        dwellSpeedThresholdCanvas: 12,
        dwellActivationSeconds: 0.1,
        dwellCatchUpTau: 0.1
    )
}

struct LeashSplineStrokeUpdate: Equatable {
    var committedSamples: [StrokeSmoothingSample]
    var tailSamples: [StrokeSmoothingSample]
}

private struct OneEuroAxisState {
    var hasPrev = false
    var prevRaw: Float = 0
    var prevFiltered: Float = 0
    var prevDxFiltered: Float = 0
}

private let fineSteps = 16
private let tailLeashAppendThreshold: Float = 0.25
private let endpointSnapEpsilon: Float = 0.001

private func oneEuroAlpha(cutoffHz: Float, dt: Float) -> Float {
    let tau = 1 / (2 * Float.pi * max(cutoffHz, 0.000001))
    return 1 / (1 + tau / dt)
}

private func oneEuroStep(
    state: inout OneEuroAxisState,
    value: Float,
    dt: Float,
    minCutoff: Float,
    beta: Float,
    dCutoff: Float = 1
) -> Float {
    if !state.hasPrev {
        state.hasPrev = true
        state.prevRaw = value
        state.prevFiltered = value
        state.prevDxFiltered = 0
        return value
    }

    let dx = (value - state.prevRaw) / dt
    let alphaD = oneEuroAlpha(cutoffHz: dCutoff, dt: dt)
    let edx = alphaD * dx + (1 - alphaD) * state.prevDxFiltered
    let cutoff = minCutoff + beta * abs(edx)
    let alpha = oneEuroAlpha(cutoffHz: cutoff, dt: dt)
    let filtered = alpha * value + (1 - alpha) * state.prevFiltered
    state.prevRaw = value
    state.prevDxFiltered = edx
    state.prevFiltered = filtered
    return filtered
}

private func clamp(_ value: Float, min lowerBound: Float, max upperBound: Float) -> Float {
    Swift.min(Swift.max(value, lowerBound), upperBound)
}

private func clamp01(_ value: Float) -> Float {
    guard value.isFinite else {
        return 0
    }
    return clamp(value, min: 0, max: 1)
}

private func mix(_ a: Float, _ b: Float, _ t: Float) -> Float {
    a + (b - a) * t
}

private func mix(_ a: SIMD2<Float>, _ b: SIMD2<Float>, _ t: Float) -> SIMD2<Float> {
    a + (b - a) * t
}

private func distanceBetween(_ a: SIMD2<Float>, _ b: SIMD2<Float>) -> Float {
    simd_distance(a, b)
}

private func normalized(_ value: SIMD2<Float>) -> SIMD2<Float> {
    let length = simd_length(value)
    if length <= 0.000000001 {
        return .zero
    }
    return value / length
}

private func clampVectorLength(_ value: SIMD2<Float>, maxLength: Float) -> SIMD2<Float> {
    let length = simd_length(value)
    if length <= maxLength || length <= 0.000000001 {
        return value
    }
    return value * (maxLength / length)
}

private func catmullRomAt(
    _ p0: StrokeSmoothingSample,
    _ p1: StrokeSmoothingSample,
    _ p2: StrokeSmoothingSample,
    _ p3: StrokeSmoothingSample,
    t: Float
) -> StrokeSmoothingSample {
    let t2 = t * t
    let t3 = t2 * t
    func c(_ a: Float, _ b: Float, _ cc: Float, _ d: Float) -> Float {
        0.5 * (2 * b + (-a + cc) * t + (2 * a - 5 * b + 4 * cc - d) * t2 + (-a + 3 * b - 3 * cc + d) * t3)
    }
    return StrokeSmoothingSample(
        position: SIMD2<Float>(
            c(p0.position.x, p1.position.x, p2.position.x, p3.position.x),
            c(p0.position.y, p1.position.y, p2.position.y, p3.position.y)
        ),
        pressure: c(p0.pressure, p1.pressure, p2.pressure, p3.pressure)
    )
}

private func sampleCatmullRomSegment(
    _ p0: StrokeSmoothingSample,
    _ p1: StrokeSmoothingSample,
    _ p2: StrokeSmoothingSample,
    _ p3: StrokeSmoothingSample,
    steps: Int = fineSteps
) -> [StrokeSmoothingSample] {
    var points: [StrokeSmoothingSample] = []
    points.reserveCapacity(steps + 1)
    for index in 0...steps {
        points.append(catmullRomAt(p0, p1, p2, p3, t: Float(index) / Float(steps)))
    }
    return points
}

private struct Tangent {
    var position: SIMD2<Float>
    var pressure: Float
}

private func hermiteAt(
    _ p1: StrokeSmoothingSample,
    _ p2: StrokeSmoothingSample,
    _ m1: Tangent,
    _ m2: Tangent,
    t: Float
) -> StrokeSmoothingSample {
    let t2 = t * t
    let t3 = t2 * t
    let h00 = 2 * t3 - 3 * t2 + 1
    let h10 = t3 - 2 * t2 + t
    let h01 = -2 * t3 + 3 * t2
    let h11 = t3 - t2
    return StrokeSmoothingSample(
        position: h00 * p1.position + h10 * m1.position + h01 * p2.position + h11 * m2.position,
        pressure: h00 * p1.pressure + h10 * m1.pressure + h01 * p2.pressure + h11 * m2.pressure
    )
}

private func sampleTailEndSegment(
    _ p0: StrokeSmoothingSample,
    _ p1: StrokeSmoothingSample,
    _ p2: StrokeSmoothingSample,
    velocity: SIMD2<Float>,
    steps: Int = fineSteps
) -> [StrokeSmoothingSample] {
    let m1 = Tangent(position: (p2.position - p0.position) / 2, pressure: (p2.pressure - p0.pressure) / 2)
    let velocityLength = simd_length(velocity)
    let segmentLength = distanceBetween(p1.position, p2.position)
    let m2: Tangent = velocityLength > 0.0001
        ? Tangent(position: (velocity / velocityLength) * segmentLength, pressure: p2.pressure - p1.pressure)
        : Tangent(position: p2.position - p1.position, pressure: p2.pressure - p1.pressure)

    var points: [StrokeSmoothingSample] = []
    points.reserveCapacity(steps + 1)
    for index in 0...steps {
        points.append(hermiteAt(p1, p2, m1, m2, t: Float(index) / Float(steps)))
    }
    return points
}

private func resampleFinePolyline(
    points: [StrokeSmoothingSample],
    spacing: Float,
    residual: Float
) -> (dabs: [StrokeSmoothingSample], residual: Float) {
    var dabs: [StrokeSmoothingSample] = []
    var acc = residual
    let step = max(spacing, 0.0001)
    guard points.count >= 2 else {
        return (dabs, acc)
    }

    for index in 1..<points.count {
        let a = points[index - 1]
        let b = points[index]
        let segmentLength = distanceBetween(a.position, b.position)
        if segmentLength <= 0.000000001 {
            continue
        }

        var traveled: Float = 0
        while acc + (segmentLength - traveled) >= step {
            let need = step - acc
            traveled += need
            let t = traveled / segmentLength
            dabs.append(StrokeSmoothingSample(
                position: a.position + (b.position - a.position) * t,
                pressure: a.pressure + (b.pressure - a.pressure) * t
            ))
            acc = 0
        }
        acc += segmentLength - traveled
    }
    return (dabs, acc)
}

private func appendOrReplaceEndpoint(_ sample: StrokeSmoothingSample, in samples: inout [StrokeSmoothingSample]) {
    if let last = samples.last {
        if distanceBetween(last.position, sample.position) > endpointSnapEpsilon {
            samples.append(sample)
        } else {
            samples[samples.count - 1] = sample
        }
    } else {
        samples.append(sample)
    }
}

final class LeashSplineStrokeSmoother {
    private var oneEuroX = OneEuroAxisState()
    private var oneEuroY = OneEuroAxisState()
    private var oneEuroPressure = OneEuroAxisState()
    private var prevStageATimestamp: TimeInterval?

    private var leashPoint: SIMD2<Float>?
    private var leashPressure: Float = 0

    private var controls: [StrokeSmoothingSample] = []
    private var lastControlEmitPosition: SIMD2<Float>?
    private var committedSegmentEnd = -1
    private var committedArcResidual: Float = 0
    private var distanceSinceLastControl: Float = 0
    private var residualSum = SIMD2<Float>.zero
    private var residualCount = 0
    private var prevExpressionOffset = SIMD2<Float>.zero

    private var latestRawSample: SmootherInputSample?
    private var prevRawSample: SmootherInputSample?
    private var recentRawVelocity = SIMD2<Float>.zero
    private var smoothedRawSpeed: Float = 0
    private var dwellSeconds: Float = 0
    private var dwellPinned = false

    func reset() {
        oneEuroX = OneEuroAxisState()
        oneEuroY = OneEuroAxisState()
        oneEuroPressure = OneEuroAxisState()
        prevStageATimestamp = nil
        leashPoint = nil
        leashPressure = 0
        controls = []
        lastControlEmitPosition = nil
        committedSegmentEnd = -1
        committedArcResidual = 0
        distanceSinceLastControl = 0
        residualSum = .zero
        residualCount = 0
        prevExpressionOffset = .zero
        latestRawSample = nil
        prevRawSample = nil
        recentRawVelocity = .zero
        smoothedRawSpeed = 0
        dwellSeconds = 0
        dwellPinned = false
    }

    func append(_ samples: [SmootherInputSample], settings: LeashSplineSmoothingSettings) -> LeashSplineStrokeUpdate {
        var committedSamples: [StrokeSmoothingSample] = []
        for sample in samples {
            ingestSample(sample, settings: settings, committedOut: &committedSamples)
        }
        return LeashSplineStrokeUpdate(committedSamples: committedSamples, tailSamples: buildTail(settings: settings))
    }

    func finalize(settings: LeashSplineSmoothingSettings) -> LeashSplineStrokeUpdate {
        guard let latestRawSample else {
            reset()
            return LeashSplineStrokeUpdate(committedSamples: [], tailSamples: [])
        }

        let tip = StrokeSmoothingSample(position: latestRawSample.position, pressure: latestRawSample.pressure)
        leashPoint = tip.position
        leashPressure = tip.pressure

        appendOrReplaceEndpoint(tip, in: &controls)

        var committedSamples: [StrokeSmoothingSample] = []
        var index = committedSegmentEnd + 1
        while index <= controls.count - 2 {
            let p0 = index - 1 >= 0 ? controls[index - 1] : controls[index]
            let p1 = controls[index]
            let p2 = controls[index + 1]
            let p3 = index + 2 < controls.count ? controls[index + 2] : p2
            appendResampledSegment(p0, p1, p2, p3, settings: settings, out: &committedSamples)
            committedSegmentEnd = index
            index += 1
        }

        appendOrReplaceEndpoint(tip, in: &committedSamples)

        reset()
        return LeashSplineStrokeUpdate(committedSamples: committedSamples, tailSamples: [])
    }

    private func ingestSample(
        _ sample: SmootherInputSample,
        settings: LeashSplineSmoothingSettings,
        committedOut: inout [StrokeSmoothingSample]
    ) {
        var rawDt: Float?
        if let prevRawSample {
            let dt = max(Float(sample.timestamp - prevRawSample.timestamp), 0.0001)
            rawDt = dt
            let velocity = (sample.position - prevRawSample.position) / dt
            recentRawVelocity = mix(recentRawVelocity, velocity, 0.4)
            let instantSpeed = distanceBetween(sample.position, prevRawSample.position) / dt
            smoothedRawSpeed = mix(smoothedRawSpeed, instantSpeed, 0.3)
        }
        prevRawSample = sample
        latestRawSample = sample

        if controls.isEmpty {
            seedStageA(sample)
            let c0 = StrokeSmoothingSample(position: sample.position, pressure: sample.pressure)
            controls.append(c0)
            lastControlEmitPosition = c0.position
            leashPoint = c0.position
            leashPressure = c0.pressure
            distanceSinceLastControl = 0
            return
        }

        let filtered = stepStageA(sample, settings: settings)
        let before = leashPoint ?? filtered.position
        stepStageB(filtered, settings: settings)
        let after = leashPoint ?? filtered.position
        let amount = clamp01(settings.motionFilteringAmount)
        if amount > 0, let leashPoint {
            residualSum += filtered.position - leashPoint
            residualCount += 1
        }

        var advanced = false
        if amount > 0, let rawDt {
            let isDwellCandidate = smoothedRawSpeed < settings.dwellSpeedThresholdCanvas
            if isDwellCandidate {
                dwellSeconds += rawDt
            } else {
                dwellSeconds = 0
                dwellPinned = false
            }

            if dwellSeconds >= settings.dwellActivationSeconds, !dwellPinned {
                advanceAndEmit(from: before, to: after, settings: settings)
                advanced = true

                let catchUp = 1 - exp(-rawDt / max(settings.dwellCatchUpTau, 0.001))
                let vBefore = leashPoint ?? filtered.position
                leashPoint = vBefore + (filtered.position - vBefore) * catchUp
                leashPressure = mix(leashPressure, filtered.pressure, 0.3)
                advanceAndEmit(from: vBefore, to: leashPoint ?? filtered.position, settings: settings)

                if let leashPoint, distanceBetween(leashPoint, filtered.position) <= 1.5 {
                    self.leashPoint = filtered.position
                    if let last = controls.last, distanceBetween(last.position, filtered.position) >= 0.01 {
                        emitControlPoint(at: filtered.position, settings: settings)
                    }
                    distanceSinceLastControl = 0
                    dwellPinned = true
                }
            }
        }

        if !advanced {
            advanceAndEmit(from: before, to: after, settings: settings)
        }

        commitAvailableSegments(settings: settings, out: &committedOut)
    }

    private func seedStageA(_ sample: SmootherInputSample) {
        oneEuroX = OneEuroAxisState()
        oneEuroY = OneEuroAxisState()
        oneEuroPressure = OneEuroAxisState()
        _ = oneEuroStep(state: &oneEuroX, value: sample.position.x, dt: 1 / 60, minCutoff: 1, beta: 0)
        _ = oneEuroStep(state: &oneEuroY, value: sample.position.y, dt: 1 / 60, minCutoff: 1, beta: 0)
        _ = oneEuroStep(state: &oneEuroPressure, value: sample.pressure, dt: 1 / 60, minCutoff: 1, beta: 0)
        prevStageATimestamp = sample.timestamp
    }

    private func stepStageA(_ sample: SmootherInputSample, settings: LeashSplineSmoothingSettings) -> SmootherInputSample {
        if settings.stabilizationAmount <= 0 {
            prevStageATimestamp = sample.timestamp
            oneEuroX.prevRaw = sample.position.x
            oneEuroX.prevFiltered = sample.position.x
            oneEuroY.prevRaw = sample.position.y
            oneEuroY.prevFiltered = sample.position.y
            oneEuroPressure.prevRaw = sample.pressure
            oneEuroPressure.prevFiltered = sample.pressure
            return sample
        }

        let prevTimestamp = prevStageATimestamp ?? sample.timestamp
        let dt = clamp(Float(sample.timestamp - prevTimestamp), min: 1 / 1000, max: 1 / 30)
        prevStageATimestamp = sample.timestamp
        let stabilization = clamp01(settings.stabilizationAmount)
        let minCutoff = mix(1.8, 0.25, stabilization)
        let beta = mix(0.05, 0.004, stabilization)
        let x = oneEuroStep(state: &oneEuroX, value: sample.position.x, dt: dt, minCutoff: minCutoff, beta: beta)
        let y = oneEuroStep(state: &oneEuroY, value: sample.position.y, dt: dt, minCutoff: minCutoff, beta: beta)
        let pressure = oneEuroStep(state: &oneEuroPressure, value: sample.pressure, dt: dt, minCutoff: minCutoff, beta: 0)
        return SmootherInputSample(position: SIMD2<Float>(x, y), pressure: pressure, timestamp: sample.timestamp)
    }

    private func stepStageB(_ sample: SmootherInputSample, settings: LeashSplineSmoothingSettings) {
        let amount = clamp01(settings.motionFilteringAmount)
        guard amount > 0, let currentLeashPoint = leashPoint else {
            leashPoint = sample.position
            leashPressure = sample.pressure
            return
        }

        let fullRadius = max(0, settings.leashRadiusCanvas)
        // Speed-adaptive radius: slow strokes keep corners sharp, fast strokes get full smoothing.
        let low = settings.speedRadiusLowCanvas
        let high = max(settings.speedRadiusHighCanvas, low + 0.000001)
        let t01 = clamp01((smoothedRawSpeed - low) / (high - low))
        let speedT = t01 * t01 * (3 - 2 * t01)
        let minRadius = fullRadius * clamp01(settings.minRadiusFraction)
        let radius = minRadius + (fullRadius - minRadius) * speedT

        let delta = sample.position - currentLeashPoint
        let sampleDistance = simd_length(delta)
        if sampleDistance > radius, sampleDistance > 0.000000001 {
            let t = (sampleDistance - radius) / sampleDistance
            leashPoint = currentLeashPoint + delta * t
            leashPressure = mix(leashPressure, sample.pressure, 0.5)
        }
    }

    private func advanceAndEmit(
        from: SIMD2<Float>,
        to: SIMD2<Float>,
        settings: LeashSplineSmoothingSettings
    ) {
        let segmentLength = distanceBetween(from, to)
        if segmentLength <= 0.000000001 {
            return
        }

        let spacing = settings.controlSpacingCanvas
        var traveled: Float = 0
        while distanceSinceLastControl + (segmentLength - traveled) >= spacing {
            let need = spacing - distanceSinceLastControl
            traveled += need
            let t = traveled / segmentLength
            let emitPosition = from + (to - from) * t
            emitControlPoint(at: emitPosition, settings: settings)
            distanceSinceLastControl = 0
        }
        distanceSinceLastControl += segmentLength - traveled
    }

    private func emitControlPoint(
        at emitPosition: SIMD2<Float>,
        settings: LeashSplineSmoothingSettings
    ) {
        guard let last = controls.last else {
            return
        }

        let lastEmitPosition = lastControlEmitPosition ?? last.position
        let forward = normalized(emitPosition - lastEmitPosition)
        var offset = SIMD2<Float>.zero
        let amount = clamp01(settings.motionFilteringAmount)
        let expression = clamp01(settings.motionFilteringExpression)
        if amount > 0, expression > 0, simd_length(forward) > 0 {
            let residual = residualCount > 0 ? residualSum / Float(residualCount) : .zero
            let dotValue = simd_dot(residual, forward)
            let lateral = residual - forward * dotValue
            let budget = expression * (1 - 0.5 * amount) * 0.6 * settings.controlSpacingCanvas
            let reliability = Float(residualCount) / Float(residualCount + 3)
            let target = clampVectorLength(lateral * reliability, maxLength: max(0, budget))
            offset = mix(prevExpressionOffset, target, 0.35)
        }

        controls.append(StrokeSmoothingSample(position: emitPosition + offset, pressure: leashPressure))
        lastControlEmitPosition = emitPosition
        prevExpressionOffset = offset
        residualSum = .zero
        residualCount = 0
    }

    private func commitAvailableSegments(settings: LeashSplineSmoothingSettings, out: inout [StrokeSmoothingSample]) {
        var index = committedSegmentEnd + 1
        while index <= controls.count - 3 {
            let p0 = index - 1 >= 0 ? controls[index - 1] : controls[index]
            let p1 = controls[index]
            let p2 = controls[index + 1]
            let p3 = controls[index + 2]
            appendResampledSegment(p0, p1, p2, p3, settings: settings, out: &out)
            committedSegmentEnd = index
            index += 1
        }
    }

    private func appendResampledSegment(
        _ p0: StrokeSmoothingSample,
        _ p1: StrokeSmoothingSample,
        _ p2: StrokeSmoothingSample,
        _ p3: StrokeSmoothingSample,
        settings: LeashSplineSmoothingSettings,
        out: inout [StrokeSmoothingSample]
    ) {
        let fine = sampleCatmullRomSegment(p0, p1, p2, p3)
        let result = resampleFinePolyline(points: fine, spacing: settings.outputSpacingCanvas, residual: committedArcResidual)
        committedArcResidual = result.residual
        out.append(contentsOf: result.dabs)
    }

    private func buildTail(settings: LeashSplineSmoothingSettings) -> [StrokeSmoothingSample] {
        guard let rawTip = latestRawSample else {
            return []
        }
        let tip = StrokeSmoothingSample(position: rawTip.position, pressure: rawTip.pressure)
        let anchorIndex = committedSegmentEnd + 1
        guard anchorIndex >= 0, anchorIndex < controls.count else {
            return [tip]
        }

        let anchor = controls[anchorIndex]
        let prior = committedSegmentEnd >= 0 ? controls[committedSegmentEnd] : anchor
        var drawn = [anchor]
        if anchorIndex + 1 < controls.count {
            drawn.append(contentsOf: controls[(anchorIndex + 1)..<controls.count])
        }

        let leashPosition = leashPoint ?? anchor.position
        let leashSample = StrokeSmoothingSample(position: leashPosition, pressure: leashPressure)
        if let lastDrawn = drawn.last, distanceBetween(leashSample.position, lastDrawn.position) > tailLeashAppendThreshold {
            drawn.append(leashSample)
        }
        drawn.append(tip)

        var tailDabs: [StrokeSmoothingSample] = []
        var residual: Float = 0
        guard drawn.count >= 2 else {
            return [tip]
        }

        for index in 0..<(drawn.count - 1) {
            let p1 = drawn[index]
            let p2 = drawn[index + 1]
            let p0 = index == 0 ? prior : drawn[index - 1]
            let isLastSegment = index == drawn.count - 2
            let fine = isLastSegment
                ? sampleTailEndSegment(p0, p1, p2, velocity: recentRawVelocity)
                : sampleCatmullRomSegment(p0, p1, p2, drawn[index + 2])
            let result = resampleFinePolyline(points: fine, spacing: settings.outputSpacingCanvas, residual: residual)
            residual = result.residual
            tailDabs.append(contentsOf: result.dabs)
        }

        appendOrReplaceEndpoint(tip, in: &tailDabs)
        return tailDabs
    }
}
