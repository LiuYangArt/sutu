import Foundation
import simd

struct StrokeSmoothingSample: Equatable {
    var position: SIMD2<Float>
    var pressure: Float
}

struct TailFrozenBezierSmoothingSettings: Equatable {
    var mutableRadiusCanvas: Float
    var fitErrorCanvas: Float
    var maxTailSamples: Int
    var basicSmoothingEnabled: Bool
    var basicSmoothingStepCanvas: Float
    var featureSpacingCanvas: Float
    var outputSpacingCanvas: Float
    var tailStability: Float

    static let fallback = TailFrozenBezierSmoothingSettings(
        mutableRadiusCanvas: 84,
        fitErrorCanvas: 4.5,
        maxTailSamples: 32,
        basicSmoothingEnabled: true,
        basicSmoothingStepCanvas: 6,
        featureSpacingCanvas: 1.2,
        outputSpacingCanvas: 2.2,
        tailStability: 0.55
    )
}

struct TailFrozenBezierStrokeUpdate: Equatable {
    var committedSamples: [StrokeSmoothingSample]
    var tailSamples: [StrokeSmoothingSample]
}

private struct IndexedStrokePoint: Equatable {
    var position: SIMD2<Float>
    var pressure: Float
    var sampleIndex: Float
}

private struct CubicStrokeSegment: Equatable {
    var p0: IndexedStrokePoint
    var p1: IndexedStrokePoint
    var p2: IndexedStrokePoint
    var p3: IndexedStrokePoint
    var startSampleIndex: Float
    var endSampleIndex: Float
}

final class TailFrozenBezierStrokeSmoother {
    private var rawSamples: [IndexedStrokePoint] = []
    private var frozenSegments: [CubicStrokeSegment] = []
    private var tailSegments: [CubicStrokeSegment] = []
    private var committedRawEndIndex: Float = 0
    private var nextSampleIndex: Float = 0

    func reset() {
        rawSamples = []
        frozenSegments = []
        tailSegments = []
        committedRawEndIndex = 0
        nextSampleIndex = 0
    }

    func append(_ samples: [StrokeSmoothingSample], settings: TailFrozenBezierSmoothingSettings) -> TailFrozenBezierStrokeUpdate {
        for sample in samples {
            rawSamples.append(IndexedStrokePoint(position: sample.position, pressure: sample.pressure, sampleIndex: nextSampleIndex))
            nextSampleIndex += 1
        }
        return refit(settings: settings, finalize: false)
    }

    func finalize(settings: TailFrozenBezierSmoothingSettings) -> TailFrozenBezierStrokeUpdate {
        let output = refit(settings: settings, finalize: true)
        reset()
        return output
    }

    private func refit(settings: TailFrozenBezierSmoothingSettings, finalize: Bool) -> TailFrozenBezierStrokeUpdate {
        guard let lastRawSample = rawSamples.last else {
            return TailFrozenBezierStrokeUpdate(committedSamples: [], tailSamples: [])
        }

        let anchorIndex = finalize ? lastRawSample.sampleIndex : mutableAnchorIndex(settings: settings)
        let hadFrozenSegments = !frozenSegments.isEmpty
        let committedSegments = freezeSegments(upTo: anchorIndex)

        if finalize {
            let finalSegments = committedSegments + tailSegments
            tailSegments = []
            committedRawEndIndex = lastRawSample.sampleIndex
            return TailFrozenBezierStrokeUpdate(
                committedSamples: sampleSegments(finalSegments, spacing: settings.outputSpacingCanvas, includeFirstPoint: !hadFrozenSegments),
                tailSamples: []
            )
        }

        tailSegments = stabilizeTailSegments(
            currentSegments: fitTail(settings: settings),
            previousSegments: tailSegments,
            stabilityAmount: settings.tailStability
        )
        return TailFrozenBezierStrokeUpdate(
            committedSamples: sampleSegments(committedSegments, spacing: settings.outputSpacingCanvas, includeFirstPoint: !hadFrozenSegments),
            tailSamples: sampleSegments(tailSegments, spacing: settings.outputSpacingCanvas, includeFirstPoint: true)
        )
    }

