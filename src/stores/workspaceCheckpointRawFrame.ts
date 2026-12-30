import { toUint8Array, type ProjectDataV2, type ProjectFormat } from '@/platform/formats/types';
import type {
  WorkspaceCheckpointReason,
  WorkspaceCheckpointSaveRequest,
  WorkspaceRecoveryPayload,
} from '@/platform/workspace/types';

export const WORKSPACE_CHECKPOINT_RAW_MAGIC_BYTES = Uint8Array.from([0x53, 0x55, 0x57, 0x43]); // "SUWC"
export const WORKSPACE_CHECKPOINT_RAW_VERSION = 1;
export const WORKSPACE_CHECKPOINT_RAW_PREFIX_LEN = 12;
export const PNG_SIGNATURE_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export interface WorkspaceRawBlobDescriptor {
  offset: number;
  byteLength: number;
}

export interface WorkspaceRawLayerBlobDescriptor extends WorkspaceRawBlobDescriptor {
  layerId: string;
}

export interface WorkspaceCheckpointRawHeader {
  reason: WorkspaceCheckpointReason;
  sourceFilePath: string | null;
  sourceFormatHint: ProjectFormat | null;
  clearRecoverable: boolean;
  keepAutosaveCount?: number;
  project: ProjectDataV2;
  layerBlobs: WorkspaceRawLayerBlobDescriptor[];
  thumbnailBlob?: WorkspaceRawBlobDescriptor | null;
  flattenedBlob?: WorkspaceRawBlobDescriptor | null;
}

type WorkspaceRecoveryHeader = WorkspaceRecoveryPayload &
  Pick<WorkspaceCheckpointRawHeader, 'layerBlobs' | 'thumbnailBlob' | 'flattenedBlob'>;

// The desktop load commands return null for a missing checkpoint. Otherwise
// only decode the SUWC header as text, keeping each PNG as a view into the body.
export function readWorkspaceRecoveryFrame(
  response: ArrayBuffer | null
): WorkspaceRecoveryPayload | null {
  if (response === null) return null;
  const bytes = new Uint8Array(response);
  if (
    bytes.length < WORKSPACE_CHECKPOINT_RAW_PREFIX_LEN ||
    !WORKSPACE_CHECKPOINT_RAW_MAGIC_BYTES.every((value, i) => bytes[i] === value)
  ) {
    throw new Error('[workspaceRawFrame] Invalid recovery prefix');
  }
  const view = new DataView(response);
  if (view.getUint32(4, true) !== WORKSPACE_CHECKPOINT_RAW_VERSION) {
    throw new Error('[workspaceRawFrame] Unsupported recovery version');
  }
  const start = WORKSPACE_CHECKPOINT_RAW_PREFIX_LEN;
  const blobStart = start + view.getUint32(8, true);
  if (blobStart > bytes.length) throw new Error('[workspaceRawFrame] Truncated recovery header');
  const { layerBlobs, thumbnailBlob, flattenedBlob, ...payload } = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start, blobStart))
  ) as WorkspaceRecoveryHeader;
  if (
    !payload.checkpointId ||
    !Array.isArray(payload.project?.layers) ||
    !Array.isArray(layerBlobs)
  ) {
    throw new Error('[workspaceRawFrame] Invalid recovery metadata');
  }
  let cursor = 0;
  function take(blob: WorkspaceRawBlobDescriptor, label: string): Uint8Array {
    if (blob.offset !== cursor || !Number.isSafeInteger(blob.byteLength) || blob.byteLength <= 0) {
      throw new Error(`[workspaceRawFrame] Invalid recovery range for ${label}`);
    }
    const end = checkedAdd(cursor, blob.byteLength, label);
    if (end > bytes.length - blobStart) {
      throw new Error(`[workspaceRawFrame] Truncated recovery PNG for ${label}`);
    }
    const png = bytes.subarray(blobStart + cursor, blobStart + end);
    cursor = end;
    return assertValidPngBytes(png, label);
  }
  const { project } = payload;
  let index = 0;
  for (const layer of project.layers) {
    if (layer.type !== 'raster') continue;
    const blob = layerBlobs[index++];
    if (!blob || blob.layerId !== layer.id) {
      throw new Error(`[workspaceRawFrame] Missing or mismatched PNG for layer ${layer.id}`);
    }
    layer.layerPngBytes = take(blob, layer.id);
  }
  if (thumbnailBlob) project.thumbnailPngBytes = take(thumbnailBlob, 'thumbnail');
  if (flattenedBlob) project.flattenedPngBytes = take(flattenedBlob, 'flattened image');
  if (index !== layerBlobs.length || blobStart + cursor !== bytes.length) {
    throw new Error('[workspaceRawFrame] Unexpected recovery data');
  }
  return payload;
}

interface PreparedPngBlob {
  bytes: Uint8Array;
  offset: number;
  byteLength: number;
}

function checkedAdd(left: number, right: number, label: string): number {
  const value = left + right;
  if (!Number.isSafeInteger(value)) {
    throw new Error(`[workspaceRawFrame] ${label} length overflow`);
  }
  return value;
}

