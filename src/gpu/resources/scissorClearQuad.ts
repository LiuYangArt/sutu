import type { Rect } from '@/utils/strokeBuffer';

const SCISSOR_CLEAR_WGSL = /* wgsl */ `
@vertex
fn vs_main(@builtin(vertex_index) vertex_index: u32) -> @builtin(position) vec4<f32> {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0)
  );
  let pos = positions[vertex_index];
  return vec4<f32>(pos, 0.0, 1.0);
}

@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.0, 0.0, 0.0, 0.0);
}
`;

const pipelineCache = new WeakMap<GPUDevice, Map<GPUTextureFormat, GPURenderPipeline>>();

function getOrCreateScissorClearPipeline(
  device: GPUDevice,
  format: GPUTextureFormat
): GPURenderPipeline {
  let byFormat = pipelineCache.get(device);
  if (!byFormat) {
    byFormat = new Map();
    pipelineCache.set(device, byFormat);
  }

  let pipeline = byFormat.get(format);
  if (!pipeline) {
    const module = device.createShaderModule({
      label: `Scissor Clear Quad Shader (${format})`,
      code: SCISSOR_CLEAR_WGSL,
    });
    pipeline = device.createRenderPipeline({
      label: `Scissor Clear Quad Pipeline (${format})`,
      layout: 'auto',
      vertex: {
        module,
        entryPoint: 'vs_main',
      },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: [{ format }],
      },
      primitive: {
        topology: 'triangle-list',
      },
    });
    byFormat.set(format, pipeline);
  }

  return pipeline;
}

export interface ClampedTexelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function resolveClampedScissorRect(args: {
  rect: Rect;
  renderScale: number;
  textureWidth: number;
  textureHeight: number;
  padTexels?: number;
}): ClampedTexelRect | null {
  const { rect, renderScale, textureWidth, textureHeight, padTexels = 0 } = args;
  if (rect.right <= rect.left || rect.bottom <= rect.top) return null;
  if (textureWidth <= 0 || textureHeight <= 0) return null;

  const scale = renderScale > 0 ? renderScale : 1;
  const x = Math.max(0, Math.floor(rect.left * scale) - padTexels);
  const y = Math.max(0, Math.floor(rect.top * scale) - padTexels);
  const right = Math.min(textureWidth, Math.ceil(rect.right * scale) + padTexels);
  const bottom = Math.min(textureHeight, Math.ceil(rect.bottom * scale) + padTexels);
  const width = right - x;
  const height = bottom - y;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

/**
 * Clears ONLY the specified scissor rectangle of a texture to vec4(0.0).
 *
 * WebGPU spec note: `loadOp: 'clear'` always clears the ENTIRE attachment and
 * ignores scissor/viewport. This helper strictly uses `loadOp: 'load'` +
 * `setScissorRect` + an unblended fullscreen triangle outputting vec4(0.0).
 */
export function encodeScissorClearTexelRect(args: {
  device: GPUDevice;
  encoder: GPUCommandEncoder;
  texture: GPUTexture;
  format: GPUTextureFormat;
  rect: ClampedTexelRect;
}): void {
  const { device, encoder, texture, format, rect } = args;
  if (rect.width <= 0 || rect.height <= 0) return;

  const pipeline = getOrCreateScissorClearPipeline(device, format);
  const pass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view: texture.createView(),
        loadOp: 'load',
        storeOp: 'store',
      },
    ],
  });
  pass.setPipeline(pipeline);
  pass.setScissorRect(rect.x, rect.y, rect.width, rect.height);
  pass.draw(3, 1, 0, 0);
  pass.end();
}
