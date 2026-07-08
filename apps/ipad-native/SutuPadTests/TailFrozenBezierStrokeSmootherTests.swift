import Foundation
import Testing
import simd
@testable import SutuPad

struct LeashSplineStrokeSmootherTests {
    @Test
    func pinsActiveTailEndpointToLatestInputSample() throws {
        let smoother = LeashSplineStrokeSmoother()
        let samples = sawtoothSamples(count: 40)

        for sample in samples {
            let update = smoother.append([sample], settings: settings(stabilizationAmount: 0.5, motionFilteringAmount: 0.3))
            let latest = try #require(update.tailSamples.last)
            #expect(distance(latest.position, sample.position) < 0.5)
        }
    }

    @Test
    func finalizesToTheLiftPoint() throws {
        let smoother = LeashSplineStrokeSmoother()
        let samples = sawtoothSamples(count: 80)
        let activeSettings = settings(motionFilteringAmount: 0.4, leashRadiusCanvas: 16, controlSpacingCanvas: 7)

        for sample in samples {
            _ = smoother.append([sample], settings: activeSettings)
        }
        let finalUpdate = smoother.finalize(settings: activeSettings)
        let latest = try #require(finalUpdate.committedSamples.last)
        #expect(distance(latest.position, samples[samples.count - 1].position) < 0.001)
        #expect(finalUpdate.tailSamples.isEmpty)
    }

    @Test
    func motionFilteringOffIgnoresExpression() {
        let samples = sawtoothSamples(count: 80)
        let a = runFullStroke(samples: samples, settings: settings(motionFilteringAmount: 0, motionFilteringExpression: 1))
        let b = runFullStroke(samples: samples, settings: settings(motionFilteringAmount: 0, motionFilteringExpression: 0))

        #expect(a == b)
    }

    @Test
    func keepsExpressionFromAmplifyingSlowJitter() {
        let samples = slowJitterSamples(count: 240)
        let withExpression = runFullStroke(samples: samples, settings: settings(
            motionFilteringAmount: 0.4,
            motionFilteringExpression: 1,
            leashRadiusCanvas: 16,
            controlSpacingCanvas: 7
        ))
        let withoutExpression = runFullStroke(samples: samples, settings: settings(
            motionFilteringAmount: 0.4,
            motionFilteringExpression: 0,
            leashRadiusCanvas: 16,
            controlSpacingCanvas: 7
        ))
        let direction = SIMD2<Float>(Float(1 / sqrt(2.0)), Float(1 / sqrt(2.0)))
        let rawRms = verticalRms(samples.map(\.position), direction: direction)
        let rmsWithExpression = verticalRms(trimEdges(withExpression), direction: direction)
        let rmsWithoutExpression = verticalRms(trimEdges(withoutExpression), direction: direction)

        #expect(rmsWithExpression <= rmsWithoutExpression * 1.5 + 0.2)
        #expect(rmsWithExpression < rawRms * 0.3)
        #expect(rmsWithoutExpression < rawRms * 0.3)
    }

    @Test
    func preservesSharpCornerAfterDwellPause() {
        let activeSettings = settings(motionFilteringAmount: 0.8, leashRadiusCanvas: 30, controlSpacingCanvas: 13)
        let corner = SIMD2<Float>(120, 0)
        let withDwell = runFullStroke(samples: lShapeSamples(includeDwell: true), settings: activeSettings)
        let withoutDwell = runFullStroke(samples: lShapeSamples(includeDwell: false), settings: activeSettings)

        #expect(minDistance(points: withDwell, to: corner) <= 2.5)
        #expect(minDistance(points: withoutDwell, to: corner) > 4)
    }

    @Test
    func slowStrokePreservesSharpCornerWithoutDwellPause() {
        #expect(adaptiveCornerDeviation(stepPx: 0.6) < 3)
    }

