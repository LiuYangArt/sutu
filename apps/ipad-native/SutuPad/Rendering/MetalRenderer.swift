import CoreGraphics
import MetalKit
import QuartzCore

struct BrushSample {
    let position: SIMD2<Float>
    let pressure: Float
    let isPredicted: Bool
    let effectiveParameters: EffectiveBrushParameters
}

private struct BrushSampleUniform {
    var position: SIMD2<Float>
    var pressure: Float
    var isPredicted: Float
    var size: Float
    var opacity: Float
    var flow: Float
    var color: SIMD3<Float>
}

private struct BrushUniforms {
    var canvasSize: SIMD2<Float>
    var tileOrigin: SIMD2<Float>
    var tileSize: SIMD2<Float>
    var sampleCount: UInt32
}

private struct PresentUniforms {
    var canvasSize: SIMD2<Float>
    var drawableSize: SIMD2<Float>
    var zoom: Float
    var offset: SIMD2<Float>
}

private struct TileCompositeUniforms {
    var canvasSize: SIMD2<Float>
    var tileOrigin: SIMD2<Float>
    var tileSize: SIMD2<Float>
    var opacity: Float
}

private struct StrokeCommitUniforms {
    var opacity: Float
}

@MainActor
final class MetalRenderer {
    private let device: MTLDevice
    private let commandQueue: MTLCommandQueue
    private weak var view: MTKView?
    private let canvasSize: CGSize
    private let brushPipeline: MTLComputePipelineState
    private let tileCompositePipeline: MTLRenderPipelineState
    private let strokeCompositePipeline: MTLRenderPipelineState
    private let strokeCommitPipeline: MTLComputePipelineState
    private let presentPipeline: MTLRenderPipelineState
    private let layerStore: MetalLayerStore
    private let strokeTileStore: MetalTileStore
    private let strokeTailTileStore: MetalTileStore
    private let historyStore = MetalStrokeHistoryStore()
    private var compositeTexture: MTLTexture?
    private var drawableSize = CGSize.zero
    private var viewScale: CGFloat = 1
    private var canvasTransform = CanvasTransform()
    private var stats = TileDrawStats()
    private var activeStrokeOpacity: Float = 1

    init(view: MTKView, canvasSize: CGSize) {
        guard let device = view.device else {
            fatalError("MTKView must have a Metal device")
        }
        guard let commandQueue = device.makeCommandQueue() else {
            fatalError("Failed to create Metal command queue")
        }
        guard let library = device.makeDefaultLibrary() else {
            fatalError("Failed to load default Metal library")
        }

        self.device = device
        self.commandQueue = commandQueue
        self.view = view
        self.canvasSize = canvasSize
        self.brushPipeline = Self.makeBrushPipeline(device: device, library: library)
        self.tileCompositePipeline = Self.makeTileCompositePipeline(device: device, library: library)
        self.strokeCompositePipeline = Self.makeStrokeCompositePipeline(device: device, library: library)
        self.strokeCommitPipeline = Self.makeStrokeCommitPipeline(device: device, library: library)
        self.presentPipeline = Self.makePresentPipeline(device: device, library: library, pixelFormat: view.colorPixelFormat)
        self.layerStore = MetalLayerStore(device: device, canvasSize: canvasSize)
        self.strokeTileStore = MetalTileStore(device: device, canvasSize: canvasSize)
        self.strokeTailTileStore = MetalTileStore(device: device, canvasSize: canvasSize)

        recreateCompositeTexture()
    }

    func syncLayers(_ layers: [LayerModel], activeLayerId: String) {
        layerStore.sync(layers: layers, activeLayerId: activeLayerId)
    }

    func resize(viewSize: CGSize, scale: CGFloat) {
        drawableSize = CGSize(width: viewSize.width * scale, height: viewSize.height * scale)
        viewScale = scale
    }

    func setCanvasTransform(_ transform: CanvasTransform) {
        canvasTransform = transform
    }

    func clearActiveLayer() {
        layerStore.activeTileStore()?.reset()
        resetActiveStrokeStores()
        historyStore.clear()
        stats = TileDrawStats()
        clearCompositeTexture()
    }

    var canUndo: Bool {
        historyStore.canUndo
    }

    var canRedo: Bool {
        historyStore.canRedo
    }

    var nextUndoSequence: Int {
        historyStore.nextUndoSequence
    }

    var nextRedoSequence: Int {
        historyStore.nextRedoSequence
    }