function writeU32Le(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
}

export function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE_BYTES.byteLength) {
    return false;
  }
  for (let i = 0; i < PNG_SIGNATURE_BYTES.byteLength; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE_BYTES[i]) {
      return false;
    }
  }
  return true;
}

function assertValidPngBytes(bytes: Uint8Array | undefined, label: string): Uint8Array {
  if (!bytes || bytes.byteLength === 0) {
    throw new Error(`[workspaceRawFrame] Missing PNG bytes for ${label}`);
  }
  if (!hasPngSignature(bytes)) {
    throw new Error(`[workspaceRawFrame] Invalid PNG signature for ${label}`);
  }
  return bytes;
}

function stripInlineProjectBlobs(project: ProjectDataV2): ProjectDataV2 {
  return {
    width: project.width,
    height: project.height,
    dpi: project.dpi,
    metadata: project.metadata,
    layers: project.layers.map((layer) => ({
      id: layer.id,
      name: layer.name,
      type: layer.type,
      visible: layer.visible,
      locked: layer.locked,
      opacity: layer.opacity,
      blendMode: layer.blendMode,
      isBackground: layer.isBackground,
      offsetX: layer.offsetX,
      offsetY: layer.offsetY,
    })),
    benchmark: project.benchmark,
  };
}

export function buildWorkspaceCheckpointRawFrame(
  request: WorkspaceCheckpointSaveRequest
): Uint8Array {
  let blobOffset = 0;
  const preparedBlobs: PreparedPngBlob[] = [];
  const layerBlobs: WorkspaceRawLayerBlobDescriptor[] = [];

  for (const layer of request.project.layers) {
    if (layer.type !== 'raster') {
      if (layer.layerPngBytes !== undefined) {
        throw new Error(
          `[workspaceRawFrame] Non-raster layer ${layer.id} (${layer.type}) must not carry PNG bytes`
        );
      }
      continue;
    }

    const bytes = assertValidPngBytes(
      toUint8Array(layer.layerPngBytes),
      `raster layer ${layer.id}`
    );
    layerBlobs.push({
      layerId: layer.id,
      offset: blobOffset,
      byteLength: bytes.byteLength,
    });
    preparedBlobs.push({ bytes, offset: blobOffset, byteLength: bytes.byteLength });
    blobOffset = checkedAdd(blobOffset, bytes.byteLength, 'blob area');
  }

  let thumbnailBlob: WorkspaceRawBlobDescriptor | null = null;
  if (request.project.thumbnailPngBytes !== undefined) {
    const bytes = assertValidPngBytes(toUint8Array(request.project.thumbnailPngBytes), 'thumbnail');
    thumbnailBlob = { offset: blobOffset, byteLength: bytes.byteLength };
    preparedBlobs.push({ bytes, offset: blobOffset, byteLength: bytes.byteLength });
    blobOffset = checkedAdd(blobOffset, bytes.byteLength, 'blob area');
  }

  let flattenedBlob: WorkspaceRawBlobDescriptor | null = null;
  if (request.project.flattenedPngBytes !== undefined) {
    const bytes = assertValidPngBytes(
      toUint8Array(request.project.flattenedPngBytes),
      'flattened image'
    );
    flattenedBlob = { offset: blobOffset, byteLength: bytes.byteLength };
    preparedBlobs.push({ bytes, offset: blobOffset, byteLength: bytes.byteLength });
    blobOffset = checkedAdd(blobOffset, bytes.byteLength, 'blob area');
  }

  const header: WorkspaceCheckpointRawHeader = {
    reason: request.reason,
    sourceFilePath: request.sourceFilePath,
    sourceFormatHint: request.sourceFormatHint,
    clearRecoverable: request.clearRecoverable === true,
    keepAutosaveCount: request.keepAutosaveCount,
    project: stripInlineProjectBlobs(request.project),
    layerBlobs,
    thumbnailBlob,
    flattenedBlob,
  };

  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  if (headerBytes.byteLength > 0xffffffff) {
    throw new Error('[workspaceRawFrame] Header length exceeds u32 limit');
  }

  const frameLength = checkedAdd(
    checkedAdd(WORKSPACE_CHECKPOINT_RAW_PREFIX_LEN, headerBytes.byteLength, 'frame'),
    blobOffset,
    'frame'
  );
  const frame = new Uint8Array(frameLength);
  frame.set(WORKSPACE_CHECKPOINT_RAW_MAGIC_BYTES, 0);
  writeU32Le(frame, 4, WORKSPACE_CHECKPOINT_RAW_VERSION);
  writeU32Le(frame, 8, headerBytes.byteLength);
  frame.set(headerBytes, WORKSPACE_CHECKPOINT_RAW_PREFIX_LEN);

  const blobStart = WORKSPACE_CHECKPOINT_RAW_PREFIX_LEN + headerBytes.byteLength;
  for (const blob of preparedBlobs) {
    frame.set(blob.bytes, blobStart + blob.offset);
  }
  return frame;
}
