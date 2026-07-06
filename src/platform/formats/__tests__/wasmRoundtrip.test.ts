// @vitest-environment node

import { beforeAll, describe, expect, it } from 'vitest';
import {
  detect_project_format,
  load_project_core_from_bytes,
  save_project_core_to_bytes,
} from '@/wasm/sutu-formats-wasm/pkg/sutu_formats_wasm';
import type { ProjectDataV2 } from '@/platform/formats/types';
import { toUint8Array } from '@/platform/formats/types';
import { ensureFormatsWasmInitialized, readRepoFile } from './formatsNodeTestUtils';

let sourcePngBytes: Uint8Array;

beforeAll(async () => {
  await ensureFormatsWasmInitialized();
  sourcePngBytes = await readRepoFile(['public', 'icon.png']);
});

function createProject(): ProjectDataV2 {
  return {
    width: 256,
    height: 256,
    dpi: 72,
    layers: [
      {
        id: 'layer_bottom',
        name: 'Background',
        type: 'raster',
        visible: true,
        locked: false,
        opacity: 1,
        blendMode: 'normal',
        isBackground: true,
        offsetX: 0,
        offsetY: 0,
        layerPngBytes: Uint8Array.from(sourcePngBytes),
      },
      {
        id: 'layer_top',
        name: 'Ink',
        type: 'raster',
        visible: true,
        locked: false,
        opacity: 0.5,
        blendMode: 'multiply',
        isBackground: false,
        offsetX: 12,
        offsetY: -8,
        layerPngBytes: Uint8Array.from(sourcePngBytes),
      },
    ],
    flattenedPngBytes: Uint8Array.from(sourcePngBytes),
    thumbnailPngBytes: Uint8Array.from(sourcePngBytes),
  };
}

function assertEquivalent(actual: ProjectDataV2, expected: ProjectDataV2): void {
  expect(actual.width).toBe(expected.width);
  expect(actual.height).toBe(expected.height);
  expect(actual.dpi).toBe(72);
  expect(actual.layers).toHaveLength(expected.layers.length);

  const actualLayersByName = new Map(actual.layers.map((layer) => [layer.name, layer]));
  expected.layers.forEach((expectedLayer) => {
    const actualLayer = actualLayersByName.get(expectedLayer.name);
    expect(actualLayer).toBeDefined();
    expect(actualLayer).toMatchObject({
      name: expectedLayer.name,
      type: expectedLayer.type,
      visible: expectedLayer.visible,
      locked: expectedLayer.locked,
      blendMode: expectedLayer.blendMode,
    });
    expect(actualLayer?.opacity).toBeCloseTo(expectedLayer.opacity, 2);
    expect(actualLayer?.layerPngBytes).toBeUndefined();
    expect(actualLayer?.rasterPayload).toMatchObject({
      rgbaCodec: 'raw_rgba_lz4',
    });
    expect(toUint8Array(actualLayer?.rasterPayload?.rgbaBytes)?.length).toBeGreaterThan(0);
  });

  if (actual.flattenedPngBytes) {
    expect(toUint8Array(actual.flattenedPngBytes)?.length).toBeGreaterThan(0);
  }
  if (actual.thumbnailPngBytes) {
    expect(toUint8Array(actual.thumbnailPngBytes)?.length).toBeGreaterThan(0);
  }
}

describe('formats wasm bridge', () => {
  it.each(['ora', 'psd'] as const)('roundtrips %s project bytes through wasm', (format) => {
    const project = createProject();

    const bytes = save_project_core_to_bytes(format, project);
    expect(bytes).toBeInstanceOf(Uint8Array);

    const loaded = load_project_core_from_bytes(bytes, `sample.${format}`) as ProjectDataV2;

    assertEquivalent(loaded, project);
  });

  it('detects psd bytes without a file name hint', () => {
    const project = createProject();
    const bytes = save_project_core_to_bytes('psd', project);

    expect(detect_project_format(bytes, null)).toBe('psd');
  });
});