    func tileStats() -> TileDrawStats {
        var output = stats
        output.dirtyTileCount = layerStore.dirtyTileCount()
        return output
    }

    func runTileBenchmark(brushSettings: BrushSettings) -> TileBenchmarkResult {
        let start = CACurrentMediaTime()
        let samples = benchmarkSamples(brushSettings: brushSettings)
        let beforeTotal = stats.totalTileDrawCount
        draw(samples: samples, predictedSamples: [], brushSettings: brushSettings)
        endStroke(opacity: brushSettings.opacity)
        let frameTime = drawFrame()
        let elapsed = (CACurrentMediaTime() - start) * 1000
        let tileStats = tileStats()
        return TileBenchmarkResult(
            elapsedMs: elapsed,
            frameTimeMs: frameTime,
            sampleCount: samples.count,
            affectedTileCount: tileStats.lastAffectedTileCount,
            tileDrawCount: tileStats.totalTileDrawCount - beforeTotal,
            dirtyTileCount: tileStats.dirtyTileCount
        )
    }

    func draw(samples: [BrushSample], predictedSamples: [BrushSample], brushSettings: BrushSettings) {
        draw(samples: samples, into: strokeTileStore, brushSettings: brushSettings)
    }

    func drawActiveStrokeCommitted(samples: [BrushSample], brushSettings: BrushSettings) {
        draw(samples: samples, into: strokeTileStore, brushSettings: brushSettings)
    }

    func replaceActiveStrokeTail(samples: [BrushSample], brushSettings: BrushSettings) {
        strokeTailTileStore.reset()
        draw(samples: samples, into: strokeTailTileStore, brushSettings: brushSettings)
    }

    private func draw(samples: [BrushSample], into tileStore: MetalTileStore, brushSettings: BrushSettings) {
        let persistentSamples = samples.filter { !$0.isPredicted }
        guard !persistentSamples.isEmpty,
              let activeLayer = layerStore.activeLayer(),
              activeLayer.isVisible,
              !activeLayer.isLocked else {
            return
        }
        let maxSampleSize = persistentSamples.map(\.effectiveParameters.size).max() ?? brushSettings.size
        let affectedTiles = tileStore.tiles(affectedBy: persistentSamples, brushSize: maxSampleSize)
        guard !affectedTiles.isEmpty else {
            return
        }
        activeStrokeOpacity = brushSettings.opacity

        guard let commandBuffer = commandQueue.makeCommandBuffer() else {
            return
        }

        let sampleUniforms = persistentSamples.map {
            BrushSampleUniform(
                position: $0.position,
                pressure: $0.pressure,
                isPredicted: $0.isPredicted ? 1 : 0,
                size: $0.effectiveParameters.size,
                opacity: normalizedDabOpacity(effectiveOpacity: $0.effectiveParameters.opacity, strokeOpacity: brushSettings.opacity),
                flow: $0.effectiveParameters.flow,
                color: SIMD3(
                    $0.effectiveParameters.color.red,
                    $0.effectiveParameters.color.green,
                    $0.effectiveParameters.color.blue
                )
            )
        }
        let newTileCoords = tileStore.drainNewlyCreatedTileCoords()
        guard let sampleBuffer = device.makeBuffer(
            bytes: sampleUniforms,
            length: MemoryLayout<BrushSampleUniform>.stride * sampleUniforms.count,
            options: .storageModeShared
        ) else {
            return
        }

        for tile in affectedTiles {
            if newTileCoords.contains(tile.coord) {
                clear(texture: tile.texture, commandBuffer: commandBuffer, clearColor: tileStore.renderClearColor())
            }
            guard let tempTexture = makeTempTexture(width: tile.texture.width, height: tile.texture.height),
                  let encoder = commandBuffer.makeComputeCommandEncoder() else {
                continue
            }

            var uniforms = BrushUniforms(
                canvasSize: SIMD2(Float(canvasSize.width), Float(canvasSize.height)),
                tileOrigin: tile.origin,
                tileSize: tile.size,
                sampleCount: UInt32(sampleUniforms.count)
            )

            encoder.setComputePipelineState(brushPipeline)
            encoder.setBytes(&uniforms, length: MemoryLayout<BrushUniforms>.stride, index: 0)
            encoder.setBuffer(sampleBuffer, offset: 0, index: 1)
            encoder.setTexture(tile.texture, index: 0)
            encoder.setTexture(tempTexture, index: 1)
            let threads = MTLSize(width: 8, height: 8, depth: 1)
            let groups = MTLSize(
                width: (tile.texture.width + threads.width - 1) / threads.width,
                height: (tile.texture.height + threads.height - 1) / threads.height,
                depth: 1
            )
            encoder.dispatchThreadgroups(groups, threadsPerThreadgroup: threads)
            encoder.endEncoding()

            guard let blit = commandBuffer.makeBlitCommandEncoder() else {
                continue
            }
            blit.copy(from: tempTexture, to: tile.texture)
            blit.endEncoding()
        }

        stats.lastAffectedTileCount = affectedTiles.count
        stats.lastTileDrawCount = affectedTiles.count
        stats.totalTileDrawCount += affectedTiles.count
        commandBuffer.commit()
    }

