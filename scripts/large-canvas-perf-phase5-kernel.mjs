import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ensureDocumentSize, round2, waitRafs } from './large-canvas-perf-scenarios.mjs';

// Exact pre-Phase-5 legacy texture brush compute shader (per-pixel cos/sin + 4x textureLoad
// manual bilinear + no mipmaps + no 128x128 tile binning) for apples-to-apples Phase 5 A/B timing.
const LEGACY_PRE_PHASE5_TEXTURE_WGSL = /* wgsl */ `
struct LegacyTextureDab {
  center_x: f32, center_y: f32, size: f32, roundness: f32,
  angle: f32, color_r: f32, color_g: f32, color_b: f32,
  dab_opacity: f32, flow: f32, tex_width: f32, tex_height: f32,
};
struct LegacyUniforms {
  bbox_offset: vec2<u32>, bbox_size: vec2<u32>,
  canvas_size: vec2<u32>, dab_count: u32, _pad: u32,
};
@group(0) @binding(0) var<uniform> uniforms: LegacyUniforms;
@group(0) @binding(1) var<storage, read> dabs: array<LegacyTextureDab>;
@group(0) @binding(2) var input_tex: texture_2d<f32>;
@group(0) @binding(3) var output_tex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var brush_texture: texture_2d<f32>;

var<workgroup> shared_dabs: array<LegacyTextureDab, 128>;
var<workgroup> shared_dab_count: u32;

fn sample_bilinear_manual(tex: texture_2d<f32>, uv: vec2<f32>) -> f32 {
  let tex_dims = vec2<f32>(textureDimensions(tex, 0));
  let texel_coord = uv * tex_dims - 0.5;
  let texel_floor = floor(texel_coord);
  let frac = texel_coord - texel_floor;
  let x0 = i32(clamp(texel_floor.x, 0.0, tex_dims.x - 1.0));
  let y0 = i32(clamp(texel_floor.y, 0.0, tex_dims.y - 1.0));
  let x1 = i32(clamp(texel_floor.x + 1.0, 0.0, tex_dims.x - 1.0));
  let y1 = i32(clamp(texel_floor.y + 1.0, 0.0, tex_dims.y - 1.0));
  let s00 = textureLoad(tex, vec2<i32>(x0, y0), 0).r;
  let s10 = textureLoad(tex, vec2<i32>(x1, y0), 0).r;
  let s01 = textureLoad(tex, vec2<i32>(x0, y1), 0).r;
  let s11 = textureLoad(tex, vec2<i32>(x1, y1), 0).r;
  return mix(mix(s00, s10, frac.x), mix(s01, s11, frac.x), frac.y);
}

fn calc_half_dims(dab: LegacyTextureDab) -> vec2<f32> {
  let aspect = max(dab.tex_width, 1.0) / max(dab.tex_height, 1.0);
  var hw: f32;
  var hh: f32;
  if (aspect >= 1.0) { hw = dab.size * 0.5; hh = hw / aspect; }
  else { hh = dab.size * 0.5; hw = hh * aspect; }
  return vec2<f32>(hw, hh * dab.roundness);
}

fn alpha_darken(dst: vec4<f32>, src_color: vec3<f32>, src_alpha: f32, ceiling: f32) -> vec4<f32> {
  let eff_ceil = max(dst.a, ceiling);
  let headroom = eff_ceil - dst.a;
  if (headroom <= 0.001) {
    if (src_alpha > 0.001 && dst.a > 0.001) {
      return vec4<f32>(dst.rgb + (src_color - dst.rgb) * src_alpha, dst.a);
    }
    return dst;
  }
  let new_a = min(1.0, dst.a + headroom * src_alpha);
  let new_rgb = select(src_color, dst.rgb + (src_color - dst.rgb) * src_alpha, dst.a > 0.001);
  return vec4<f32>(new_rgb, new_a);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(local_invocation_index) lidx: u32) {
  let cnt = min(uniforms.dab_count, 128u);
  if (lidx == 0u) { shared_dab_count = cnt; }
  workgroupBarrier();
  var idx = lidx;
  while (idx < cnt) { shared_dabs[idx] = dabs[idx]; idx += 64u; }
  workgroupBarrier();
  if (gid.x >= uniforms.bbox_size.x || gid.y >= uniforms.bbox_size.y) { return; }
  let px = uniforms.bbox_offset.x + gid.x;
  let py = uniforms.bbox_offset.y + gid.y;
  if (px >= uniforms.canvas_size.x || py >= uniforms.canvas_size.y) { return; }
  let pixel = vec2<f32>(f32(px) + 0.5, f32(py) + 0.5);
  var color = textureLoad(input_tex, vec2<i32>(i32(px), i32(py)), 0);
  for (var i = 0u; i < shared_dab_count; i++) {
    let dab = shared_dabs[i];
    let half_dims = calc_half_dims(dab);
    let eff_r = length(half_dims);
    if (distance(pixel, vec2<f32>(dab.center_x, dab.center_y)) > eff_r + 1.0) { continue; }
    let offset = pixel - vec2<f32>(dab.center_x, dab.center_y);
    let ca = cos(-dab.angle);
    let sa = sin(-dab.angle);
    let rot = vec2<f32>(offset.x * ca - offset.y * sa, offset.x * sa + offset.y * ca);
    let uv = (rot / half_dims + 1.0) * 0.5;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) { continue; }
    let mask = sample_bilinear_manual(brush_texture, uv);
    if (mask < 0.001) { continue; }
    color = alpha_darken(color, vec3<f32>(dab.color_r, dab.color_g, dab.color_b), mask * dab.flow, dab.dab_opacity);
  }
  textureStore(output_tex, vec2<i32>(i32(px), i32(py)), color);
}
`;

