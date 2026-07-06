# PSD/ORA Open Raster Payload Refactor

Date: 2026-05-30
Status: Implementation plan

## Problem

Desktop PSD open regressed because desktop was moved to the shared PSD loader that returns per-layer PNG bytes. That fixed blank layers, but it reintroduced this slow path:

```text
PSD layer RGBA -> PNG encode -> IPC/worker transfer -> PNG decode -> canvas
```

This contradicts the earlier desktop optimization that used raw RGBA + LZ4 and avoids PNG encode/decode during open.

## Design Goal

File formats are import/export boundaries only. After opening a document, every raster layer must enter Sutu as the same in-memory transport:

```text
raw_rgba_lz4 payload + dimensions + placement
```

No PSD/ORA open path should encode layer pixels as PNG. PNG remains only for save/export or legacy compatibility while old workspace code is migrated.

## Core Contract

Add a first-class raster payload to `LayerDataCore` / `LayerDataV2`:

```ts
LayerRasterPayload {
  rgbaBytes: Uint8Array | number[] | ArrayBuffer
  rgbaWidth: number
  rgbaHeight: number
  rgbaCodec: 'raw_rgba_lz4'
  offsetX: number
  offsetY: number
}
```

Rust shape uses snake_case and serializes camelCase.

Existing `layerPngBytes` is not used for PSD/ORA open. It can temporarily remain for save/workspace compatibility, but new PSD/ORA loaders must leave it empty.

## Format Rules

### PSD open

```text
psd::Psd::from_bytes
-> psd_layer.rgba()
-> build cropped/placed layer image
-> lz4_flex::compress_prepend_size(raw RGBA)
-> LayerRasterPayloadCore
```

### ORA open

```text
read layer PNG entry from ORA zip
-> decode PNG once to RGBA
-> lz4_flex::compress_prepend_size(raw RGBA)
-> LayerRasterPayloadCore
```

ORA is PNG on disk, but Sutu runtime still receives RGBA LZ4.

### Save

Save paths encode from the runtime/project snapshot to target file format. Encoding PNG/PSD data belongs here, not in open.

## Frontend Loader

`loadProjectDataIntoDocument` maps each layer to a single raster payload load item. Canvas loader main path:

```text
LZ4 decompress -> ImageData -> draw at offset -> mark dirty -> composite
```

PNG/base64 branches should not be used by PSD/ORA open. They can remain only where unrelated legacy save/workspace tests still require them during this migration.

## Benchmark

Backend benchmark must record at least:

- `fileReadMs`
- `formatParseMs`
- `layerDecodeMs`
- `rasterEncodeMs` (LZ4 compression)
- `totalMs`
- `layerCount`
- `rasterPayloadBytes`
- `rasterRawBytes`

Frontend benchmark via existing `report_benchmark` phases:

- `ipc_transfer`
- `decompress`
- `render`
- `thumbnail`
- `composite`

## Acceptance

1. Desktop PSD opens `C:\Users\LiuYang\Desktop\260530.psd` with non-empty visible layers.
2. Desktop ORA path returns raster payloads and opens through the same frontend loader.
3. Web/WASM PSD and ORA roundtrip/open tests use raster payloads.
4. No PSD/ORA open test depends on `layerPngBytes`.
5. Verification commands pass:
   - targeted Rust core format tests
   - targeted frontend canvas/file format tests
   - `code-change-verification --profile standard`
