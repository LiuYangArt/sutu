import type { GpuLayerStore, TileCoord, TileHandle } from './GpuLayerStore';
import type { GpuStrokeHistoryStore, GpuStrokeHistoryApplyPayload } from './GpuStrokeHistoryStore';
import type { SelectionMaskGpu } from './SelectionMaskGpu';
import { getCompactSelectionMaskFromImageData } from '@/stores/compactSelectionMask';

export interface ClearRequest {
  layerId: string;
  entryId: string;
  history: GpuStrokeHistoryStore;
  mask: ImageData;
  revision: number;
  region: { x: number; y: number; width: number; height: number };
  coords: TileCoord[];
  pending?: ReadonlySet<string>;
  valid: () => boolean;
  track: (coords: TileCoord[]) => void;
  publish: () => void;
  published: () => boolean;
}

interface Context {
  device: GPUDevice;
  store: GpuLayerStore;
  size: number;
  width: number;
  height: number;
  mask: SelectionMaskGpu;
  white: GPUTextureView;
  pipeline: GPURenderPipeline;
  layout: GPUBindGroupLayout;
  restore: (coord: TileCoord) => TileHandle | null;
  rollback: (payload: GpuStrokeHistoryApplyPayload) => TileCoord[];
  invalidate: (coords: TileCoord[]) => void;
}

const bindings = new WeakMap<
  ImageData,
  {
    owner: SelectionMaskGpu;
    revision: number;
    generation: number;
    alpha: Uint8Array;
    bounds: string;
  }
>();

function sameBytes(a: Uint8Array, b: Uint8Array) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function bind(ctx: Context, req: ClearRequest) {
  const { mask: source, revision, region: r } = req;
  const mask = ctx.mask;
  const compact = getCompactSelectionMaskFromImageData(source);
  const full = compact?.isFullCanvasSolid;
  if (source.width !== ctx.width || source.height !== ctx.height) return null;
  if (
    full &&
    (r.x || r.y || r.width !== ctx.width || r.height !== ctx.height || compact.alpha.length)
  )
    return null;
  if (!full && Math.max(r.width, r.height) > ctx.device.limits.maxTextureDimension2D) return null;
  const bounds = [r.x, r.y, r.width, r.height].join(',');
  const prev = bindings.get(source);
  const alpha = compact?.alpha;
  const cached =
    alpha &&
    prev?.owner === mask &&
    prev.bounds === bounds &&
    prev.revision === revision &&
    prev.generation === mask.getGeneration() &&
    prev.alpha.length === alpha.length &&
    sameBytes(prev.alpha, alpha);
  if (!cached) {
    // The source alpha is authoritative even if a preview supplied a different R8 upload.
    mask.update(
      source,
      { left: r.x, top: r.y, right: r.x + r.width, bottom: r.y + r.height },
      null,
      { flushQueue: false }
    );
    if (alpha)
      bindings.set(source, {
        owner: mask,
        revision,
        generation: mask.getGeneration(),
        alpha: alpha.slice(),
        bounds,
      });
  }
  const b = mask.getMaskBindingInfo();
  if (
    full
      ? b.mode !== 0
      : b.mode !== 1 ||
        !b.view ||
        b.originX !== r.x ||
        b.originY !== r.y ||
        b.width !== r.width ||
        b.height !== r.height ||
        b.texWidth !== r.width ||
        b.texHeight !== r.height
  )
    return null;
  return { ...b, uploadBytes: cached || full ? 0 : Math.ceil(r.width / 256) * 256 * r.height };
}

