import type { ProjectDataV2 } from '@/platform/formats/types';
import type {
  ArtboardDocumentV1,
  ArtboardItemDocumentSize,
  ArtboardItemTransform,
  ArtboardItemV1,
  ArtboardPreviewState,
  ArtboardRuntimeStorageKind,
  ArtboardViewportState,
} from '@/artboard/types';
import type { CanvasAnchor } from '@/stores/document';

const DEFAULT_VIEWPORT_SCALE = 1;
const DEFAULT_GRID_SIZE = 64;
const MIN_BOARD_SCALE = 0.1;
const MAX_BOARD_SCALE = 8;
const MIN_ITEM_SCALE = 0.1;
const MAX_ITEM_SCALE = 8;
const ARTBOARD_FIT_PADDING = 40;

export function createId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function createDefaultViewport(): ArtboardViewportState {
  return {
    scale: DEFAULT_VIEWPORT_SCALE,
    offsetX: 0,
    offsetY: 0,
  };
}

export function clampBoardScale(scale: number): number {
  if (!Number.isFinite(scale)) return DEFAULT_VIEWPORT_SCALE;
  return Math.max(MIN_BOARD_SCALE, Math.min(MAX_BOARD_SCALE, scale));
}

export function clampItemScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.max(MIN_ITEM_SCALE, Math.min(MAX_ITEM_SCALE, scale));
}

export function createPreviewState(size: ArtboardItemDocumentSize): ArtboardPreviewState {
  return {
    cacheKey: createId('preview'),
    width: Math.max(1, Math.round(size.width)),
    height: Math.max(1, Math.round(size.height)),
    updatedAtMs: Date.now(),
    sourceVersion: null,
  };
}

export function createEmptyBoard(storageKind: ArtboardRuntimeStorageKind): ArtboardDocumentV1 {
  const now = Date.now();
  return {
    version: 1,
    boardId: createId('board'),
    title: 'Untitled Artboard',
    viewport: createDefaultViewport(),
    storageKind,
    items: [],
    lastOpenedItemId: null,
    snapEnabled: true,
    gridEnabled: true,
    createdAtMs: now,
    updatedAtMs: now,
  };
}

export function createManagedItem(args: {
  name: string;
  width: number;
  height: number;
  dpi: number;
  x: number;
  y: number;
  runtime: 'desktop-file' | 'web-managed';
  path?: string;
  webObjectId?: string;
}): ArtboardItemV1 {
  const size = {
    width: Math.max(1, Math.round(args.width)),
    height: Math.max(1, Math.round(args.height)),
    dpi: Math.max(1, Math.round(args.dpi)),
  };
  return {
    id: createId('item'),
    kind: 'canvas',
    name: args.name,
    source: {
      ownership: 'managed',
      runtime: args.runtime,
      format: 'ora',
      path: args.path,
      webObjectId: args.webObjectId,
    },
    documentSize: size,
    transform: {
      x: args.x,
      y: args.y,
      scale: 1,
    },
    preview: createPreviewState(size),
  };
}

export function getDisplayedWidth(
  item: Pick<ArtboardItemV1, 'documentSize' | 'transform'>
): number {
  return item.documentSize.width * item.transform.scale;
}

export function getDisplayedHeight(
  item: Pick<ArtboardItemV1, 'documentSize' | 'transform'>
): number {
  return item.documentSize.height * item.transform.scale;
}

export function computeViewportForItemBounds(args: {
  items: Pick<ArtboardItemV1, 'documentSize' | 'transform'>[];
  workspaceWidth: number;
  workspaceHeight: number;
}): ArtboardViewportState {
  if (args.items.length === 0) {
    return createDefaultViewport();
  }

  const workspaceWidth = Math.max(1, args.workspaceWidth || 1280);
  const workspaceHeight = Math.max(1, args.workspaceHeight || 720);

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const item of args.items) {
    const width = getDisplayedWidth(item);
    const height = getDisplayedHeight(item);
    minX = Math.min(minX, item.transform.x);
    minY = Math.min(minY, item.transform.y);
    maxX = Math.max(maxX, item.transform.x + width);
    maxY = Math.max(maxY, item.transform.y + height);
  }

  const boundsWidth = Math.max(1, maxX - minX);
  const boundsHeight = Math.max(1, maxY - minY);
  const availableWidth = Math.max(1, workspaceWidth - ARTBOARD_FIT_PADDING * 2);
  const availableHeight = Math.max(1, workspaceHeight - ARTBOARD_FIT_PADDING * 2);
  const fitScale = Math.min(availableWidth / boundsWidth, availableHeight / boundsHeight, 1);
  const scale = clampBoardScale(fitScale);

  return {
    scale,
    offsetX: roundBoardValue((workspaceWidth - boundsWidth * scale) * 0.5 - minX * scale),
    offsetY: roundBoardValue((workspaceHeight - boundsHeight * scale) * 0.5 - minY * scale),
  };
}