    private func mutableAnchorIndex(settings: TailFrozenBezierSmoothingSettings) -> Float {
        guard rawSamples.count > 1 else {
            return 0
        }

        let radius = max(settings.mutableRadiusCanvas, 1)
        var distance: Float = 0
        var index = rawSamples.count - 1
        while index > 0, rawSamples[index].sampleIndex > committedRawEndIndex {
            distance += distanceBetween(rawSamples[index].position, rawSamples[index - 1].position)
            if distance >= radius {
                break
            }
            index -= 1
        }

        let sampleBoundedIndex = max(rawSamples.count - max(settings.maxTailSamples, 2), 0)
        let sampleBoundedRawIndex = rawSamples[sampleBoundedIndex].sampleIndex
        let radiusBoundedRawIndex = max(rawSamples[index].sampleIndex, sampleBoundedRawIndex, committedRawEndIndex)
        let minTailCount = settings.basicSmoothingEnabled ? min(8, rawSamples.count) : min(4, rawSamples.count)
        let minTailIndex = max(rawSamples.count - minTailCount, 0)
        let minTailRawIndex = rawSamples[minTailIndex].sampleIndex
        return max(min(radiusBoundedRawIndex, minTailRawIndex), committedRawEndIndex)
    }

    private func freezeSegments(upTo anchorIndex: Float) -> [CubicStrokeSegment] {
        var committedSegments: [CubicStrokeSegment] = []
        while let first = tailSegments.first, first.endSampleIndex <= anchorIndex {
            frozenSegments.append(first)
            committedSegments.append(first)
            committedRawEndIndex = max(committedRawEndIndex, first.endSampleIndex)
            tailSegments.removeFirst()
        }
        return committedSegments
    }

    private func fitTail(settings: TailFrozenBezierSmoothingSettings) -> [CubicStrokeSegment] {
        let rawTail = rawSamples.filter { $0.sampleIndex > committedRawEndIndex }
        let points: [IndexedStrokePoint]
        if let lastFrozenSegment = frozenSegments.last {
            points = [lastFrozenSegment.p3] + rawTail
        } else {
            points = rawSamples.filter { $0.sampleIndex >= committedRawEndIndex }
        }

        guard points.count >= 2 else {
            return []
        }
        return fitCurve(points: prepareFitPoints(points, settings: settings), error: settings.fitErrorCanvas)
    }
}

private func prepareFitPoints(_ points: [IndexedStrokePoint], settings: TailFrozenBezierSmoothingSettings) -> [IndexedStrokePoint] {
    let featurePoints = reduceFeaturePoints(points, minSpacing: settings.featureSpacingCanvas)
    return settings.basicSmoothingEnabled ? applyBasicSmoothing(featurePoints, stepCanvas: settings.basicSmoothingStepCanvas) : featurePoints
}

private func reduceFeaturePoints(_ points: [IndexedStrokePoint], minSpacing: Float) -> [IndexedStrokePoint] {
    let spacing = max(minSpacing, 0)
    guard points.count >= 3, spacing > 0 else {
        return points
    }

    var output = [points[0]]
    for point in points.dropFirst().dropLast() {
        guard let previous = output.last else {
            output.append(point)
            continue
        }
        if distanceBetween(previous.position, point.position) >= spacing {
            output.append(point)
        }
    }

    guard let last = points.last else {
        return output.count >= 2 ? output : points
    }

    if output.count == 1 || distanceBetween(output[output.count - 1].position, last.position) >= 0.001 {
        output.append(last)
    } else {
        output[output.count - 1] = last
    }
    return output.count >= 2 ? output : points
}

private func applyBasicSmoothing(_ points: [IndexedStrokePoint], stepCanvas: Float) -> [IndexedStrokePoint] {
    guard points.count >= 3 else {
        return points
    }

    let spacing = max(stepCanvas, 1)
    var output = [points[0]]

    for index in 0..<(points.count - 1) {
        let p0 = points[max(index - 1, 0)]
        let p1 = points[index]
        let p2 = points[index + 1]
        let p3 = points[min(index + 2, points.count - 1)]
        let steps = max(1, Int(ceil(distanceBetween(p1.position, p2.position) / spacing)))

        for step in 1...steps {
            let t = Float(step) / Float(steps)
            output.append(IndexedStrokePoint(
                position: catmullRom(p0.position, p1.position, p2.position, p3.position, t: t),
                pressure: p1.pressure + (p2.pressure - p1.pressure) * t,
                sampleIndex: p1.sampleIndex + (p2.sampleIndex - p1.sampleIndex) * t
            ))
        }
    }

    if let last = points.last {
        output[output.count - 1] = last
    }
    return dedupeAdjacentPoints(output)
}