    func endStroke(opacity: Float) {
        let strokeCoords = Array(Set(strokeTileStore.existingTileCoords() + strokeTailTileStore.existingTileCoords()))
        guard !strokeCoords.isEmpty,
              let commandBuffer = commandQueue.makeCommandBuffer() else {
            resetActiveStrokeStores()
            return
        }

        guard let activeLayer = layerStore.activeLayer(),
              let activeTileStore = layerStore.activeTileStore() else {
            resetActiveStrokeStores()
            return
        }

        let activeLayerId = activeLayer.id
        let layerTiles = activeTileStore.tiles(for: strokeCoords)
        let strokeTilesByCoord = Dictionary(uniqueKeysWithValues: strokeTileStore.existingTiles().map { ($0.coord, $0) })
        let tailTilesByCoord = Dictionary(uniqueKeysWithValues: strokeTailTileStore.existingTiles().map { ($0.coord, $0) })
        let newLayerCoords = activeTileStore.drainNewlyCreatedTileCoords()
        var historySnapshots: [MetalStrokeHistorySnapshot] = []

        for layerTile in layerTiles {
            if newLayerCoords.contains(layerTile.coord) {
                clear(texture: layerTile.texture, commandBuffer: commandBuffer, clearColor: activeTileStore.renderClearColor())
            }
            guard let beforeTexture = copyTexture(layerTile.texture, commandBuffer: commandBuffer) else {
                continue
            }
            if let strokeTile = strokeTilesByCoord[layerTile.coord] {
                commitStrokeTile(strokeTile, to: layerTile.texture, opacity: opacity, commandBuffer: commandBuffer)
            }
            if let tailTile = tailTilesByCoord[layerTile.coord] {
                commitStrokeTile(tailTile, to: layerTile.texture, opacity: opacity, commandBuffer: commandBuffer)
            }
            guard let afterTexture = copyTexture(layerTile.texture, commandBuffer: commandBuffer) else {
                continue
            }
            historySnapshots.append(
                MetalStrokeHistorySnapshot(
                    coord: layerTile.coord,
                    beforeTexture: beforeTexture,
                    afterTexture: afterTexture
                )
            )
        }

        activeTileStore.markDirty(strokeCoords)
        resetActiveStrokeStores()
        activeStrokeOpacity = 1
        commandBuffer.commit()
        historyStore.push(
            MetalStrokeHistoryEntry(
                sequence: HistorySequenceGenerator.next(),
                layerId: activeLayerId,
                snapshots: historySnapshots
            )
        )
    }

    func undo() {
        guard let entry = historyStore.undo() else {
            return
        }
        applyHistory(entry, useAfterTexture: false)
    }

    func redo() {
        guard let entry = historyStore.redo() else {
            return
        }
        applyHistory(entry, useAfterTexture: true)
    }

    private func normalizedDabOpacity(effectiveOpacity: Float, strokeOpacity: Float) -> Float {
        guard strokeOpacity > 0.000001 else {
            return 0
        }
        return min(max(effectiveOpacity / strokeOpacity, 0), 1)
    }

    func drawFrame() -> Double {
        let start = CACurrentMediaTime()
        ensureCompositeTexture()
        guard let view,
              let texture = compositeTexture,
              let drawable = view.currentDrawable,
              let renderPassDescriptor = view.currentRenderPassDescriptor,
              let commandBuffer = commandQueue.makeCommandBuffer() else {
            return 0
        }

        compositeTiles(commandBuffer: commandBuffer, target: texture)

        guard let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: renderPassDescriptor) else {
            return 0
        }