const BASE64_CHUNK_SIZE = 0x4000;

function encodeBase64FromBytes(array: Uint8Array): string {
  const maybeBuffer = (
    globalThis as {
      Buffer?: { from: (value: Uint8Array) => { toString: (encoding: string) => string } };
    }
  ).Buffer;
  if (maybeBuffer) {
    return maybeBuffer.from(array).toString('base64');
  }
  const chunks: string[] = [];
  for (let offset = 0; offset < array.length; offset += BASE64_CHUNK_SIZE) {
    const end = Math.min(offset + BASE64_CHUNK_SIZE, array.length);
    chunks.push(String.fromCharCode(...array.subarray(offset, end)));
  }
  return btoa(chunks.join(''));
}

function encodeBase64FromText(text: string): string {
  const maybeBuffer = (
    globalThis as {
      Buffer?: {
        from: (value: string, encoding: string) => { toString: (encoding: string) => string };
      };
    }
  ).Buffer;
  if (maybeBuffer) {
    return maybeBuffer.from(text, 'utf8').toString('base64');
  }
  return btoa(unescape(encodeURIComponent(text)));
}

export function bytesToBase64(bytes: Uint8Array | number[] | ArrayBuffer): string {
  const array =
    bytes instanceof Uint8Array
      ? bytes
      : bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : Uint8Array.from(bytes);
  return encodeBase64FromBytes(array);
}

export function getBase64ByteLength(base64: string): number {
  const normalized = base64.replace(/\s+/g, '');
  if (normalized.length === 0) {
    return 0;
  }
  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0;
  return Math.floor((normalized.length * 3) / 4) - padding;
}

export function bytesToDataUrl(
  bytes: Uint8Array | number[] | undefined,
  mimeType: string
): string | null {
  if (!bytes || bytes.length === 0) return null;
  const array = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  return `data:${mimeType};base64,${encodeBase64FromBytes(array)}`;
}