private func fitCurve(points: [IndexedStrokePoint], error: Float) -> [CubicStrokeSegment] {
    guard points.count >= 2 else {
        return []
    }
    let leftTangent = normalizeOrFallback(points[1].position - points[0].position, fallback: SIMD2<Float>(1, 0))
    let rightTangent = normalizeOrFallback(points[points.count - 2].position - points[points.count - 1].position, fallback: -leftTangent)
    return fitCubic(points: points, leftTangent: leftTangent, rightTangent: rightTangent, errorSquared: error * error)
}

private func fitCubic(
    points: [IndexedStrokePoint],
    leftTangent: SIMD2<Float>,
    rightTangent: SIMD2<Float>,
    errorSquared: Float
) -> [CubicStrokeSegment] {
    if points.count == 2 {
        return [lineSegment(first: points[0], last: points[1], leftTangent: leftTangent, rightTangent: rightTangent)]
    }

    let parameters = chordLengthParameters(points)
    let bezier = generateBezier(points: points, parameters: parameters, leftTangent: leftTangent, rightTangent: rightTangent)
    let error = maxError(points: points, bezier: bezier, parameters: parameters)
    if error.distanceSquared <= errorSquared {
        return [bezier]
    }

    let splitIndex = min(max(error.index, 1), points.count - 2)
    let centerTangent = normalizeOrFallback(points[splitIndex - 1].position - points[splitIndex + 1].position, fallback: leftTangent)
    return fitCubic(
        points: Array(points[0...splitIndex]),
        leftTangent: leftTangent,
        rightTangent: centerTangent,
        errorSquared: errorSquared
    ) + fitCubic(
        points: Array(points[splitIndex...]),
        leftTangent: -centerTangent,
        rightTangent: rightTangent,
        errorSquared: errorSquared
    )
}

private func generateBezier(
    points: [IndexedStrokePoint],
    parameters: [Float],
    leftTangent: SIMD2<Float>,
    rightTangent: SIMD2<Float>
) -> CubicStrokeSegment {
    let first = points[0]
    let last = points[points.count - 1]
    var c00: Float = 0
    var c01: Float = 0
    var c11: Float = 0
    var x0: Float = 0
    var x1: Float = 0

    for index in points.indices {
        let u = parameters[index]
        let oneMinusU = 1 - u
        let b0 = oneMinusU * oneMinusU * oneMinusU
        let b1 = 3 * u * oneMinusU * oneMinusU
        let b2 = 3 * u * u * oneMinusU
        let b3 = u * u * u
        let a0 = leftTangent * b1
        let a1 = rightTangent * b2
        let tmp = points[index].position - (first.position * (b0 + b1) + last.position * (b2 + b3))
        c00 += simd_dot(a0, a0)
        c01 += simd_dot(a0, a1)
        c11 += simd_dot(a1, a1)
        x0 += simd_dot(a0, tmp)
        x1 += simd_dot(a1, tmp)
    }

    let determinant = c00 * c11 - c01 * c01
    let fallbackAlpha = max(distanceBetween(first.position, last.position) / 3, 0.001)
    var alpha0 = fallbackAlpha
    var alpha1 = fallbackAlpha
    if abs(determinant) > 0.000001 {
        alpha0 = (x0 * c11 - x1 * c01) / determinant
        alpha1 = (c00 * x1 - c01 * x0) / determinant
    }
    if !alpha0.isFinite || alpha0 <= 0.001 {
        alpha0 = fallbackAlpha
    }
    if !alpha1.isFinite || alpha1 <= 0.001 {
        alpha1 = fallbackAlpha
    }

    return CubicStrokeSegment(
        p0: first,
        p1: IndexedStrokePoint(position: first.position + leftTangent * alpha0, pressure: first.pressure, sampleIndex: first.sampleIndex),
        p2: IndexedStrokePoint(position: last.position + rightTangent * alpha1, pressure: last.pressure, sampleIndex: last.sampleIndex),
        p3: last,
        startSampleIndex: first.sampleIndex,
        endSampleIndex: last.sampleIndex
    )
}