        var uniforms = PresentUniforms(
            canvasSize: SIMD2(Float(canvasSize.width), Float(canvasSize.height)),
            drawableSize: SIMD2(Float(drawable.texture.width), Float(drawable.texture.height)),
            zoom: Float(canvasTransform.zoom),
            offset: SIMD2(Float(canvasTransform.offset.x * viewScale), Float(canvasTransform.offset.y * viewScale))
        )

        encoder.setRenderPipelineState(presentPipeline)
        encoder.setFragmentTexture(texture, index: 0)
        encoder.setVertexBytes(&uniforms, length: MemoryLayout<PresentUniforms>.stride, index: 1)
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 6)
        encoder.endEncoding()
        commandBuffer.present(drawable)
        commandBuffer.commit()

        return (CACurrentMediaTime() - start) * 1000
    }

    private func ensureCompositeTexture() {
        if compositeTexture == nil {
            recreateCompositeTexture()
        }
    }

    private func recreateCompositeTexture() {
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .bgra8Unorm,
            width: Int(canvasSize.width),
            height: Int(canvasSize.height),
            mipmapped: false
        )
        descriptor.usage = [.renderTarget, .shaderRead]
        descriptor.storageMode = .private
        compositeTexture = device.makeTexture(descriptor: descriptor)
        clearCompositeTexture()
    }

    private func clearCompositeTexture() {
        ensureCompositeTexture()
        guard let texture = compositeTexture,
              let commandBuffer = commandQueue.makeCommandBuffer() else {
            return
        }
        clear(texture: texture, commandBuffer: commandBuffer)
        commandBuffer.commit()
    }

    private func clear(
        texture: MTLTexture,
        commandBuffer: MTLCommandBuffer,
        clearColor: MTLClearColor = MTLClearColor(red: 1, green: 1, blue: 1, alpha: 1)
    ) {
        guard let encoder = commandBuffer.makeRenderCommandEncoder(
            descriptor: clearDescriptor(texture: texture, clearColor: clearColor)
        ) else {
            return
        }
        encoder.endEncoding()
    }

    private func makeTempTexture(width: Int, height: Int) -> MTLTexture? {
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .bgra8Unorm,
            width: width,
            height: height,
            mipmapped: false
        )
        descriptor.usage = [.shaderWrite, .shaderRead]
        descriptor.storageMode = .private
        return device.makeTexture(descriptor: descriptor)
    }

    private func makeHistoryTexture(width: Int, height: Int) -> MTLTexture? {
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .bgra8Unorm,
            width: width,
            height: height,
            mipmapped: false
        )
        descriptor.usage = [.renderTarget, .shaderRead, .shaderWrite]
        descriptor.storageMode = .private
        return device.makeTexture(descriptor: descriptor)
    }

    private func copyTexture(_ source: MTLTexture, commandBuffer: MTLCommandBuffer) -> MTLTexture? {
        guard let target = makeHistoryTexture(width: source.width, height: source.height),
              let blit = commandBuffer.makeBlitCommandEncoder() else {
            return nil
        }
        blit.copy(from: source, to: target)
        blit.endEncoding()
        return target
    }

    private func applyHistory(_ entry: MetalStrokeHistoryEntry, useAfterTexture: Bool) {
        guard let tileStore = layerStore.tileStore(layerId: entry.layerId),
              let commandBuffer = commandQueue.makeCommandBuffer() else {
            return
        }

        for snapshot in entry.snapshots {
            let tile = tileStore.tile(forExistingOrNew: snapshot.coord)
            let source = useAfterTexture ? snapshot.afterTexture : snapshot.beforeTexture
            guard let blit = commandBuffer.makeBlitCommandEncoder() else {
                continue
            }
            blit.copy(from: source, to: tile.texture)
            blit.endEncoding()
        }

        tileStore.markDirty(entry.snapshots.map(\.coord))
        resetActiveStrokeStores()
        clearCompositeTexture()
        commandBuffer.commit()
    }

    private func compositeTiles(commandBuffer: MTLCommandBuffer, target: MTLTexture) {
        guard let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: clearDescriptor(texture: target)) else {
            return
        }

        encoder.setRenderPipelineState(tileCompositePipeline)
        for entry in layerStore.renderEntries() where entry.model.isVisible && entry.model.opacity > 0 {
            for tile in entry.tileStore.existingTiles() {
                encodeTileComposite(tile, opacity: entry.model.opacity, encoder: encoder)
            }

            if layerStore.isActiveLayer(entry.model.id) {
                compositeActiveStrokeTiles(layerOpacity: entry.model.opacity, encoder: encoder)
            }
        }
        encoder.endEncoding()
    }

    private func compositeActiveStrokeTiles(layerOpacity: Float, encoder: MTLRenderCommandEncoder) {
        let opacity = activeStrokeOpacity * layerOpacity
        for tileStore in [strokeTileStore, strokeTailTileStore] {
            for tile in tileStore.existingTiles() {
                encodeTileComposite(tile, opacity: opacity, encoder: encoder)
            }
        }
    }

    private func encodeTileComposite(_ tile: MetalTile, opacity: Float, encoder: MTLRenderCommandEncoder) {
        var uniforms = TileCompositeUniforms(
            canvasSize: SIMD2(Float(canvasSize.width), Float(canvasSize.height)),
            tileOrigin: tile.origin,
            tileSize: tile.size,
            opacity: opacity
        )
        encoder.setFragmentTexture(tile.texture, index: 0)
        encoder.setVertexBytes(&uniforms, length: MemoryLayout<TileCompositeUniforms>.stride, index: 1)
        encoder.setFragmentBytes(&uniforms, length: MemoryLayout<TileCompositeUniforms>.stride, index: 1)
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 6)
    }

    private func resetActiveStrokeStores() {
        strokeTileStore.reset()
        strokeTailTileStore.reset()
    }

    private func composite(
        _ tile: MetalTile,
        opacity: Float,
        target: MTLTexture,
        descriptor: MTLRenderPassDescriptor,
        pipeline: MTLRenderPipelineState,
        commandBuffer: MTLCommandBuffer
    ) {
        guard let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: descriptor) else {
            return
        }

        var uniforms = TileCompositeUniforms(
            canvasSize: SIMD2(Float(canvasSize.width), Float(canvasSize.height)),
            tileOrigin: tile.origin,
            tileSize: tile.size,
            opacity: opacity
        )
        encoder.setRenderPipelineState(pipeline)
        encoder.setFragmentTexture(tile.texture, index: 0)
        encoder.setVertexBytes(&uniforms, length: MemoryLayout<TileCompositeUniforms>.stride, index: 1)
        encoder.setFragmentBytes(&uniforms, length: MemoryLayout<TileCompositeUniforms>.stride, index: 1)
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 6)
        encoder.endEncoding()
    }

    private func commitStrokeTile(_ strokeTile: MetalTile, to layerTexture: MTLTexture, opacity: Float, commandBuffer: MTLCommandBuffer) {
        guard let tempTexture = makeTempTexture(width: layerTexture.width, height: layerTexture.height),
              let encoder = commandBuffer.makeComputeCommandEncoder() else {
            return
        }

        var uniforms = StrokeCommitUniforms(opacity: opacity)
        encoder.setComputePipelineState(strokeCommitPipeline)
        encoder.setBytes(&uniforms, length: MemoryLayout<StrokeCommitUniforms>.stride, index: 0)
        encoder.setTexture(layerTexture, index: 0)
        encoder.setTexture(strokeTile.texture, index: 1)
        encoder.setTexture(tempTexture, index: 2)
        let threads = MTLSize(width: 8, height: 8, depth: 1)
        let groups = MTLSize(
            width: (layerTexture.width + threads.width - 1) / threads.width,
            height: (layerTexture.height + threads.height - 1) / threads.height,
            depth: 1
        )
        encoder.dispatchThreadgroups(groups, threadsPerThreadgroup: threads)
        encoder.endEncoding()

        guard let blit = commandBuffer.makeBlitCommandEncoder() else {
            return
        }
        blit.copy(from: tempTexture, to: layerTexture)
        blit.endEncoding()
    }

    private func clearDescriptor(
        texture: MTLTexture,
        clearColor: MTLClearColor = MTLClearColor(red: 1, green: 1, blue: 1, alpha: 1)
    ) -> MTLRenderPassDescriptor {
        let descriptor = MTLRenderPassDescriptor()
        descriptor.colorAttachments[0].texture = texture
        descriptor.colorAttachments[0].loadAction = .clear
        descriptor.colorAttachments[0].storeAction = .store
        descriptor.colorAttachments[0].clearColor = clearColor
        return descriptor
    }

    private func drawDescriptor(texture: MTLTexture) -> MTLRenderPassDescriptor {
        let descriptor = MTLRenderPassDescriptor()
        descriptor.colorAttachments[0].texture = texture
        descriptor.colorAttachments[0].loadAction = .load
        descriptor.colorAttachments[0].storeAction = .store
        return descriptor
    }

    private static func makeBrushPipeline(device: MTLDevice, library: MTLLibrary) -> MTLComputePipelineState {
        guard let function = library.makeFunction(name: "brushCompute") else {
            fatalError("Failed to load brush compute function")
        }
        do {
            return try device.makeComputePipelineState(function: function)
        } catch {
            fatalError("Failed to create brush pipeline: \(error)")
        }
    }

    private static func makeTileCompositePipeline(device: MTLDevice, library: MTLLibrary) -> MTLRenderPipelineState {
        let descriptor = MTLRenderPipelineDescriptor()
        descriptor.vertexFunction = library.makeFunction(name: "tileCompositeVertex")
        descriptor.fragmentFunction = library.makeFunction(name: "tileCompositeFragment")
        descriptor.colorAttachments[0].pixelFormat = .bgra8Unorm
        setPremultipliedSourceOverBlend(descriptor.colorAttachments[0])
        do {
            return try device.makeRenderPipelineState(descriptor: descriptor)
        } catch {
            fatalError("Failed to create tile composite pipeline: \(error)")
        }
    }

    private static func makeStrokeCompositePipeline(device: MTLDevice, library: MTLLibrary) -> MTLRenderPipelineState {
        let descriptor = MTLRenderPipelineDescriptor()
        descriptor.vertexFunction = library.makeFunction(name: "tileCompositeVertex")
        descriptor.fragmentFunction = library.makeFunction(name: "strokeCompositeFragment")
        descriptor.colorAttachments[0].pixelFormat = .bgra8Unorm
        setPremultipliedSourceOverBlend(descriptor.colorAttachments[0])
        do {
            return try device.makeRenderPipelineState(descriptor: descriptor)
        } catch {
            fatalError("Failed to create stroke composite pipeline: \(error)")
        }
    }

    private static func makeStrokeCommitPipeline(device: MTLDevice, library: MTLLibrary) -> MTLComputePipelineState {
        guard let function = library.makeFunction(name: "strokeCommitCompute") else {
            fatalError("Failed to load stroke commit compute function")
        }
        do {
            return try device.makeComputePipelineState(function: function)
        } catch {
            fatalError("Failed to create stroke commit pipeline: \(error)")
        }
    }

    private static func setPremultipliedSourceOverBlend(_ attachment: MTLRenderPipelineColorAttachmentDescriptor) {
        attachment.isBlendingEnabled = true
        attachment.rgbBlendOperation = .add
        attachment.alphaBlendOperation = .add
        attachment.sourceRGBBlendFactor = .one
        attachment.sourceAlphaBlendFactor = .one
        attachment.destinationRGBBlendFactor = .oneMinusSourceAlpha
        attachment.destinationAlphaBlendFactor = .oneMinusSourceAlpha
    }

    private static func makePresentPipeline(device: MTLDevice, library: MTLLibrary, pixelFormat: MTLPixelFormat) -> MTLRenderPipelineState {
        let descriptor = MTLRenderPipelineDescriptor()
        descriptor.vertexFunction = library.makeFunction(name: "presentVertex")
        descriptor.fragmentFunction = library.makeFunction(name: "presentFragment")
        descriptor.colorAttachments[0].pixelFormat = pixelFormat
        do {
            return try device.makeRenderPipelineState(descriptor: descriptor)
        } catch {
            fatalError("Failed to create present pipeline: \(error)")
        }
    }

    private func benchmarkSamples(brushSettings: BrushSettings) -> [BrushSample] {
        var output: [BrushSample] = []
        output.reserveCapacity(720)
        let width = Float(canvasSize.width)
        let height = Float(canvasSize.height)
        for index in 0..<720 {
            let t = Float(index) / 719
            let wave = sin(t * Float.pi * 10)
            let x = 160 + t * (width - 320)
            let y = height * 0.5 + wave * height * 0.22
            let pressure = 0.15 + 0.85 * (0.5 + 0.5 * sin(t * Float.pi * 6))
            output.append(
                BrushSample(
                    position: SIMD2(x, y),
                    pressure: pressure,
                    isPredicted: false,
                    effectiveParameters: BrushPressureMapper.effectiveParameters(settings: brushSettings, pressure: pressure)
                )
            )
        }
        return output
    }
}