export function createArtboardPlaceholderDataUrl(args: {
  title: string;
  width: number;
  height: number;
  backgroundColor?: string;
}): string {
  const width = Math.max(1, Math.round(args.width));
  const height = Math.max(1, Math.round(args.height));
  const background = args.backgroundColor ?? '#ffffff';
  const label = escapeXml(args.title);
  const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <pattern id="grid" width="16" height="16" patternUnits="userSpaceOnUse">
      <path d="M 16 0 L 0 0 0 16" fill="none" stroke="rgba(20,20,20,0.08)" stroke-width="1" />
    </pattern>
  </defs>
  <rect width="100%" height="100%" rx="18" fill="${background}" />
  <rect width="100%" height="100%" rx="18" fill="url(#grid)" />
  <rect x="1.5" y="1.5" width="${Math.max(0, width - 3)}" height="${Math.max(0, height - 3)}" rx="16" fill="none" stroke="rgba(0,0,0,0.14)" stroke-width="3" />
  <text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="rgba(0,0,0,0.55)" font-size="${Math.max(14, Math.min(width, height) * 0.08)}" font-family="Georgia, serif">${label}</text>
</svg>`.trim();

  return `data:image/svg+xml;base64,${encodeBase64FromText(svg)}`;
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function resolveSnapshotPngDataUrl(bytes: ProjectDataV2['flattenedPngBytes']): string | null {
  const normalizedBytes = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  return bytesToDataUrl(normalizedBytes, 'image/png');
}

export function resolvePreviewDataUrl(args: {
  snapshot?: ProjectDataV2;
  fallbackTitle: string;
  width: number;
  height: number;
  backgroundColor?: string;
}): string {
  const fromFlattened = resolveSnapshotPngDataUrl(args.snapshot?.flattenedPngBytes);
  if (fromFlattened) {
    return fromFlattened;
  }

  const fromThumbnail = resolveSnapshotPngDataUrl(args.snapshot?.thumbnailPngBytes);
  if (fromThumbnail) {
    return fromThumbnail;
  }
  return createArtboardPlaceholderDataUrl({
    title: args.fallbackTitle,
    width: args.width,
    height: args.height,
    backgroundColor: args.backgroundColor,
  });
}

export function normalizeViewport(viewport: ArtboardViewportState): ArtboardViewportState {
  return {
    scale: clampBoardScale(viewport.scale),
    offsetX: Number.isFinite(viewport.offsetX) ? viewport.offsetX : 0,
    offsetY: Number.isFinite(viewport.offsetY) ? viewport.offsetY : 0,
  };
}

export function anchorToNormalizedPoint(anchor: CanvasAnchor): { x: number; y: number } {
  switch (anchor) {
    case 'top-left':
      return { x: 0, y: 0 };
    case 'top':
      return { x: 0.5, y: 0 };
    case 'top-right':
      return { x: 1, y: 0 };
    case 'left':
      return { x: 0, y: 0.5 };
    case 'center':
      return { x: 0.5, y: 0.5 };
    case 'right':
      return { x: 1, y: 0.5 };
    case 'bottom-left':
      return { x: 0, y: 1 };
    case 'bottom':
      return { x: 0.5, y: 1 };
    case 'bottom-right':
      return { x: 1, y: 1 };
  }
}

export function syncTransformForResize(args: {
  transform: ArtboardItemTransform;
  previousSize: { width: number; height: number };
  nextSize: { width: number; height: number };
  anchor: CanvasAnchor;
}): ArtboardItemTransform {
  const normalizedAnchor = anchorToNormalizedPoint(args.anchor);
  const scale = clampItemScale(args.transform.scale);
  const previousAnchorX = args.transform.x + args.previousSize.width * scale * normalizedAnchor.x;
  const previousAnchorY = args.transform.y + args.previousSize.height * scale * normalizedAnchor.y;
  return {
    x: previousAnchorX - args.nextSize.width * scale * normalizedAnchor.x,
    y: previousAnchorY - args.nextSize.height * scale * normalizedAnchor.y,
    scale,
  };
}

export function roundBoardValue(value: number): number {
  return Math.round(value * 100) / 100;
}

export function getDefaultGridSize(): number {
  return DEFAULT_GRID_SIZE;
}

export function replaceItem(items: ArtboardItemV1[], nextItem: ArtboardItemV1): ArtboardItemV1[] {
  return items.map((item) => (item.id === nextItem.id ? nextItem : item));
}

function decodeBase64ToBytes(value: string): Uint8Array {
  const maybeBuffer = (
    globalThis as {
      Buffer?: { from: (input: string, encoding: string) => Uint8Array };
    }
  ).Buffer;
  if (maybeBuffer) {
    return Uint8Array.from(maybeBuffer.from(value, 'base64'));
  }
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function dataUrlToBase64Payload(
  dataUrl: string
): { mimeType: string; base64: string; byteLength: number } | null {
  if (!dataUrl.startsWith('data:')) {
    return null;
  }
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex < 0) {
    return null;
  }
  const header = dataUrl.slice(5, commaIndex);
  const payload = dataUrl.slice(commaIndex + 1);
  const mimeType = header.split(';', 1)[0] || 'application/octet-stream';
  const isBase64 = header.includes(';base64');
  if (isBase64) {
    return { mimeType, base64: payload, byteLength: getBase64ByteLength(payload) };
  }
  const encoded = bytesToBase64(new TextEncoder().encode(decodeURIComponent(payload)));
  return { mimeType, base64: encoded, byteLength: getBase64ByteLength(encoded) };
}

export function dataUrlToBytes(dataUrl: string): { mimeType: string; bytes: Uint8Array } | null {
  if (!dataUrl.startsWith('data:')) {
    return null;
  }
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex < 0) {
    return null;
  }
  const header = dataUrl.slice(5, commaIndex);
  const payload = dataUrl.slice(commaIndex + 1);
  const mimeType = header.split(';', 1)[0] || 'application/octet-stream';
  const isBase64 = header.includes(';base64');

  if (isBase64) {
    return { mimeType, bytes: decodeBase64ToBytes(payload) };
  }

  return {
    mimeType,
    bytes: new TextEncoder().encode(decodeURIComponent(payload)),
  };
}