private func lineSegment(
    first: IndexedStrokePoint,
    last: IndexedStrokePoint,
    leftTangent: SIMD2<Float>,
    rightTangent: SIMD2<Float>
) -> CubicStrokeSegment {
    let alpha = distanceBetween(first.position, last.position) / 3
    return CubicStrokeSegment(
        p0: first,
        p1: IndexedStrokePoint(position: first.position + leftTangent * alpha, pressure: first.pressure, sampleIndex: first.sampleIndex),
        p2: IndexedStrokePoint(position: last.position + rightTangent * alpha, pressure: last.pressure, sampleIndex: last.sampleIndex),
        p3: last,
        startSampleIndex: first.sampleIndex,
        endSampleIndex: last.sampleIndex
    )
}

private func chordLengthParameters(_ points: [IndexedStrokePoint]) -> [Float] {
    var parameters = Array(repeating: Float(0), count: points.count)
    var total: Float = 0
    for index in 1..<points.count {
        total += distanceBetween(points[index].position, points[index - 1].position)
        parameters[index] = total
    }
    return total == 0 ? parameters : parameters.map { $0 / total }
}

private func maxError(
    points: [IndexedStrokePoint],
    bezier: CubicStrokeSegment,
    parameters: [Float]
) -> (distanceSquared: Float, index: Int) {
    var distanceSquared: Float = 0
    var maxIndex = points.count / 2
    for index in 1..<(points.count - 1) {
        let point = evaluateBezier(bezier, t: parameters[index])
        let currentDistanceSquared = squaredDistance(point.position, points[index].position)
        if currentDistanceSquared > distanceSquared {
            distanceSquared = currentDistanceSquared
            maxIndex = index
        }
    }
    return (distanceSquared, maxIndex)
}

private func sampleSegments(_ segments: [CubicStrokeSegment], spacing: Float, includeFirstPoint: Bool) -> [StrokeSmoothingSample] {
    let safeSpacing = max(spacing, 0.5)
    var polyline: [IndexedStrokePoint] = []

    for segment in segments {
        let steps = max(1, Int(ceil(approximateLength(segment) / safeSpacing)))
        for step in 0...steps {
            if !polyline.isEmpty, step == 0 {
                continue
            }
            polyline.append(evaluateBezier(segment, t: Float(step) / Float(steps)))
        }
    }

    return resamplePolyline(polyline, spacing: safeSpacing, includeFirstPoint: includeFirstPoint)
}

private func resamplePolyline(_ points: [IndexedStrokePoint], spacing: Float, includeFirstPoint: Bool) -> [StrokeSmoothingSample] {
    guard let first = points.first else {
        return []
    }

    var output: [StrokeSmoothingSample] = includeFirstPoint ? [StrokeSmoothingSample(position: first.position, pressure: first.pressure)] : []
    var previous = first
    var remainingToNext = spacing

    for current in points.dropFirst() {
        var segmentLength = distanceBetween(previous.position, current.position)
        guard segmentLength > 0.000001 else {
            previous = current
            continue
        }

        while segmentLength >= remainingToNext {
            let t = remainingToNext / segmentLength
            let point = interpolate(previous, current, t: t)
            output.append(StrokeSmoothingSample(position: point.position, pressure: point.pressure))
            previous = point
            segmentLength = distanceBetween(previous.position, current.position)
            remainingToNext = spacing
        }

        remainingToNext -= segmentLength
        previous = current
    }

    if let last = points.last {
        if let outputLast = output.last {
            if distanceBetween(outputLast.position, last.position) > 0.001 {
                output.append(StrokeSmoothingSample(position: last.position, pressure: last.pressure))
            }
        } else {
            output.append(StrokeSmoothingSample(position: last.position, pressure: last.pressure))
        }
    }
    return output
}