    @Test
    func fastStrokeRoundsTheCorner() {
        let slowDeviation = adaptiveCornerDeviation(stepPx: 0.6)
        let fastDeviation = adaptiveCornerDeviation(stepPx: 12)

        #expect(fastDeviation > slowDeviation * 2)
        #expect(fastDeviation > 4)
    }

    @Test
    func doesNotEmitDuplicateControlsDuringFastFling() {
        let activeSettings = settings(motionFilteringAmount: 0.3, controlSpacingCanvas: 5, outputSpacingCanvas: 2)
        let committed = runFullStroke(samples: fastLineSamples(count: 40), settings: activeSettings)

        for index in 1..<committed.count {
            #expect(distance(committed[index].position, committed[index - 1].position) >= activeSettings.outputSpacingCanvas * 0.5)
        }
    }
}

private func settings(
    stabilizationAmount: Float = 0,
    motionFilteringAmount: Float = 0,
    motionFilteringExpression: Float = 0,
    leashRadiusCanvas: Float = 12,
    speedRadiusLowCanvas: Float = 60,
    speedRadiusHighCanvas: Float = 700,
    minRadiusFraction: Float = 0.12,
    controlSpacingCanvas: Float = 5,
    outputSpacingCanvas: Float = 1
) -> LeashSplineSmoothingSettings {
    LeashSplineSmoothingSettings(
        stabilizationAmount: stabilizationAmount,
        motionFilteringAmount: motionFilteringAmount,
        motionFilteringExpression: motionFilteringExpression,
        leashRadiusCanvas: leashRadiusCanvas,
        speedRadiusLowCanvas: speedRadiusLowCanvas,
        speedRadiusHighCanvas: speedRadiusHighCanvas,
        minRadiusFraction: minRadiusFraction,
        controlSpacingCanvas: controlSpacingCanvas,
        outputSpacingCanvas: outputSpacingCanvas,
        dwellSpeedThresholdCanvas: 12,
        dwellActivationSeconds: 0.1,
        dwellCatchUpTau: 0.1
    )
}

private func sample(_ x: Float, _ y: Float, pressure: Float = 0.5, timestamp: TimeInterval) -> SmootherInputSample {
    SmootherInputSample(position: SIMD2<Float>(x, y), pressure: pressure, timestamp: timestamp)
}

private func sawtoothSamples(count: Int) -> [SmootherInputSample] {
    let direction = SIMD2<Float>(Float(1 / sqrt(2.0)), Float(1 / sqrt(2.0)))
    let perpendicular = SIMD2<Float>(-direction.y, direction.x)
    return (0..<count).map { index in
        let along = Float(index * 2)
        let jitter: Float = index.isMultiple(of: 2) ? 1.5 : -1.5
        let position = direction * along + perpendicular * jitter
        return sample(position.x, position.y, timestamp: TimeInterval(index) / 120)
    }
}

private func slowJitterSamples(count: Int) -> [SmootherInputSample] {
    let direction = SIMD2<Float>(Float(1 / sqrt(2.0)), Float(1 / sqrt(2.0)))
    let perpendicular = SIMD2<Float>(-direction.y, direction.x)
    return (0..<count).map { index in
        let along = Float(index) * 0.4
        let jitter: Float = index.isMultiple(of: 2) ? 1.5 : -1.5
        let position = direction * along + perpendicular * jitter
        return sample(position.x, position.y, timestamp: TimeInterval(index) / 120)
    }
}

private func lShapeSamples(includeDwell: Bool) -> [SmootherInputSample] {
    var output: [SmootherInputSample] = []
    var index = 0
    for x in stride(from: Float(0), through: 120, by: 3) {
        output.append(sample(x, 0, timestamp: TimeInterval(index) / 120))
        index += 1
    }
    if includeDwell {
        for _ in 0..<60 {
            output.append(sample(120, 0, timestamp: TimeInterval(index) / 120))
            index += 1
        }
    }
    for y in stride(from: Float(3), through: 120, by: 3) {
        output.append(sample(120, y, timestamp: TimeInterval(index) / 120))
        index += 1
    }
    return output
}

