import CoreGraphics
import MetalKit
import QuartzCore

struct BrushSample {
    let position: SIMD2<Float>
    let pressure: Float
    let isPredicted: Bool
}

private struct BrushSampleUniform {
    var position: SIMD2<Float>
    var pressure: Float
    var isPredicted: Float
}

private struct BrushUniforms {
    var canvasSize: SIMD2<Float>
    var brushSize: Float
    var opacity: Float
}

private struct PresentUniforms {
    var canvasSize: SIMD2<Float>
    var drawableSize: SIMD2<Float>
}

@MainActor
final class MetalRenderer {
    private let device: MTLDevice
    private let commandQueue: MTLCommandQueue
    private weak var view: MTKView?
    private let canvasSize: CGSize
    private let brushPipeline: MTLRenderPipelineState
    private let presentPipeline: MTLRenderPipelineState
    private var canvasTexture: MTLTexture?
    private var drawableSize = CGSize.zero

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
        self.presentPipeline = Self.makePresentPipeline(device: device, library: library, pixelFormat: view.colorPixelFormat)

        recreateCanvasTexture()
    }

    func resize(viewSize: CGSize, scale: CGFloat) {
        drawableSize = CGSize(width: viewSize.width * scale, height: viewSize.height * scale)
    }

    func clearCanvas() {
        ensureCanvasTexture()
        guard let texture = canvasTexture,
              let commandBuffer = commandQueue.makeCommandBuffer(),
              let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: clearDescriptor(texture: texture)) else {
            return
        }
        encoder.endEncoding()
        commandBuffer.commit()
    }

    func draw(samples: [BrushSample], predictedSamples: [BrushSample], brushSize: Float) {
        let persistentSamples = samples.filter { !$0.isPredicted }
        guard !persistentSamples.isEmpty else {
            return
        }
        ensureCanvasTexture()
        guard let texture = canvasTexture,
              let commandBuffer = commandQueue.makeCommandBuffer(),
              let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: drawDescriptor(texture: texture)) else {
            return
        }

        var uniforms = BrushUniforms(
            canvasSize: SIMD2(Float(canvasSize.width), Float(canvasSize.height)),
            brushSize: brushSize,
            opacity: 0.92
        )
        let sampleUniforms = persistentSamples.map {
            BrushSampleUniform(position: $0.position, pressure: $0.pressure, isPredicted: $0.isPredicted ? 1 : 0)
        }
        guard let sampleBuffer = device.makeBuffer(
            bytes: sampleUniforms,
            length: MemoryLayout<BrushSampleUniform>.stride * sampleUniforms.count,
            options: .storageModeShared
        ) else {
            return
        }

        encoder.setRenderPipelineState(brushPipeline)
        encoder.setVertexBytes(&uniforms, length: MemoryLayout<BrushUniforms>.stride, index: 1)
        encoder.setFragmentBytes(&uniforms, length: MemoryLayout<BrushUniforms>.stride, index: 1)
        encoder.setVertexBuffer(sampleBuffer, offset: 0, index: 2)
        encoder.setFragmentBuffer(sampleBuffer, offset: 0, index: 2)
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 6, instanceCount: sampleUniforms.count)
        encoder.endEncoding()
        commandBuffer.commit()
    }

    func drawFrame() -> Double {
        let start = CACurrentMediaTime()
        ensureCanvasTexture()
        guard let view,
              let texture = canvasTexture,
              let drawable = view.currentDrawable,
              let renderPassDescriptor = view.currentRenderPassDescriptor,
              let commandBuffer = commandQueue.makeCommandBuffer(),
              let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: renderPassDescriptor) else {
            return 0
        }

        var uniforms = PresentUniforms(
            canvasSize: SIMD2(Float(canvasSize.width), Float(canvasSize.height)),
            drawableSize: SIMD2(Float(drawable.texture.width), Float(drawable.texture.height))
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

    private func ensureCanvasTexture() {
        if canvasTexture == nil {
            recreateCanvasTexture()
        }
    }

    private func recreateCanvasTexture() {
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .bgra8Unorm,
            width: Int(canvasSize.width),
            height: Int(canvasSize.height),
            mipmapped: false
        )
        descriptor.usage = [.renderTarget, .shaderRead]
        descriptor.storageMode = .private
        canvasTexture = device.makeTexture(descriptor: descriptor)
    }

    private func clearDescriptor(texture: MTLTexture) -> MTLRenderPassDescriptor {
        let descriptor = MTLRenderPassDescriptor()
        descriptor.colorAttachments[0].texture = texture
        descriptor.colorAttachments[0].loadAction = .clear
        descriptor.colorAttachments[0].storeAction = .store
        descriptor.colorAttachments[0].clearColor = MTLClearColor(red: 1, green: 1, blue: 1, alpha: 1)
        return descriptor
    }

    private func drawDescriptor(texture: MTLTexture) -> MTLRenderPassDescriptor {
        let descriptor = MTLRenderPassDescriptor()
        descriptor.colorAttachments[0].texture = texture
        descriptor.colorAttachments[0].loadAction = .load
        descriptor.colorAttachments[0].storeAction = .store
        return descriptor
    }

    private static func makeBrushPipeline(device: MTLDevice, library: MTLLibrary) -> MTLRenderPipelineState {
        let descriptor = MTLRenderPipelineDescriptor()
        descriptor.vertexFunction = library.makeFunction(name: "brushVertex")
        descriptor.fragmentFunction = library.makeFunction(name: "brushFragment")
        descriptor.colorAttachments[0].pixelFormat = .bgra8Unorm
        descriptor.colorAttachments[0].isBlendingEnabled = true
        descriptor.colorAttachments[0].rgbBlendOperation = .add
        descriptor.colorAttachments[0].alphaBlendOperation = .add
        descriptor.colorAttachments[0].sourceRGBBlendFactor = .sourceAlpha
        descriptor.colorAttachments[0].sourceAlphaBlendFactor = .sourceAlpha
        descriptor.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
        descriptor.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
        do {
            return try device.makeRenderPipelineState(descriptor: descriptor)
        } catch {
            fatalError("Failed to create brush pipeline: \(error)")
        }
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
}