private func interpolate(_ first: IndexedStrokePoint, _ last: IndexedStrokePoint, t: Float) -> IndexedStrokePoint {
    IndexedStrokePoint(
        position: first.position + (last.position - first.position) * t,
        pressure: first.pressure + (last.pressure - first.pressure) * t,
        sampleIndex: first.sampleIndex + (last.sampleIndex - first.sampleIndex) * t
    )
}

private func evaluateBezier(_ segment: CubicStrokeSegment, t: Float) -> IndexedStrokePoint {
    let oneMinusT = 1 - t
    let b0 = oneMinusT * oneMinusT * oneMinusT
    let b1 = 3 * t * oneMinusT * oneMinusT
    let b2 = 3 * t * t * oneMinusT
    let b3 = t * t * t
    return IndexedStrokePoint(
        position: segment.p0.position * b0 + segment.p1.position * b1 + segment.p2.position * b2 + segment.p3.position * b3,
        pressure: segment.p0.pressure * b0 + segment.p1.pressure * b1 + segment.p2.pressure * b2 + segment.p3.pressure * b3,
        sampleIndex: segment.p0.sampleIndex * b0 + segment.p1.sampleIndex * b1 + segment.p2.sampleIndex * b2 + segment.p3.sampleIndex * b3
    )
}

private func approximateLength(_ segment: CubicStrokeSegment) -> Float {
    var length: Float = 0
    var previous = segment.p0.position
    for step in 1...12 {
        let point = evaluateBezier(segment, t: Float(step) / 12).position
        length += distanceBetween(previous, point)
        previous = point
    }
    return length
}

private func stabilizeTailSegments(
    currentSegments: [CubicStrokeSegment],
    previousSegments: [CubicStrokeSegment],
    stabilityAmount: Float
) -> [CubicStrokeSegment] {
    let stability = min(max(stabilityAmount, 0), 1)
    guard stability > 0, !previousSegments.isEmpty else {
        return currentSegments
    }

    return currentSegments.map { segment in
        guard let previous = previousSegments.first(where: {
            abs($0.startSampleIndex - segment.startSampleIndex) < 0.001 && abs($0.endSampleIndex - segment.endSampleIndex) < 0.001
        }) else {
            return segment
        }
        var stable = segment
        stable.p1 = blendPoint(current: segment.p1, previous: previous.p1, previousWeight: stability)
        stable.p2 = blendPoint(current: segment.p2, previous: previous.p2, previousWeight: stability)
        return stable
    }
}

private func blendPoint(current: IndexedStrokePoint, previous: IndexedStrokePoint, previousWeight: Float) -> IndexedStrokePoint {
    let currentWeight = 1 - previousWeight
    return IndexedStrokePoint(
        position: previous.position * previousWeight + current.position * currentWeight,
        pressure: previous.pressure * previousWeight + current.pressure * currentWeight,
        sampleIndex: current.sampleIndex
    )
}

private func catmullRom(_ p0: SIMD2<Float>, _ p1: SIMD2<Float>, _ p2: SIMD2<Float>, _ p3: SIMD2<Float>, t: Float) -> SIMD2<Float> {
    let t2 = t * t
    let t3 = t2 * t
    let linear = (p2 - p0) * t
    let quadratic = (p0 * 2 - p1 * 5 + p2 * 4 - p3) * t2
    let cubic = (-p0 + p1 * 3 - p2 * 3 + p3) * t3
    return (p1 * 2 + linear + quadratic + cubic) * 0.5
}

private func dedupeAdjacentPoints(_ points: [IndexedStrokePoint]) -> [IndexedStrokePoint] {
    var output: [IndexedStrokePoint] = []
    for point in points {
        if let previous = output.last, distanceBetween(previous.position, point.position) <= 0.001 {
            continue
        }
        output.append(point)
    }
    return output
}

private func normalizeOrFallback(_ vector: SIMD2<Float>, fallback: SIMD2<Float>) -> SIMD2<Float> {
    let length = simd_length(vector)
    guard length > 0.000001 else {
        return fallback
    }
    return vector / length
}

private func distanceBetween(_ a: SIMD2<Float>, _ b: SIMD2<Float>) -> Float {
    simd_distance(a, b)
}

private func squaredDistance(_ a: SIMD2<Float>, _ b: SIMD2<Float>) -> Float {
    let delta = a - b
    return simd_dot(delta, delta)
}