export function commitSelectionClear(ctx: Context, req: ClearRequest) {
  const { device, store, size } = ctx;
  const { history, layerId: id, entryId: key } = req;
  const candidates = new Map(req.coords.map((c) => [c.x + ',' + c.y, c]));
  for (const pending of req.pending ?? []) {
    const [x, y] = pending.split(',').map(Number);
    if (x === undefined || y === undefined || !store.getTile(id, { x, y }))
      throw new Error('Missing pending GPU tile ' + id + ':' + pending);
  }
  const coords = [...candidates.values()].filter(
    (c) => store.getTile(id, c) || store.isTileEvictedClean(id, c)
  );
  if (!coords.length) return 'empty';
  const expectedBytes = coords.length * history.getBytesPerTileSnapshot() * 2;
  if (expectedBytes > history.getBudgetBytes()) return 'oversize';
  if (expectedBytes + history.getUsedBytes() > history.getBudgetBytes()) return 'budget';
  const binding = bind(ctx, req);
  if (!binding) return 'mask';
  const generation = ctx.mask.getGeneration();
  const pinned: TileCoord[] = [];
  let scratch: GPUTexture | undefined;
  let buffer: GPUBuffer | undefined;
  let submitted = false;
  let active = false;
  try {
    const tiles: TileHandle[] = [];
    for (const coord of coords) {
      const tile = store.getTile(id, coord) ?? ctx.restore(coord);
      if (!tile) return 'residency';
      if (!store.isTilePinned(id, coord)) {
        store.setTilePinned(id, coord, true);
        pinned.push(coord);
      }
      tiles.push(tile);
    }
    if (history.beginStroke(key, id, { expectedBytes }) !== 'gpu') return 'history';
    active = true;
    const encoder = device.createCommandEncoder({ label: 'Clear selection' });
    scratch = device.createTexture({
      size: [size, size],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const view = scratch.createView();
    const stride =
      Math.ceil(48 / device.limits.minUniformBufferOffsetAlignment) *
      device.limits.minUniformBufferOffsetAlignment;
    buffer = device.createBuffer({
      size: stride * coords.length,
      usage: GPUBufferUsage.UNIFORM,
      mappedAtCreation: true,
    });
    const uniforms = new Uint32Array(buffer.getMappedRange());
    coords.forEach(({ x, y }, i) =>
      uniforms.set(
        [
          ctx.width,
          ctx.height,
          x * size,
          y * size,
          0,
          0,
          0,
          0,
          binding.originX,
          binding.originY,
          binding.mode,
          0,
        ],
        (i * stride) / 4
      )
    );
    buffer.unmap();
    for (const [i, tile] of tiles.entries()) {
      const { coord, texture } = tile;
      if (!history.captureBeforeTile(key, encoder, id, coord, texture))
        throw new Error('Clear Before capture failed');
      const group = device.createBindGroup({
        layout: ctx.layout,
        entries: [
          { binding: 0, resource: { buffer, size: 48 } },
          { binding: 1, resource: tile.view },
          { binding: 2, resource: binding.view ?? ctx.white },
        ],
      });
      // The fragment covers the whole tile and returns dst outside the mask.
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }],
      });
      pass.setPipeline(ctx.pipeline);
      pass.setBindGroup(0, group, [i * stride]);
      pass.draw(6);
      pass.end();
      encoder.copyTextureToTexture({ texture: scratch }, { texture }, [size, size]);
      if (!history.captureAfterTile(key, encoder, id, coord, texture))
        throw new Error('Clear After capture failed');
    }
    const commands = encoder.finish();
    if (
      !req.valid() ||
      generation !== ctx.mask.getGeneration() ||
      tiles.some((t) => store.getTile(id, t.coord)?.texture !== t.texture)
    )
      throw new Error('Stale clear target');
    device.queue.submit([commands]);
    submitted = true;
    req.track(coords);
    history.finalizeStroke(key);
    try {
      req.publish();
    } catch (error) {
      if (!req.published()) throw error;
      // A subscriber failed after Zustand committed. Preserve the edit and finish presentation.
      console.error('[Selection] GPU clear history subscriber failed', key, error);
    }
    if (!req.published()) throw new Error('Clear history missing after publication');
    ctx.invalidate(coords);
    return { coords, expectedBytes, uploadBytes: binding.uploadBytes };
  } catch (error) {
    if (submitted) {
      if (req.published()) throw error;
      const undo = history.applyActiveStroke(key, 'undo') ?? history.apply(key, 'undo');
      if (
        !undo ||
        undo.tiles.length !== coords.length ||
        ctx.rollback(undo).length !== coords.length
      )
        throw new Error(
          'Unable to restore committed selection clear ' + key + ': ' + String(error)
        );
      req.track(coords);
    }
    if (active) history.discardStroke(key);
    throw error;
  } finally {
    if (!submitted) store.setTilesPinned(id, pinned, false);
    scratch?.destroy();
    buffer?.destroy();
  }
}
