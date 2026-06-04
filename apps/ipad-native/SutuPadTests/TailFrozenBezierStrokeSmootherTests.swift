import Testing
import simd
@testable import SutuPad

struct TailFrozenBezierStrokeSmootherTests {
    @Test
    func pinsActiveTailEndpointToLatestInputSample() throws {
        let smoother = TailFrozenBezierStrokeSmoother()
        let samples = (0..<12).map { index in
            sample(Float(index * 10), Float(index * 4))
        }

        let update = smoother.append(samples, settings: settings)
        let latest = try #require(update.tailSamples.last)

        #expect(distance(latest.position, samples[samples.count - 1].position) < 0.001)
    }

    @Test
    func basicSmoothingDensifiesSparseInputWithoutMovingEndpoint() throws {
        let smoother = TailFrozenBezierStrokeSmoother()
        let raw = [sample(0, 0), sample(32, 18), sample(64, 60), sample(96, 78)]

        let update = smoother.append(raw, settings: TailFrozenBezierSmoothingSettings(
            mutableRadiusCanvas: 180,
            fitErrorCanvas: 3,
            maxTailSamples: 24,
            basicSmoothingEnabled: true,
            basicSmoothingStepCanvas: 6,
            featureSpacingCanvas: 0,
            outputSpacingCanvas: 2.2,
            tailStability: 0
        ))
        let latest = try #require(update.tailSamples.last)

        #expect(update.tailSamples.count > raw.count)
        #expect(distance(latest.position, raw[raw.count - 1].position) < 0.001)
    }

    @Test
    func emitsOnlyNewFrozenSamplesForCommittedPrefix() {
        let smoother = TailFrozenBezierStrokeSmoother()
        var committedCount = 0

        for index in 0..<36 {
            let update = smoother.append([sample(Float(80 + index * 12), 120 + sin(Float(index) * 0.45) * 70)], settings: TailFrozenBezierSmoothingSettings(
                mutableRadiusCanvas: 72,
                fitErrorCanvas: 4,
                maxTailSamples: 16,
                basicSmoothingEnabled: false,
                basicSmoothingStepCanvas: 6,
                featureSpacingCanvas: 1.2,
                outputSpacingCanvas: 1.2,
                tailStability: 0.2
            ))
            committedCount += update.committedSamples.count
        }

        #expect(committedCount > 0)
    }

    @Test
    func screenSpaceSettingsStayStableAcrossZoomConversion() {
        let screenStroke = (0..<18).map { index in
            let x = Float(24 + index * 16)
            return sample(x, 80 + sin(Float(index) * 0.52) * 36)
        }

        let normalZoom = fitScreenStroke(screenStroke, zoom: 1)
        let zoomed = fitScreenStroke(screenStroke, zoom: 2)

        #expect(zoomed.count == normalZoom.count)
        for index in normalZoom.indices {
            #expect(distance(zoomed[index].position, normalZoom[index].position) < 0.001)
        }
    }

    @Test
    func denseSlowJitterIsReducedBeforeFittingWhileKeepingEndpoint() throws {
        let smoother = TailFrozenBezierStrokeSmoother()
        let raw = (0..<120).map { index in
            let x = Float(index) * 0.35
            return sample(x, x + (index.isMultiple(of: 2) ? 0.45 : -0.45))
        }

        let update = smoother.append(raw, settings: TailFrozenBezierSmoothingSettings(
            mutableRadiusCanvas: 120,
            fitErrorCanvas: 2.5,
            maxTailSamples: 256,
            basicSmoothingEnabled: false,
            basicSmoothingStepCanvas: 6,
            featureSpacingCanvas: 1.2,
            outputSpacingCanvas: 1.1,
            tailStability: 0.4
        ))
        let latest = try #require(update.tailSamples.last)

        #expect(update.tailSamples.count < raw.count)
        #expect(distance(latest.position, raw[raw.count - 1].position) < 0.001)
    }
}

private let settings = TailFrozenBezierSmoothingSettings(
    mutableRadiusCanvas: 48,
    fitErrorCanvas: 3,
    maxTailSamples: 24,
    basicSmoothingEnabled: false,
    basicSmoothingStepCanvas: 6,
    featureSpacingCanvas: 0,
    outputSpacingCanvas: 2.2,
    tailStability: 0
)

private func sample(_ x: Float, _ y: Float) -> StrokeSmoothingSample {
    StrokeSmoothingSample(position: SIMD2<Float>(x, y), pressure: 0.65)
}

private func fitScreenStroke(_ screenSamples: [StrokeSmoothingSample], zoom: Float) -> [StrokeSmoothingSample] {
    let canvasSamples = screenSamples.map { sample in
        StrokeSmoothingSample(position: sample.position / zoom, pressure: sample.pressure)
    }
    let smoother = TailFrozenBezierStrokeSmoother()
    return smoother.append(canvasSamples, settings: TailFrozenBezierSmoothingSettings(
        mutableRadiusCanvas: 96 / zoom,
        fitErrorCanvas: 4 / zoom,
        maxTailSamples: 32,
        basicSmoothingEnabled: true,
        basicSmoothingStepCanvas: 6 / zoom,
        featureSpacingCanvas: 1.2 / zoom,
        outputSpacingCanvas: 2.2 / zoom,
        tailStability: 0.55
    )).tailSamples.map { sample in
        StrokeSmoothingSample(position: sample.position * zoom, pressure: sample.pressure)
    }
}

private func distance(_ a: SIMD2<Float>, _ b: SIMD2<Float>) -> Float {
    simd_distance(a, b)
}