private func adaptiveLShapeSamples(stepPx: Float, dtSeconds: TimeInterval) -> [SmootherInputSample] {
    var output: [SmootherInputSample] = []
    let segmentLength: Float = 120
    let segmentCount = Int((segmentLength / stepPx).rounded())
    var index = 0
    for i in 0...segmentCount {
        output.append(sample(Float(i) * stepPx, 0, timestamp: TimeInterval(index) * dtSeconds))
        index += 1
    }
    for i in 1...segmentCount {
        output.append(sample(segmentLength, Float(i) * stepPx, timestamp: TimeInterval(index) * dtSeconds))
        index += 1
    }
    return output
}

private func fastLineSamples(count: Int) -> [SmootherInputSample] {
    (0..<count).map { index in
        sample(Float(index * 30), 0, timestamp: TimeInterval(index) / 120)
    }
}

private func runFullStroke(samples: [SmootherInputSample], settings: LeashSplineSmoothingSettings) -> [StrokeSmoothingSample] {
    let smoother = LeashSplineStrokeSmoother()
    var committed: [StrokeSmoothingSample] = []
    for sample in samples {
        let update = smoother.append([sample], settings: settings)
        committed.append(contentsOf: update.committedSamples)
    }
    committed.append(contentsOf: smoother.finalize(settings: settings).committedSamples)
    return committed
}

private func trimEdges(_ samples: [StrokeSmoothingSample]) -> [StrokeSmoothingSample] {
    guard samples.count > 6 else {
        return samples
    }
    return Array(samples.dropFirst(3).dropLast(3))
}

private func verticalRms(_ samples: [StrokeSmoothingSample], direction: SIMD2<Float>) -> Float {
    verticalRms(samples.map(\.position), direction: direction)
}

private func verticalRms(_ positions: [SIMD2<Float>], direction: SIMD2<Float>) -> Float {
    let perpendicular = SIMD2<Float>(-direction.y, direction.x)
    let sumSquared = positions.reduce(Float(0)) { acc, position in
        let lateral = simd_dot(position, perpendicular)
        return acc + lateral * lateral
    }
    return sqrt(sumSquared / Float(max(positions.count, 1)))
}

private func minDistance(points: [StrokeSmoothingSample], to target: SIMD2<Float>) -> Float {
    points.map { distance($0.position, target) }.min() ?? .infinity
}

private func distanceToSegment(point: SIMD2<Float>, a: SIMD2<Float>, b: SIMD2<Float>) -> Float {
    let delta = b - a
    let lengthSquared = simd_length_squared(delta)
    let t = lengthSquared > 0 ? min(max(simd_dot(point - a, delta) / lengthSquared, 0), 1) : 0
    return distance(point, a + delta * t)
}

private func maxDistanceToLShape(points: [StrokeSmoothingSample]) -> Float {
    let start = SIMD2<Float>(0, 0)
    let corner = SIMD2<Float>(120, 0)
    let end = SIMD2<Float>(120, 120)
    return points.reduce(Float(0)) { maxDistance, point in
        let distanceToShape = min(
            distanceToSegment(point: point.position, a: start, b: corner),
            distanceToSegment(point: point.position, a: corner, b: end)
        )
        return max(maxDistance, distanceToShape)
    }
}

private func adaptiveCornerDeviation(stepPx: Float) -> Float {
    let activeSettings = settings(
        motionFilteringAmount: 1,
        leashRadiusCanvas: 20,
        controlSpacingCanvas: 9
    )
    let committed = runFullStroke(samples: adaptiveLShapeSamples(stepPx: stepPx, dtSeconds: 0.008), settings: activeSettings)
    return maxDistanceToLShape(points: committed)
}

private func distance(_ a: SIMD2<Float>, _ b: SIMD2<Float>) -> Float {
    simd_distance(a, b)
}
