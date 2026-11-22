import { describe, expect, it } from 'vitest';
import type { LayerDataV2, ProjectDataV2 } from '@/platform/formats/types';
import {
  SnapshotContentError,
  classifyRasterLayer,
  normalizeSnapshot,
  toIpcProjectData,
  toProjectData,
} from '@/artboard/content/snapshotCodec';

function layer(overrides: Partial<LayerDataV2> = {}): LayerDataV2 {
  return {
    id: 'layer-1',
    name: 'Layer 1',
    type: 'raster',
    visible: true,
    locked: false,
    opacity: 1,
    blendMode: 'normal',
    offsetX: 0,
    offsetY: 0,
    layerPngBytes: [1, 2, 3],
    ...overrides,
  };
}

function project(layers: LayerDataV2[]): ProjectDataV2 {
  return {
    width: 64,
    height: 32,
    dpi: 72,
    metadata: { documentKind: 'canvas' },
    layers,
    thumbnailPngBytes: [7, 8],
    flattenedPngBytes: new Uint8Array([9]),
  };
}

describe('snapshotCodec', () => {
  it('converts legacy number[] bytes into Uint8Array', () => {
    const snapshot = normalizeSnapshot(project([layer()]), 'stored');

    expect(snapshot.layers[0]?.layerPngBytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(snapshot.layers[0]?.layerPngBytes ?? [])).toEqual([1, 2, 3]);
    expect(snapshot.thumbnailPngBytes).toBeInstanceOf(Uint8Array);
    expect(snapshot.layers[0]?.rasterContent).toBe('bytes');
  });

  it('takes over Uint8Array bytes without copying', () => {
    const bytes = new Uint8Array([4, 5]);
    const snapshot = normalizeSnapshot(project([layer({ layerPngBytes: bytes })]), 'capture');
    expect(snapshot.layers[0]?.layerPngBytes).toBe(bytes);
  });

  it('classifies raster layers as bytes, empty or failed by source', () => {
    expect(classifyRasterLayer(layer(), 'capture')).toBe('bytes');
    expect(classifyRasterLayer(layer({ layerPngBytes: undefined }), 'stored')).toBe('empty');
    expect(classifyRasterLayer(layer({ layerPngBytes: [] }), 'stored')).toBe('empty');
    expect(classifyRasterLayer(layer({ layerPngBytes: undefined }), 'capture')).toBe('failed');
    expect(
      classifyRasterLayer(
        layer({ layerPngBytes: undefined, legacyImageDataBase64: 'AA==' }),
        'capture'
      )
    ).toBe('bytes');
    expect(
      classifyRasterLayer(layer({ type: 'group', layerPngBytes: undefined }), 'capture')
    ).toBeNull();
  });

  it('marks stored layers without bytes as explicitly empty', () => {
    const snapshot = normalizeSnapshot(project([layer({ layerPngBytes: undefined })]), 'stored');
    expect(snapshot.layers[0]?.rasterContent).toBe('empty');
    expect(snapshot.layers[0]?.layerPngBytes).toBeUndefined();
  });

  it('rejects captured snapshots with unreadable raster layers', () => {
    const raw = project([layer(), layer({ id: 'layer-2', layerPngBytes: undefined })]);
    let caught: unknown = null;
    try {
      normalizeSnapshot(raw, 'capture');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SnapshotContentError);
    expect((caught as SnapshotContentError).failedLayerIds).toEqual(['layer-2']);
  });

  it('freezes plain objects in dev builds', () => {
    const snapshot = normalizeSnapshot(project([layer()]), 'stored');
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.layers)).toBe(true);
    expect(Object.isFrozen(snapshot.layers[0])).toBe(true);
  });

  it('converts to number[] for IPC and back without losing bytes', () => {
    const snapshot = normalizeSnapshot(
      project([
        layer(),
        layer({ id: 'layer-2', layerPngBytes: undefined }),
        layer({ id: 'group', type: 'group', layerPngBytes: undefined }),
      ]),
      'stored'
    );
    const ipc = toIpcProjectData(snapshot);
    expect(Array.isArray(ipc.layers[0]?.layerPngBytes)).toBe(true);
    expect(ipc.layers[0]?.layerPngBytes).toEqual([1, 2, 3]);
    expect(ipc.layers[1]?.layerPngBytes).toBeUndefined();
    expect(ipc.thumbnailPngBytes).toEqual([7, 8]);
    expect(ipc.flattenedPngBytes).toEqual([9]);

    const roundtrip = normalizeSnapshot(JSON.parse(JSON.stringify(ipc)) as ProjectDataV2, 'stored');
    expect(toIpcProjectData(roundtrip)).toEqual(ipc);
  });

  it('exposes snapshots as project data without copying bytes', () => {
    const snapshot = normalizeSnapshot(project([layer()]), 'stored');
    const projectData = toProjectData(snapshot);
    expect(projectData.layers[0]?.layerPngBytes).toBe(snapshot.layers[0]?.layerPngBytes);
    expect(projectData.thumbnailPngBytes).toBe(snapshot.thumbnailPngBytes);
  });
});