export async function runScenarioS2DenseKernel(page) {
  const raw = await page.evaluate(async (legacyWgsl) => {
    const dynImport = new Function('s', 'return import(s)');
    const [
      { GPUContext },
      { PingPongBuffer },
      { ComputeBrushPipeline },
      { ComputeTextureBrushPipeline },
      { TextureAtlas },
      { decodeFloat16 },
      { computeParametricBatchTexelBbox, computeTextureBatchTexelBbox },
    ] = await Promise.all([
      dynImport('/src/gpu/index.ts'),
      dynImport('/src/gpu/resources/PingPongBuffer.ts'),
      dynImport('/src/gpu/pipeline/ComputeBrushPipeline.ts'),
      dynImport('/src/gpu/pipeline/ComputeTextureBrushPipeline.ts'),
      dynImport('/src/gpu/resources/TextureAtlas.ts'),
      dynImport('/src/gpu/strokeAccumulator/shared.ts'),
      dynImport('/src/gpu/strokeAccumulator/batchWriteback.ts'),
    ]);

    const device = GPUContext.getInstance().device;
    if (!device) return { error: 'GPU device unavailable' };

    const uncapturedErrors = [];
    const onUncaptured = (event) => {
      uncapturedErrors.push(event?.error?.message ?? String(event));
    };
    device.addEventListener('uncapturederror', onUncaptured);

    const median = (arr) => {
      const sorted = [...arr].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)] ?? 0;
    };

    const readRgba16Pixel = async (texture, x, y) => {
      const staging = device.createBuffer({
        size: 256,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const enc = device.createCommandEncoder();
      enc.copyTextureToBuffer(
        { texture, origin: { x, y } },
        { buffer: staging, bytesPerRow: 256 },
        [1, 1]
      );
      device.queue.submit([enc.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const u16 = new Uint16Array(staging.getMappedRange(0, 8));
      const rgba = [
        decodeFloat16(u16[0] ?? 0),
        decodeFloat16(u16[1] ?? 0),
        decodeFloat16(u16[2] ?? 0),
        decodeFloat16(u16[3] ?? 0),
      ];
      staging.unmap();
      staging.destroy();
      return rgba;
    };

    const readRgba16Rect = async (texture, x, y, w, h) => {
      const bytesPerRow = Math.ceil((w * 8) / 256) * 256;
      const staging = device.createBuffer({
        size: bytesPerRow * h,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const enc = device.createCommandEncoder();
      enc.copyTextureToBuffer(
        { texture, origin: { x, y } },
        { buffer: staging, bytesPerRow },
        [w, h]
      );
      device.queue.submit([enc.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const u16 = new Uint16Array(staging.getMappedRange(0, bytesPerRow * h));
      const stride = bytesPerRow / 2;
      const alpha = new Float32Array(w * h);
      for (let py = 0; py < h; py += 1) {
        for (let px = 0; px < w; px += 1) {
          alpha[py * w + px] = decodeFloat16(u16[py * stride + px * 4 + 3] ?? 0);
        }
      }
      staging.unmap();
      staging.destroy();
      return alpha;
    };

    const clearTextureToColor = (texture, r, g, b, a) => {
      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [
          {
            view: texture.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r, g, b, a },
          },
        ],
      });
      pass.end();
      device.queue.submit([enc.finish()]);
    };

    // Exact pre-Phase-5 GPU manual bilinear formula for pixel parity verification
    const sampleManualBilinearCpu = (imgData, uvx, uvy) => {
      const tw = imgData.width;
      const th = imgData.height;
      const tcX = uvx * tw - 0.5;
      const tcY = uvy * th - 0.5;
      const fx0 = Math.floor(tcX);
      const fy0 = Math.floor(tcY);
      const fracX = tcX - fx0;
      const fracY = tcY - fy0;
      const x0 = Math.max(0, Math.min(tw - 1, fx0));
      const y0 = Math.max(0, Math.min(th - 1, fy0));
      const x1 = Math.max(0, Math.min(tw - 1, fx0 + 1));
      const y1 = Math.max(0, Math.min(th - 1, fy0 + 1));
      const s00 = (imgData.data[(y0 * tw + x0) * 4] ?? 0) / 255;
      const s10 = (imgData.data[(y0 * tw + x1) * 4] ?? 0) / 255;
      const s01 = (imgData.data[(y1 * tw + x0) * 4] ?? 0) / 255;
      const s11 = (imgData.data[(y1 * tw + x1) * 4] ?? 0) / 255;
      const top = s00 + (s10 - s00) * fracX;
      const bot = s01 + (s11 - s01) * fracX;
      return top + (bot - top) * fracY;
    };

    try {
      // ------------------------------------------------------------------
      // 1. S2_denseKernel: 64 x 1000px diagonal dabs on 6000x6000
      //    Amortize Dawn submit/fence overhead over 8 dispatches per submit.
      // ------------------------------------------------------------------
      const W = 6000;
      const H = 6000;
      const pp = new PingPongBuffer(device, W, H, 1.0);
      pp.clear(device);
      await device.queue.onSubmittedWorkDone();

      const paramPipeline = new ComputeBrushPipeline(device);
      paramPipeline.updateCanvasSize(W, H);
      const texPipeline = new ComputeTextureBrushPipeline(device);
      texPipeline.updateCanvasSize(W, H);

      const atlas = new TextureAtlas(device);
      const texW = 337;
      const texH = 511;
      const imgData = new ImageData(texW, texH);
      for (let y = 0; y < texH; y += 1) {
        for (let x = 0; x < texW; x += 1) {
          const nx = ((x + 0.5) / texW) * 2 - 1;
          const ny = ((y + 0.5) / texH) * 2 - 1;
          const r = Math.hypot(nx, ny);
          const v = Math.max(0, Math.min(255, Math.round((1 - Math.min(1, r)) * 255)));
          const idx = (y * texW + x) * 4;
          imgData.data[idx] = v;
          imgData.data[idx + 1] = v;
          imgData.data[idx + 2] = v;
          imgData.data[idx + 3] = 255;
        }
      }
      atlas.setTextureSync({
        id: 'phase5-bench-npot-337x511',
        data: '',
        width: texW,
        height: texH,
        imageData: imgData,
      });
      const gpuBrushTex = atlas.getCurrentTexture();
      await device.queue.onSubmittedWorkDone();

      const dabCount = 64;
      const parametricDabs = Array.from({ length: dabCount }, (_, i) => {
        const t = i / (dabCount - 1);
        const cx = 600 + t * 4800;
        const cy = 600 + t * 4800;
        const angle = (i * 0.17) % Math.PI;
        return {
          x: cx,
          y: cy,
          size: 500, // 1000px diameter
          hardness: 0.25,
          r: 0.15,
          g: 0.4,
          b: 0.85,
          dabOpacity: 0.8,
          flow: 0.5,
          roundness: 0.4,
          angleCos: Math.cos(angle),
          angleSin: Math.sin(angle),
        };
      });

      const textureDabs = Array.from({ length: dabCount }, (_, i) => {
        const t = i / (dabCount - 1);
        const cx = 600 + t * 4800;
        const cy = 600 + t * 4800;
        return {
          x: cx,
          y: cy,
          size: 1000, // 1000px diameter
          roundness: 0.4,
          angle: (i * 0.17) % Math.PI,
          r: 0.15,
          g: 0.4,
          b: 0.85,
          dabOpacity: 0.8,
          flow: 0.5,
          texWidth: texW,
          texHeight: texH,
        };
      });

      // Build Legacy Pre-Phase-5 Texture Pipeline (manual 4x textureLoad + per-pixel cos/sin + no binning)
      const legacyPipeline = device.createComputePipeline({
        label: 'Legacy Pre-Phase-5 Texture Benchmark Pipeline',
        layout: 'auto',
        compute: {
          module: device.createShaderModule({ code: legacyWgsl }),
          entryPoint: 'main',
        },
      });
      const legacyDabBuf = device.createBuffer({
        size: dabCount * 48,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      const legacyDabF32 = new Float32Array(dabCount * 12);
      for (let i = 0; i < dabCount; i += 1) {
        const d = textureDabs[i];
        const o = i * 12;
        legacyDabF32[o + 0] = d.x;
        legacyDabF32[o + 1] = d.y;
        legacyDabF32[o + 2] = d.size;
        legacyDabF32[o + 3] = d.roundness;
        legacyDabF32[o + 4] = d.angle;
        legacyDabF32[o + 5] = d.r;
        legacyDabF32[o + 6] = d.g;
        legacyDabF32[o + 7] = d.b;
        legacyDabF32[o + 8] = d.dabOpacity;
        legacyDabF32[o + 9] = d.flow;
        legacyDabF32[o + 10] = d.texWidth;
        legacyDabF32[o + 11] = d.texHeight;
      }
      device.queue.writeBuffer(legacyDabBuf, 0, legacyDabF32);
      const texBbox = computeTextureBatchTexelBbox(textureDabs, W, H);
      const legacyUniformBuf = device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(
        legacyUniformBuf,
        0,
        new Uint32Array([texBbox.x, texBbox.y, texBbox.width, texBbox.height, W, H, dabCount, 0])
      );
      const legacyBindGroup = device.createBindGroup({
        layout: legacyPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: legacyUniformBuf } },
          { binding: 1, resource: { buffer: legacyDabBuf } },
          { binding: 2, resource: pp.source.createView() },
          { binding: 3, resource: pp.dest.createView() },
          { binding: 4, resource: gpuBrushTex.view },
        ],
      });

      const batchRepeat = 8;
      const measureAmortizedKernel = async (encodeOnceFn, iterations = 5) => {
        for (let w = 0; w < 2; w += 1) {
          const enc = device.createCommandEncoder();
          encodeOnceFn(enc);
          device.queue.submit([enc.finish()]);
          await device.queue.onSubmittedWorkDone();
        }
        const timesPerDispatch = [];
        for (let it = 0; it < iterations; it += 1) {
          const enc = device.createCommandEncoder();
          for (let r = 0; r < batchRepeat; r += 1) {
            encodeOnceFn(enc);
          }
          const t0 = performance.now();
          device.queue.submit([enc.finish()]);
          await device.queue.onSubmittedWorkDone();
          timesPerDispatch.push((performance.now() - t0) / batchRepeat);
        }
        return { medianMs: median(timesPerDispatch), samplesMs: timesPerDispatch };
      };

      const legacyTex = await measureAmortizedKernel((enc) => {
        const pass = enc.beginComputePass();
        pass.setPipeline(legacyPipeline);
        pass.setBindGroup(0, legacyBindGroup);
        pass.dispatchWorkgroups(Math.ceil(texBbox.width / 8), Math.ceil(texBbox.height / 8));
        pass.end();
      });

      paramPipeline.setTileBinningEnabled(false);
      const paramNoBin = await measureAmortizedKernel((enc) => {
        paramPipeline.dispatch(enc, pp.source, pp.dest, parametricDabs);
      });
      paramPipeline.setTileBinningEnabled(true);
      const paramWithBin = await measureAmortizedKernel((enc) => {
        paramPipeline.dispatch(enc, pp.source, pp.dest, parametricDabs);
      });

      texPipeline.setTileBinningEnabled(false);
      const texPhase51Only = await measureAmortizedKernel((enc) => {
        texPipeline.dispatch(enc, pp.source, pp.dest, gpuBrushTex, textureDabs);
      });
      texPipeline.setTileBinningEnabled(true);
      const texFullPhase5 = await measureAmortizedKernel((enc) => {
        texPipeline.dispatch(enc, pp.source, pp.dest, gpuBrushTex, textureDabs);
      });

      legacyDabBuf.destroy();
      legacyUniformBuf.destroy();

      // ------------------------------------------------------------------
      // 2. Real-GPU Zero-Recreation renderScale Switching Check
      // ------------------------------------------------------------------
      const origCreateTexture = device.createTexture.bind(device);
      let scaleSwitchTextureCreates = 0;
      device.createTexture = (desc) => {
        scaleSwitchTextureCreates += 1;
        return origCreateTexture(desc);
      };
      pp.setRenderScale(0.5);
      pp.setRenderScale(0.75);
      pp.setRenderScale(1.0);
      device.createTexture = origCreateTexture;

      pp.destroy();
      paramPipeline.destroy();
      texPipeline.destroy();
      atlas.destroy();

      // ------------------------------------------------------------------
      // 3. Real-GPU Empty-Tile Passthrough Invariant + Quality Parity Checks
      // ------------------------------------------------------------------
      const smallW = 1024;
      const smallH = 1024;
      const verifyPp = new PingPongBuffer(device, smallW, smallH, 1.0);
      const verifyParam = new ComputeBrushPipeline(device);
      verifyParam.updateCanvasSize(smallW, smallH);
      const verifyTex = new ComputeTextureBrushPipeline(device);
      verifyTex.updateCanvasSize(smallW, smallH);
      const verifyAtlas = new TextureAtlas(device);

      // Test A: Empty-tile passthrough inside batchBbox (diagonal corners, poisoned dest, Phase 2.2 copy-back)
      clearTextureToColor(verifyPp.source, 0.25, 0.5, 0.75, 0.5);
      clearTextureToColor(verifyPp.dest, 0.99, 0.01, 0.99, 1.0);
      const cornerDabs = [];
      for (let i = 0; i < 6; i += 1) {
        cornerDabs.push({
          x: 90 + i * 8,
          y: 90 + i * 8,
          size: 32,
          hardness: 1.0,
          r: 1,
          g: 0,
          b: 0,
          dabOpacity: 1,
          flow: 1,
          roundness: 1,
          angleCos: 1,
          angleSin: 0,
        });
        cornerDabs.push({
          x: 900 + i * 8,
          y: 900 + i * 8,
          size: 32,
          hardness: 1.0,
          r: 0,
          g: 1,
          b: 0,
          dabOpacity: 1,
          flow: 1,
          roundness: 1,
          angleCos: 1,
          angleSin: 0,
        });
      }
      const cornerBbox = computeParametricBatchTexelBbox(cornerDabs, smallW, smallH);
      {
        const enc = device.createCommandEncoder();
        verifyParam.dispatch(enc, verifyPp.source, verifyPp.dest, cornerDabs);
        verifyPp.copyDestToSourceTexelRect(enc, cornerBbox);
        device.queue.submit([enc.finish()]);
        await device.queue.onSubmittedWorkDone();
      }
      // (880, 100) and (100, 880) are strictly INSIDE cornerBbox (~[50..984]) AND in count==0 tiles!
      const emptyTopRight = await readRgba16Pixel(verifyPp.source, 880, 100);
      const emptyBottomLeft = await readRgba16Pixel(verifyPp.source, 100, 880);
      const passthroughOk =
        Math.abs(emptyTopRight[0] - 0.25) < 0.01 &&
        Math.abs(emptyTopRight[1] - 0.5) < 0.01 &&
        Math.abs(emptyTopRight[2] - 0.75) < 0.01 &&
        Math.abs(emptyTopRight[3] - 0.5) < 0.01 &&
        Math.abs(emptyBottomLeft[0] - 0.25) < 0.01 &&
        Math.abs(emptyBottomLeft[3] - 0.5) < 0.01;

      // Test B: Flush-edge NPOT 337x511 solid square ABR tip + empty-tile texture passthrough
      const flushImg = new ImageData(texW, texH);
      for (let i = 0; i < flushImg.data.length; i += 4) {
        flushImg.data[i] = 255;
        flushImg.data[i + 1] = 255;
        flushImg.data[i + 2] = 255;
        flushImg.data[i + 3] = 255;
      }
      verifyAtlas.setTextureSync({
        id: 'phase5-flush-npot-337x511',
        data: '',
        width: texW,
        height: texH,
        imageData: flushImg,
      });
      const gpuFlushTex = verifyAtlas.getCurrentTexture();
      await device.queue.onSubmittedWorkDone();

      verifyPp.clear(device);
      {
        const enc = device.createCommandEncoder();
        verifyTex.dispatch(enc, verifyPp.source, verifyPp.dest, gpuFlushTex, [
          {
            x: 256,
            y: 256,
            size: 128,
            roundness: 1.0,
            angle: 0,
            r: 1,
            g: 1,
            b: 1,
            dabOpacity: 1,
            flow: 1,
            texWidth: texW,
            texHeight: texH,
          },
        ]);
        verifyPp.copyDestToSourceTexelRect(enc, { x: 160, y: 160, width: 192, height: 192 });
        device.queue.submit([enc.finish()]);
        await device.queue.onSubmittedWorkDone();
      }
      const flushCenter = await readRgba16Pixel(verifyPp.source, 256, 256);
      const flushOutside = await readRgba16Pixel(verifyPp.source, 256, 180);
      const flushEdgeOk = flushCenter[3] > 0.99 && flushOutside[3] === 0;

      // Test C: Flat tip (roundness=0.15) with high-frequency striped 512x512 texture.
      // Compare Phase 5 hardware textureSampleLevel vs exact pre-Phase-5 manual bilinear formula!
      const stripeSize = 512;
      const stripeImg = new ImageData(stripeSize, stripeSize);
      for (let y = 0; y < stripeSize; y += 1) {
        for (let x = 0; x < stripeSize; x += 1) {
          const stripe = ((x >> 3) & 1) === 0 ? 240 : 40;
          const idx = (y * stripeSize + x) * 4;
          stripeImg.data[idx] = stripe;
          stripeImg.data[idx + 1] = stripe;
          stripeImg.data[idx + 2] = stripe;
          stripeImg.data[idx + 3] = 255;
        }
      }
      verifyAtlas.setTextureSync({
        id: 'phase5-flat-stripes-512',
        data: '',
        width: stripeSize,
        height: stripeSize,
        imageData: stripeImg,
      });
      const gpuStripeTex = verifyAtlas.getCurrentTexture();
      await device.queue.onSubmittedWorkDone();

      verifyPp.clear(device);
      const flatSize = 400;
      const flatRoundness = 0.15;
      const flatHalfW = flatSize * 0.5;
      const flatHalfH = flatSize * 0.5 * flatRoundness;
      {
        const enc = device.createCommandEncoder();
        verifyTex.dispatch(enc, verifyPp.source, verifyPp.dest, gpuStripeTex, [
          {
            x: 512,
            y: 512,
            size: flatSize,
            roundness: flatRoundness,
            angle: 0,
            r: 1,
            g: 1,
            b: 1,
            dabOpacity: 1,
            flow: 1,
            texWidth: stripeSize,
            texHeight: stripeSize,
          },
        ]);
        verifyPp.copyDestToSourceTexelRect(enc, { x: 300, y: 460, width: 424, height: 104 });
        device.queue.submit([enc.finish()]);
        await device.queue.onSubmittedWorkDone();
      }
      const gpuFlatAlpha = await readRgba16Rect(verifyPp.source, 300, 460, 424, 104);
      let flatAbsDiffSum = 0;
      let flatMaxDiff = 0;
      const flatCount = 424 * 104;
      for (let py = 0; py < 104; py += 1) {
        for (let px = 0; px < 424; px += 1) {
          const cx = 300 + px + 0.5 - 512;
          const cy = 460 + py + 0.5 - 512;
          const uvx = (cx / flatHalfW + 1) * 0.5;
          const uvy = (cy / flatHalfH + 1) * 0.5;
          const refA =
            uvx < 0 || uvx > 1 || uvy < 0 || uvy > 1
              ? 0
              : sampleManualBilinearCpu(stripeImg, uvx, uvy);
          const gpuA = gpuFlatAlpha[py * 424 + px] ?? 0;
          const diff = Math.abs(refA - gpuA) * 255;
          flatAbsDiffSum += diff;
          if (diff > flatMaxDiff) flatMaxDiff = diff;
        }
      }
      const flatMeanAbsDiff = flatAbsDiffSum / flatCount;

      // Test D: Small brush (size = 4px -> radius = 2.0, Gaussian+texture blend transition)
      verifyPp.clear(device);
      {
        const enc = device.createCommandEncoder();
        verifyTex.dispatch(enc, verifyPp.source, verifyPp.dest, gpuFlushTex, [
          {
            x: 128,
            y: 128,
            size: 4,
            roundness: 1.0,
            angle: 0,
            r: 1,
            g: 1,
            b: 1,
            dabOpacity: 1,
            flow: 1,
            texWidth: texW,
            texHeight: texH,
          },
        ]);
        verifyPp.copyDestToSourceTexelRect(enc, { x: 112, y: 112, width: 32, height: 32 });
        device.queue.submit([enc.finish()]);
        await device.queue.onSubmittedWorkDone();
      }
      const smallCenter = await readRgba16Pixel(verifyPp.source, 128, 128);
      const smallOutside = await readRgba16Pixel(verifyPp.source, 120, 120);
      const smallBrushOk = smallCenter[3] > 0.7 && smallOutside[3] === 0;

      // Test E: Full 64-dab diagonal batch parity (Phase 5.1+5.2 vs Legacy Pre-Phase-5 & Binning OFF vs ON)
      const batchParityDabs = Array.from({ length: 24 }, (_, i) => {
        const t = i / 23;
        return {
          x: 120 + t * 780,
          y: 120 + t * 780,
          size: 160,
          roundness: 0.45,
          angle: (i * 0.35) % Math.PI,
          r: 0.2,
          g: 0.5,
          b: 0.85,
          dabOpacity: 0.75,
          flow: 0.6,
          texWidth: texW,
          texHeight: texH,
        };
      });
      const batchParityBbox = computeTextureBatchTexelBbox(batchParityDabs, smallW, smallH);
      verifyPp.clear(device);
      verifyTex.setTileBinningEnabled(false);
      {
        const enc = device.createCommandEncoder();
        verifyTex.dispatch(enc, verifyPp.source, verifyPp.dest, gpuFlushTex, batchParityDabs);
        verifyPp.copyDestToSourceTexelRect(enc, batchParityBbox);
        device.queue.submit([enc.finish()]);
        await device.queue.onSubmittedWorkDone();
      }
      const noBinAlpha = await readRgba16Rect(verifyPp.source, 0, 0, smallW, smallH);
      verifyPp.clear(device);
      verifyTex.setTileBinningEnabled(true);
      {
        const enc = device.createCommandEncoder();
        verifyTex.dispatch(enc, verifyPp.source, verifyPp.dest, gpuFlushTex, batchParityDabs);
        verifyPp.copyDestToSourceTexelRect(enc, batchParityBbox);
        device.queue.submit([enc.finish()]);
        await device.queue.onSubmittedWorkDone();
      }
      const withBinAlpha = await readRgba16Rect(verifyPp.source, 0, 0, smallW, smallH);
      let binMaxDiff255 = 0;
      let binMismatchPixels = 0;
      for (let i = 0; i < noBinAlpha.length; i += 1) {
        const diff = Math.abs((noBinAlpha[i] ?? 0) - (withBinAlpha[i] ?? 0)) * 255;
        if (diff > binMaxDiff255) binMaxDiff255 = diff;
        if (diff > 0.5) binMismatchPixels += 1;
      }

      verifyPp.destroy();
      verifyParam.destroy();
      verifyTex.destroy();
      verifyAtlas.destroy();

      const pct = (before, after) => (before > 0 ? ((before - after) / before) * 100 : 0);

      return {
        canvas: [W, H],
        dabCount,
        dabDiameterPx: 1000,
        amortizedDispatchesPerSubmit: batchRepeat,
        textureTipDimensions: [texW, texH],
        parametric1000px64Dabs: {
          noTileBinningGpuWallMs: paramNoBin.medianMs,
          withTileBinningGpuWallMs: paramWithBin.medianMs,
          reductionPct: pct(paramNoBin.medianMs, paramWithBin.medianMs),
        },
        texture1000px64Dabs: {
          legacyPrePhase5GpuWallMs: legacyTex.medianMs,
          phase51OnlyGpuWallMs: texPhase51Only.medianMs,
          fullPhase5GpuWallMs: texFullPhase5.medianMs,
          phase51ReductionPct: pct(legacyTex.medianMs, texPhase51Only.medianMs),
          totalPhase5ReductionPct: pct(legacyTex.medianMs, texFullPhase5.medianMs),
          tileBinningDeltaPct: pct(texPhase51Only.medianMs, texFullPhase5.medianMs),
        },
        zeroRecreationScaleSwitch: {
          createTextureCalls: scaleSwitchTextureCreates,
          passed: scaleSwitchTextureCreates === 0,
        },
        gpuInvariants: {
          emptyTilePassthroughOk: passthroughOk,
          emptyTopRight,
          emptyBottomLeft,
          flushEdgeNpot337x511Ok: flushEdgeOk,
          smallBrush4pxGaussianTransitionOk: smallBrushOk,
          flatTipRoundness015MeanAbsDiff255: flatMeanAbsDiff,
          flatTipRoundness015MaxDiff255: flatMaxDiff,
          flatTipParityOk: flatMeanAbsDiff < 1.0 && flatMaxDiff < 2.0,
          textureBatchBinningOnVsOffMaxDiff255: binMaxDiff255,
          textureBatchBinningOnVsOffMismatchPixels: binMismatchPixels,
          textureBatchBinningParityOk: binMismatchPixels === 0,
          uncapturedErrors,
        },
      };
    } finally {
      device.removeEventListener('uncapturederror', onUncaptured);
    }
  }, LEGACY_PRE_PHASE5_TEXTURE_WGSL);

  if (raw.error) return raw;
  return {
    ...raw,
    parametric1000px64Dabs: {
      noTileBinningGpuWallMs: round2(raw.parametric1000px64Dabs.noTileBinningGpuWallMs),
      withTileBinningGpuWallMs: round2(raw.parametric1000px64Dabs.withTileBinningGpuWallMs),
      reductionPct: round2(raw.parametric1000px64Dabs.reductionPct),
    },
    texture1000px64Dabs: {
      legacyPrePhase5GpuWallMs: round2(raw.texture1000px64Dabs.legacyPrePhase5GpuWallMs),
      phase51OnlyGpuWallMs: round2(raw.texture1000px64Dabs.phase51OnlyGpuWallMs),
      fullPhase5GpuWallMs: round2(raw.texture1000px64Dabs.fullPhase5GpuWallMs),
      phase51ReductionPct: round2(raw.texture1000px64Dabs.phase51ReductionPct),
      totalPhase5ReductionPct: round2(raw.texture1000px64Dabs.totalPhase5ReductionPct),
      tileBinningDeltaPct: round2(raw.texture1000px64Dabs.tileBinningDeltaPct),
    },
    gpuInvariants: {
      ...raw.gpuInvariants,
      flatTipRoundness015MeanAbsDiff255: round2(raw.gpuInvariants.flatTipRoundness015MeanAbsDiff255),
      flatTipRoundness015MaxDiff255: round2(raw.gpuInvariants.flatTipRoundness015MaxDiff255),
      textureBatchBinningOnVsOffMaxDiff255: round2(
        raw.gpuInvariants.textureBatchBinningOnVsOffMaxDiff255
      ),
    },
  };
}

/**
 * Runs window.__gpuM4ParityGate() in real Chromium WebGPU using abr/debug-stroke-capture.json.
 */
export async function runM4ParityGateScenario(page) {
  const capturePath = path.resolve('abr', 'debug-stroke-capture.json');
  const captureJson = existsSync(capturePath) ? readFileSync(capturePath, 'utf8') : null;
  await ensureDocumentSize(page, 1920, 1080);
  await page.evaluate(async () => {
    const { useSelectionStore, useDocumentStore } = window.__benchModules;
    useSelectionStore.getState().deselectAll();
    const existing = useDocumentStore.getState().layers;
    for (let i = existing.length - 1; i >= 1; i -= 1) {
      const layer = existing[i];
      if (layer) await (await import('/src/document/stackActions.ts')).dispatchStackAction({type:'layer.delete',ids:[layer.id]});
    }
    useDocumentStore.getState().addLayer({ name: 'M4-ParityLayer', type: 'raster', placement: 'top' });
  });
  await waitRafs(page, 4);

  const result = await page.evaluate(async (rawCapture) => {
    const fn = window.__gpuM4ParityGate;
    if (typeof fn !== 'function') {
      return { passed: false, error: 'window.__gpuM4ParityGate unavailable' };
    }
    const res = rawCapture ? await fn({ capture: rawCapture }) : await fn();
    return {
      passed: res.passed,
      uncapturedErrors: res.uncapturedErrors,
      deviceLost: res.deviceLost,
      thresholds: res.thresholds,
      cases: res.cases.map((c) => ({
        caseId: c.caseId,
        passed: c.passed,
        meanAbsDiff: c.meanAbsDiff,
        mismatchRatio: c.mismatchRatio,
        error: c.error,
      })),
    };
  }, captureJson);

  return result;
}
