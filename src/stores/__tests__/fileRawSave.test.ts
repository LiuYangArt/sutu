import { decompressLz4PrependSize } from '@/utils/lz4';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/platform/adapter', () => ({
  invoke: vi.fn(),
}));
import type { ProjectDataV2 } from '@/platform/formats/types';
import { buildRawSaveFrame, type RawSaveFrameHeaderForTest } from '../fileRawSave';

const PREFIX_LEN = 12;

function sampleProject(): ProjectDataV2 {
  return {
    width: 2,
    height: 2,
    dpi: 72,
    layers: [
      {
        id: 'layer-a',
        name: 'Layer A',
        type: 'raster',
        visible: true,
        locked: false,
        opacity: 1,
        blendMode: 'normal',
        isBackground: false,
        offsetX: 0,
        offsetY: 0,
        layerPngBytes: [99],
      },
      {
        id: 'layer-b',
        name: 'Layer B',
        type: 'raster',
        visible: true,
        locked: false,
        opacity: 0.5,
        blendMode: 'multiply',
        isBackground: false,
        offsetX: 0,
        offsetY: 0,
        rasterPayload: {
          rgbaBytes: [1, 2, 3, 4],
          rgbaWidth: 1,
          rgbaHeight: 1,
          rgbaCodec: 'raw_rgba_lz4',
          offsetX: 0,
          offsetY: 0,
        },
      },
    ],
    flattenedPngBytes: [7, 8, 9],
    legacyFlattenedImageBase64: 'legacy-flattened',
  };
}

function readU32Le(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function decodeFrame(frame: Uint8Array): { header: RawSaveFrameHeaderForTest; blobs: Uint8Array } {
  expect(Array.from(frame.slice(0, 4))).toEqual([0x53, 0x55, 0x54, 0x42]);
  expect(readU32Le(frame, 4)).toBe(1);
  const headerLen = readU32Le(frame, 8);
  const headerBytes = frame.slice(PREFIX_LEN, PREFIX_LEN + headerLen);
  const header = JSON.parse(new TextDecoder().decode(headerBytes)) as RawSaveFrameHeaderForTest;
  return { header, blobs: frame.slice(PREFIX_LEN + headerLen) };
}

describe('buildRawSaveFrame', () => {
  it('packs header and raw blobs with expected offsets', () => {
    const layerA = new Uint8ClampedArray(Array.from({ length: 16 }, (_, index) => index));
    const layerB = new Uint8ClampedArray(Array.from({ length: 16 }, (_, index) => index + 20));
    const flattened = new Uint8ClampedArray(Array.from({ length: 16 }, (_, index) => index + 40));

    const frame = buildRawSaveFrame({
      path: 'C:/work/raw.psd',
      format: 'psd',
      workspaceCheckpoint: {
        reason: 'manual-save-sync',
        sourceFilePath: 'C:/work/raw.psd',
        sourceFormatHint: 'psd',
        clearRecoverable: true,
        keepAutosaveCount: 3,
      },
      project: sampleProject(),
      layerImages: [
        { layerId: 'layer-a', imageData: { data: layerA, width: 2, height: 2 } },
        { layerId: 'layer-b', imageData: { data: layerB, width: 2, height: 2 } },
      ],
      flattenedImageData: { data: flattened, width: 2, height: 2 },
    });

    const { header, blobs } = decodeFrame(frame);
    expect(header).toMatchObject({ path: 'C:/work/raw.psd', format: 'psd' });
    expect(header.workspaceCheckpoint).toMatchObject({ reason: 'manual-save-sync' });
    expect(header.layerBlobs).toEqual([
      { layerId: 'layer-a', width: 2, height: 2, offset: 0, byteLength: 16, codec: 'raw_rgba' },
      { layerId: 'layer-b', width: 2, height: 2, offset: 16, byteLength: 16, codec: 'raw_rgba' },
    ]);
    expect(header.flattenedBlob).toEqual({
      width: 2,
      height: 2,
      offset: 32,
      byteLength: 16,
      codec: 'raw_rgba',
    });
    expect(header.project.layers[0]?.layerPngBytes).toBeUndefined();
    expect(header.project.layers[1]?.rasterPayload).toBeUndefined();
    expect(header.project.flattenedPngBytes).toBeUndefined();
    expect(header.project.legacyFlattenedImageBase64).toBeUndefined();
    expect(Array.from(blobs.slice(0, 16))).toEqual(Array.from(layerA));
    expect(Array.from(blobs.slice(16, 32))).toEqual(Array.from(layerB));
    expect(Array.from(blobs.slice(32, 48))).toEqual(Array.from(flattened));
  });

  it('marks compressed blobs as raw_rgba_lz4 when compression is smaller', () => {
    const layerA = new Uint8ClampedArray(64).fill(7);
    const layerB = new Uint8ClampedArray(64).fill(9);

    const frame = buildRawSaveFrame(
      {
        path: 'C:/work/raw.psd',
        format: 'psd',
        workspaceCheckpoint: null,
        project: sampleProject(),
        layerImages: [
          { layerId: 'layer-a', imageData: { data: layerA, width: 4, height: 4 } },
          { layerId: 'layer-b', imageData: { data: layerB, width: 4, height: 4 } },
        ],
        flattenedImageData: null,
      },
      { compress: true }
    );

    const { header, blobs } = decodeFrame(frame);
    expect(header.layerBlobs[0]).toMatchObject({ codec: 'raw_rgba_lz4', offset: 0 });
    expect(header.layerBlobs[1]?.codec).toBe('raw_rgba_lz4');
    const firstBlob = header.layerBlobs[0]!;
    const compressed = blobs.slice(firstBlob.offset, firstBlob.offset + firstBlob.byteLength);
    expect(Array.from(decompressLz4PrependSize(compressed))).toEqual(Array.from(layerA));
  });

  it('falls back to raw_rgba when compressed blobs are not smaller', () => {
    const layerA = new Uint8ClampedArray(Array.from({ length: 16 }, (_, index) => index));

    const frame = buildRawSaveFrame(
      {
        path: 'C:/work/raw.psd',
        format: 'psd',
        workspaceCheckpoint: null,
        project: sampleProject(),
        layerImages: [{ layerId: 'layer-a', imageData: { data: layerA, width: 2, height: 2 } }],
        flattenedImageData: null,
      },
      { compress: true }
    );

    const { header, blobs } = decodeFrame(frame);
    expect(header.layerBlobs).toEqual([
      { layerId: 'layer-a', width: 2, height: 2, offset: 0, byteLength: 16, codec: 'raw_rgba' },
    ]);
    expect(Array.from(blobs)).toEqual(Array.from(layerA));
  });

  it('rejects image data whose byte length does not match RGBA dimensions', () => {
    expect(() =>
      buildRawSaveFrame({
        path: 'C:/work/raw.psd',
        format: 'psd',
        workspaceCheckpoint: null,
        project: sampleProject(),
        layerImages: [
          {
            layerId: 'layer-a',
            imageData: { data: new Uint8ClampedArray(3), width: 1, height: 1 },
          },
        ],
        flattenedImageData: null,
      })
    ).toThrow(/byte length/);
  });
});
