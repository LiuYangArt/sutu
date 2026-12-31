import { isToneTool } from '@/utils/toneStroke';
import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { ToolType } from '@/stores/tool';
import { useSelectionStore } from '@/stores/selection';
import type { TransformMode } from '@/types/transform';
import { logTabletTrace } from '@/utils/tabletTrace';
import { clientToCanvasPoint } from './canvasGeometry';

const MOVE_TOOL_CURSOR = (() => {
  const iconPaths = [
    'M12 2v20',
    'm15 19-3 3-3-3',
    'm19 9 3 3-3 3',
    'M2 12h20',
    'm5 9-3 3 3 3',
    'm9 5 3-3 3 3',
  ];
  const strokeAttrs = 'fill="none" stroke-linecap="round" stroke-linejoin="round"';
  const iconContent = iconPaths.map((d) => `<path d="${d}"/>`).join('');
  const svg = `<svg width="24" height="24" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
    <g stroke="white" stroke-width="3" ${strokeAttrs}>
      ${iconContent}
    </g>
    <g stroke="black" stroke-width="1.8" ${strokeAttrs}>
      ${iconContent}
    </g>
  </svg>`;
  return `url("data:image/svg+xml;base64,${btoa(svg)}") 12 12, move`;
})();

const ZOOM_TOOL_CURSOR = (() => {
  const iconPaths = ['M21 21l-4.3-4.3', 'M11 8v6', 'M8 11h6'];
  const strokeAttrs = 'fill="none" stroke-linecap="round" stroke-linejoin="round"';
  const iconContent = iconPaths.map((d) => `<path d="${d}"/>`).join('');
  const svg = `<svg width="24" height="24" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
    <g stroke="white" stroke-width="3" ${strokeAttrs}>
      <circle cx="11" cy="11" r="8"/>
      ${iconContent}
    </g>
    <g stroke="black" stroke-width="1.8" ${strokeAttrs}>
      <circle cx="11" cy="11" r="8"/>
      ${iconContent}
    </g>
  </svg>`;
  return `url("data:image/svg+xml;base64,${btoa(svg)}") 11 11, zoom-in`;
})();

/** Cursor style for each tool type */
const TOOL_CURSORS: Record<ToolType, string> = {
  brush: 'none',
  'fan-brush': 'crosshair',
  eraser: 'none',
  dodge: 'none',
  burn: 'none',
  eyedropper: 'none', // Custom SVG cursor is generated dynamically
  gradient: 'crosshair',
  transform: MOVE_TOOL_CURSOR,
  move: MOVE_TOOL_CURSOR,
  select: 'crosshair',
  lasso: 'crosshair',
  'texture-lasso': 'crosshair',
  zoom: ZOOM_TOOL_CURSOR,
};

const HARDWARE_CURSOR_MAX_SIZE = 96;
const CHROMIUM_CURSOR_DEVICE_PX_LIMIT = 128;
const HARDWARE_CURSOR_CANVAS_PADDING = 6;
const HARDWARE_CURSOR_MAX_PATH_LENGTH = 120000;
const HARDWARE_CURSOR_MAX_SEGMENT_COUNT = 8000;
const HARDWARE_CURSOR_MAX_CONTOUR_COUNT = 512;
const HARDWARE_CURSOR_CACHE_LIMIT = 64;
const hardwareCursorStyleCache = new Map<string, string>();

/** Brush texture data for cursor rendering */
export interface BrushCursorTexture {
  /** Stable tip id used for hardware cursor cache key */
  cursorId?: string;
  /** Pre-computed SVG path data (normalized 0-1 coordinates) */
  cursorPath?: string;
  /** Original texture bounds for proper scaling */
  cursorBounds?: { width: number; height: number };
  /** Cursor LOD0 path */
  cursorPathLod0?: string;
  /** Cursor LOD1 path */
  cursorPathLod1?: string;
  /** Cursor LOD2 path */
  cursorPathLod2?: string;
  /** Cursor complexity metadata for LOD0 */
  cursorComplexityLod0?: BrushCursorComplexityData;
  /** Cursor complexity metadata for LOD1 */
  cursorComplexityLod1?: BrushCursorComplexityData;
  /** Cursor complexity metadata for LOD2 */
  cursorComplexityLod2?: BrushCursorComplexityData;
}

interface BrushCursorComplexityData {
  pathLen: number;
  segmentCount: number;
  contourCount: number;
}

type CursorPathLodLevel = 'lod0' | 'lod1' | 'lod2' | 'legacy' | 'ellipse';

interface ResolvedCursorPath {
  path: string | null;
  lodLevel: CursorPathLodLevel;
  complexity?: BrushCursorComplexityData;
}

/** Stroke style for cursor outline (dual-stroke for visibility) */
export interface StrokeStyle {
  outer: { color: string; width: number };
  inner: { color: string; width: number };
}

export const BRUSH_CURSOR_STROKE: StrokeStyle = {
  outer: { color: 'rgba(255,255,255,0.9)', width: 1.5 },
  inner: { color: 'rgba(0,0,0,0.8)', width: 1 },
};

/** Mouse-pointer-2 cursor for selection move (lucide-react icon) */
const SELECTION_MOVE_CURSOR = (() => {
  const svg = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z" fill="white" stroke="black" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  return `url("data:image/svg+xml;base64,${btoa(svg)}") 4 4, default`;
})();

/** Hand cursor for transform outside-rotate zone (lucide-react hand icon) */
const TRANSFORM_ROTATE_CURSOR = (() => {
  const iconPaths = [
    'M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2',
    'M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2',
    'M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8',
    'M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15',
  ];
  const strokeAttrs = 'fill="none" stroke-linecap="round" stroke-linejoin="round"';
  const iconContent = iconPaths.map((d) => `<path d="${d}"/>`).join('');
  const svg = `<svg width="24" height="24" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
    <g stroke="white" stroke-width="3" ${strokeAttrs}>
      ${iconContent}
    </g>
    <g stroke="black" stroke-width="1.8" ${strokeAttrs}>
      ${iconContent}
    </g>
  </svg>`;
  return `url("data:image/svg+xml;base64,${btoa(svg)}") 12 12, grab`;
})();

function isTransformControlHoverHandle(kind: string | null | undefined): boolean {
  if (!kind || kind === 'none' || kind === 'body' || kind === 'outside-rotate') {
    return false;
  }
  return true;
}

/** Set cursor position with center offset */
const setCursorPosition = (cursor: HTMLDivElement, x: number, y: number) => {
  cursor.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
};

function normalizePositiveNumber(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 1;
}

function getCursorDevicePixelRatio(): number {
  if (typeof window === 'undefined') return 1;
  return normalizePositiveNumber(window.devicePixelRatio);
}

function formatCursorCacheNumber(value: number): string {
  return Number.isFinite(value) ? value.toFixed(3) : '0.000';
}

function buildHardwareCursorCacheKey(params: {
  tipId: string;
  size: number;
  angle: number;
  roundness: number;
  dpr: number;
  lodLevel: CursorPathLodLevel;
  pathLen: number;
  segmentCount: number;
  contourCount: number;
}): string {
  return [
    params.tipId,
    formatCursorCacheNumber(params.size),
    formatCursorCacheNumber(params.angle),
    formatCursorCacheNumber(params.roundness),
    formatCursorCacheNumber(params.dpr),
    params.lodLevel,
    String(params.pathLen),
    String(params.segmentCount),
    String(params.contourCount),
  ].join('|');
}

function getCachedHardwareCursorStyle(cacheKey: string): string | null {
  const cached = hardwareCursorStyleCache.get(cacheKey);
  if (!cached) return null;
  // LRU touch
  hardwareCursorStyleCache.delete(cacheKey);
  hardwareCursorStyleCache.set(cacheKey, cached);
  return cached;
}

function setCachedHardwareCursorStyle(cacheKey: string, style: string): void {
  if (hardwareCursorStyleCache.has(cacheKey)) {
    hardwareCursorStyleCache.delete(cacheKey);
  }
  hardwareCursorStyleCache.set(cacheKey, style);
  if (hardwareCursorStyleCache.size <= HARDWARE_CURSOR_CACHE_LIMIT) return;
  const oldestKey = hardwareCursorStyleCache.keys().next().value;
  if (typeof oldestKey === 'string') {
    hardwareCursorStyleCache.delete(oldestKey);
  }
}

/** Test-only helper */
export function __resetHardwareCursorCacheForTest(): void {
  hardwareCursorStyleCache.clear();
}

/** Generate SVG content for texture brush cursor outline */
function generateTextureOutlineSvg(
  cursorPath: string,
  size: number,
  scaleY: number,
  angle: number,
  stroke: StrokeStyle = BRUSH_CURSOR_STROKE
): string {
  return `
    <g transform="rotate(${angle}) scale(${size}, ${size * scaleY})">
      <path d="${cursorPath}" fill="none" stroke="${stroke.outer.color}" stroke-width="${stroke.outer.width}" vector-effect="non-scaling-stroke"/>
      <path d="${cursorPath}" fill="none" stroke="${stroke.inner.color}" stroke-width="${stroke.inner.width}" vector-effect="non-scaling-stroke"/>
    </g>
  `;
}

/** Generate SVG content for ellipse brush cursor */
function generateEllipseOutlineSvg(
  rx: number,
  ry: number,
  angle: number,
  stroke: StrokeStyle = BRUSH_CURSOR_STROKE
): string {
  return `
    <g transform="rotate(${angle})">
      <ellipse rx="${rx}" ry="${ry}" fill="none" stroke="${stroke.outer.color}" stroke-width="${stroke.outer.width}"/>
      <ellipse rx="${rx}" ry="${ry}" fill="none" stroke="${stroke.inner.color}" stroke-width="${stroke.inner.width}"/>
    </g>
  `;
}

/**
 * Creates the SVG string for the hardware cursor
 */
function createCursorSvg(
  size: number,
  roundness: number,
  angle: number,
  texture: BrushCursorTexture | null | undefined,
  dpr: number
): string {
  const r = size / 2;
  // Roundness affects Y-axis scale (100 = circle, 1 = flat line)
  const scaleY = Math.max(roundness, 1) / 100;

  // Calculate bounding box after rotation to ensure cursor fits
  const angleRad = (angle * Math.PI) / 180;
  const cosA = Math.abs(Math.cos(angleRad));
  const sinA = Math.abs(Math.sin(angleRad));
  const ry = r * scaleY;

  // Rotated ellipse bounding box
  const boundWidth = 2 * (r * cosA + ry * sinA);
  const boundHeight = 2 * (r * sinA + ry * cosA);
  const maxBound = Math.max(boundWidth, boundHeight);

  // Add padding to avoid clipping
  let canvasSizeCss = Math.ceil(maxBound + 4);
  if (canvasSizeCss % 2 !== 0) canvasSizeCss += 1;
  const centerCss = canvasSizeCss / 2;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  let canvasSizeDevice = Math.ceil(canvasSizeCss * safeDpr);
  if (canvasSizeDevice % 2 !== 0) canvasSizeDevice += 1;

  let shapeContent: string;

  if (texture?.cursorPath) {
    // Texture brush
    shapeContent = `<g transform="translate(${centerCss}, ${centerCss})">${generateTextureOutlineSvg(
      texture.cursorPath,
      size,
      scaleY,
      angle
    )}</g>`;
  } else {
    // Round brush
    shapeContent = `<g transform="translate(${centerCss}, ${centerCss})">${generateEllipseOutlineSvg(
      r,
      ry,
      angle
    )}</g>`;
  }

  const svg = `
      <svg width="${canvasSizeDevice}" height="${canvasSizeDevice}" viewBox="0 0 ${canvasSizeCss} ${canvasSizeCss}" xmlns="http://www.w3.org/2000/svg">
        ${shapeContent}
      </svg>
    `;

  const cursorUrl = `data:image/svg+xml;base64,${btoa(svg)}`;
  const hotspot = `${centerCss} ${centerCss}`;
  // Use 'none' as fallback to prevent system cursor flash during cursor image loading
  return `-webkit-image-set(url("${cursorUrl}") ${safeDpr}x) ${hotspot}, url("${cursorUrl}") ${hotspot}, none`;
}

/** Test-only helper */
export function __createCursorSvgForTest(
  size: number,
  roundness: number,
  angle: number,
  texture: BrushCursorTexture | null | undefined,
  dpr: number
): string {
  return createCursorSvg(size, roundness, angle, texture, dpr);
}

/**
 * Creates the SVG string for the selection cursor (mouse-pointer-2 style)
 */
function createSelectionCursorSvg(modifier: 'plus' | 'minus' | null): string {
  // mouse-pointer-2 path (24x24)
  // Origin is roughly at 4,4
  const cursorPath = `M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z`;

  const cursorContent = `
    <path d="${cursorPath}" fill="black" stroke="white" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
  `;

  let modifierContent = '';
  if (modifier) {
    // Position modifier to the right of the cursor
    // Cursor bounding box ends roughly at x=20
    const modX = 24;
    const modY = 16;
    const size = 10;

    // Dual stroke for modifier
    const modStyle = `fill="none" stroke="white" stroke-width="2.5" stroke-linecap="round"`;
    const modInnerStyle = `fill="none" stroke="black" stroke-width="1.5" stroke-linecap="round"`;

    let pathData = '';
    if (modifier === 'plus') {
      pathData = `M${modX} ${modY - size / 2} V${modY + size / 2} M${modX - size / 2} ${modY} H${modX + size / 2}`;
    } else {
      pathData = `M${modX - size / 2} ${modY} H${modX + size / 2}`;
    }

    modifierContent = `
      <path d="${pathData}" ${modStyle} />
      <path d="${pathData}" ${modInnerStyle} />
    `;
  }

  // Size 32x32 to accommodate cursor + modifier
  const size = 32;
  const svg = `
    <svg width="${size}" height="${size}" viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg">
      ${cursorContent}
      ${modifierContent}
    </svg>
  `;

  const cursorUrl = `data:image/svg+xml;base64,${btoa(svg)}`;
  // hotspot at 4,4
  return `url("${cursorUrl}") 4 4, default`;
}

interface CursorPathCandidate {
  path: string;
  lodLevel: CursorPathLodLevel;
  complexity?: BrushCursorComplexityData;
}

function normalizeCursorPath(path: string | undefined): string | null {
  if (typeof path !== 'string') return null;
  const trimmed = path.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function getCursorPathCandidate(
  texture: BrushCursorTexture | null | undefined,
  level: CursorPathLodLevel
): CursorPathCandidate | null {
  if (!texture) return null;

  if (level === 'lod0') {
    const path = normalizeCursorPath(texture.cursorPathLod0);
    if (!path) return null;
    return { path, lodLevel: 'lod0', complexity: texture.cursorComplexityLod0 };
  }
  if (level === 'lod1') {
    const path = normalizeCursorPath(texture.cursorPathLod1);
    if (!path) return null;
    return { path, lodLevel: 'lod1', complexity: texture.cursorComplexityLod1 };
  }
  if (level === 'lod2') {
    const path = normalizeCursorPath(texture.cursorPathLod2);
    if (!path) return null;
    return { path, lodLevel: 'lod2', complexity: texture.cursorComplexityLod2 };
  }
  if (level === 'legacy') {
    const path = normalizeCursorPath(texture.cursorPath);
    if (!path) return null;
    return { path, lodLevel: 'legacy', complexity: texture.cursorComplexityLod2 };
  }

  return null;
}

function resolveCursorPathByOrder(
  texture: BrushCursorTexture | null | undefined,
  order: CursorPathLodLevel[],
  maxPathLength?: number
): ResolvedCursorPath {
  for (const level of order) {
    const candidate = getCursorPathCandidate(texture, level);
    if (!candidate) continue;
    if (typeof maxPathLength === 'number' && candidate.path.length > maxPathLength) {
      continue;
    }
    return {
      path: candidate.path,
      lodLevel: candidate.lodLevel,
      complexity: candidate.complexity,
    };
  }

  return { path: null, lodLevel: 'ellipse' };
}

interface UseCursorProps {
  currentTool: ToolType;
  currentSize: number;
  scale: number;
  spacePressed: boolean;
  isPanning: boolean;
  containerRef: React.RefObject<HTMLDivElement>;
  brushCursorRef: React.RefObject<HTMLDivElement>;
  eyedropperCursorRef: React.RefObject<HTMLDivElement>;
  /** Brush roundness (1-100, 100 = perfect circle) */
  brushRoundness?: number;
  /** Brush angle in degrees (0-360) */
  brushAngle?: number;
  /** Texture cursor data (for ABR brushes) */
  brushTexture?: BrushCursorTexture | null;
  /** Debug switch: force all brush/eraser cursors to use DOM path */
  forceDomCursor?: boolean;
  /** Force DOM cursor for skysphere WYSIWYG surface-space drawing */
  forceDomCursorForSkysphere?: boolean;
  /** Canvas ref for coordinate conversion (selection cursor) */
  canvasRef?: React.RefObject<HTMLCanvasElement>;
  /** Free transform hover handle for context-aware cursor updates */
  transformHoverHandle?: string | null;
  /** Free transform mode lock (warp keeps existing cursor behavior) */
  transformModeLock?: TransformMode | null;
  /** Last-stroke spline edit mode reuses free-transform cursor semantics for actionable controls */
  splineEditActive?: boolean;
  splineHoverHandle?: string | null;
}

export function useCursor({
  currentTool,
  currentSize,
  scale,
  spacePressed,
  isPanning,
  containerRef,
  brushCursorRef,
  eyedropperCursorRef,
  brushRoundness = 100,
  brushAngle = 0,
  brushTexture,
  forceDomCursor = false,
  forceDomCursorForSkysphere = false,
  canvasRef,
  transformHoverHandle,
  transformModeLock,
  splineEditActive = false,
  splineHoverHandle,
}: UseCursorProps) {
  const lastMousePosRef = useRef<{ x: number; y: number } | null>(null);

  // Track if cursor is hovering over selection bounds
  const [isOverSelection, setIsOverSelection] = useState(false);

  // Track Ctrl/Shift keys for selection cursor modifier
  const [shiftPressed, setShiftPressed] = useState(false);
  const [ctrlPressed, setCtrlPressed] = useState(false);

  // Get selection state with narrow selectors to avoid re-renders on mask/path churn
  const hasSelection = useSelectionStore((s) => s.hasSelection);
  const isCreatingSelection = useSelectionStore((s) => s.isCreating);
  const isSelectionTool = currentTool === 'select' || currentTool === 'lasso';
  const isInteracting = spacePressed || isPanning;
  const screenBrushSize = currentSize * scale;
  const isBrushTool =
    currentTool === 'brush' || currentTool === 'eraser' || isToneTool(currentTool);
  const isTransformCursorMode = currentTool === 'transform' && transformModeLock !== 'warp';
  const domResolvedCursorPath = useMemo(
    () => resolveCursorPathByOrder(brushTexture, ['lod0', 'lod1', 'lod2', 'legacy']),
    [brushTexture]
  );
  const hardwarePathOrder = useMemo<CursorPathLodLevel[]>(
    () =>
      screenBrushSize <= 24
        ? ['lod2', 'lod1', 'lod0', 'legacy']
        : ['lod0', 'lod1', 'lod2', 'legacy'],
    [screenBrushSize]
  );
  const hardwareResolvedCursorPath = useMemo(
    () =>
      resolveCursorPathByOrder(brushTexture, hardwarePathOrder, HARDWARE_CURSOR_MAX_PATH_LENGTH),
    [brushTexture, hardwarePathOrder]
  );
  const hasAnyHardwarePathCandidate = useMemo(
    () => resolveCursorPathByOrder(brushTexture, hardwarePathOrder).path !== null,
    [brushTexture, hardwarePathOrder]
  );
  const cursorPathWithinHardwareLimit =
    !hasAnyHardwarePathCandidate || hardwareResolvedCursorPath.path !== null;
  const hardwareSegmentCount = hardwareResolvedCursorPath.complexity?.segmentCount ?? 0;
  const hardwareContourCount = hardwareResolvedCursorPath.complexity?.contourCount ?? 0;
  const cursorComplexityWithinHardwareBudget =
    hardwareSegmentCount <= HARDWARE_CURSOR_MAX_SEGMENT_COUNT &&
    hardwareContourCount <= HARDWARE_CURSOR_MAX_CONTOUR_COUNT;
  const cursorDevicePixelRatio = getCursorDevicePixelRatio();
  const effectiveHardwareCursorMaxSize = Math.min(
    HARDWARE_CURSOR_MAX_SIZE,
    Math.floor(CHROMIUM_CURSOR_DEVICE_PX_LIMIT / cursorDevicePixelRatio) -
      HARDWARE_CURSOR_CANVAS_PADDING
  );
  const shouldUseHardwareCursor =
    isBrushTool &&
    !forceDomCursor &&
    !forceDomCursorForSkysphere &&
    screenBrushSize <= effectiveHardwareCursorMaxSize &&
    !isInteracting &&
    cursorPathWithinHardwareLimit &&
    cursorComplexityWithinHardwareBudget;

  useEffect(() => {
    if (!isBrushTool) return;
    const reason = forceDomCursor
      ? 'force_dom_cursor_debug'
      : forceDomCursorForSkysphere
        ? 'skysphere_surface_cursor'
        : screenBrushSize > effectiveHardwareCursorMaxSize
          ? 'size_over_budget'
          : !cursorPathWithinHardwareLimit
            ? 'path_length_over_budget'
            : !cursorComplexityWithinHardwareBudget
              ? 'complexity_over_budget'
              : null;
    if (!reason) return;
    logTabletTrace('frontend.cursor.hardware_gate', {
      reason,
      force_dom_cursor: forceDomCursor,
      force_dom_cursor_for_skysphere: forceDomCursorForSkysphere,
      screen_brush_size: screenBrushSize,
      max_hardware_size: effectiveHardwareCursorMaxSize,
      has_hardware_candidate: hasAnyHardwarePathCandidate,
      hardware_lod_level: hardwareResolvedCursorPath.lodLevel,
      hardware_path_len: hardwareResolvedCursorPath.path?.length ?? 0,
      hardware_segment_count: hardwareSegmentCount,
      hardware_contour_count: hardwareContourCount,
      max_segment_count: HARDWARE_CURSOR_MAX_SEGMENT_COUNT,
      max_contour_count: HARDWARE_CURSOR_MAX_CONTOUR_COUNT,
    });
  }, [
    isBrushTool,
    forceDomCursor,
    forceDomCursorForSkysphere,
    screenBrushSize,
    effectiveHardwareCursorMaxSize,
    cursorPathWithinHardwareLimit,
    cursorComplexityWithinHardwareBudget,
    hasAnyHardwarePathCandidate,
    hardwareResolvedCursorPath,
    hardwareSegmentCount,
    hardwareContourCount,
  ]);

  // Check if mouse position is inside selection (for move cursor)
  const checkSelectionHover = useCallback(
    (clientX: number, clientY: number) => {
      if (!isSelectionTool || !hasSelection || isCreatingSelection || !canvasRef?.current) {
        if (isOverSelection) setIsOverSelection(false);
        return;
      }

      const canvas = canvasRef.current;
      const { x: canvasX, y: canvasY } = clientToCanvasPoint(canvas, clientX, clientY);

      // Use isPointInSelection to check actual mask, not just bounding box
      const isOver = useSelectionStore.getState().isPointInSelection(canvasX, canvasY);
      if (isOver !== isOverSelection) {
        setIsOverSelection(isOver);
      }
    },
    [isSelectionTool, hasSelection, isCreatingSelection, canvasRef, isOverSelection]
  );

  // Generate SVG cursor URL synchronously using useMemo
  const hardwareCursorStyle = useMemo(() => {
    if (!shouldUseHardwareCursor) {
      return '';
    }
    const tipId =
      brushTexture?.cursorId ?? (hardwareResolvedCursorPath.path ? 'texture-tip' : 'round-tip');
    const pathLen = hardwareResolvedCursorPath.path?.length ?? 0;
    const segmentCount = hardwareResolvedCursorPath.complexity?.segmentCount ?? 0;
    const contourCount = hardwareResolvedCursorPath.complexity?.contourCount ?? 0;
    const cacheKey = buildHardwareCursorCacheKey({
      tipId,
      size: screenBrushSize,
      angle: brushAngle,
      roundness: brushRoundness,
      dpr: cursorDevicePixelRatio,
      lodLevel: hardwareResolvedCursorPath.lodLevel,
      pathLen,
      segmentCount,
      contourCount,
    });
    const cached = getCachedHardwareCursorStyle(cacheKey);
    if (cached) {
      return cached;
    }
    const cursorTextureForHardware =
      hardwareResolvedCursorPath.path && brushTexture
        ? {
            ...brushTexture,
            cursorPath: hardwareResolvedCursorPath.path,
          }
        : null;
    const created = createCursorSvg(
      screenBrushSize,
      brushRoundness,
      brushAngle,
      cursorTextureForHardware,
      cursorDevicePixelRatio
    );
    setCachedHardwareCursorStyle(cacheKey, created);
    return created;
  }, [
    shouldUseHardwareCursor,
    screenBrushSize,
    brushRoundness,
    brushAngle,
    cursorDevicePixelRatio,
    brushTexture,
    hardwareResolvedCursorPath,
  ]);

  // Listen for Ctrl/Shift key changes globally
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Shift') setShiftPressed(true);
      if (e.key === 'Control') setCtrlPressed(true);
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Shift') setShiftPressed(false);
      if (e.key === 'Control') setCtrlPressed(false);
    };

    // Also handle window blur to reset state
    const handleBlur = () => {
      setShiftPressed(false);
      setCtrlPressed(false);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, []);

  // Calculate selection cursor style
  const selectionCursorStyle = useMemo(() => {
    if (!isSelectionTool) return null;

    let modifier: 'plus' | 'minus' | null = null;
    if (shiftPressed && !ctrlPressed) modifier = 'plus';
    if (ctrlPressed && !shiftPressed) modifier = 'minus';

    return createSelectionCursorSvg(modifier);
  }, [isSelectionTool, shiftPressed, ctrlPressed]);

  // Handle native pointer events for DOM cursors (zero-lag update)
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    function syncPointerModifiers(e: PointerEvent): void {
      // Pointer events clear stale key state left by the background canvas.
      setShiftPressed(e.shiftKey);
      setCtrlPressed(e.ctrlKey);
    }

    const handleNativePointerMove = (e: PointerEvent) => {
      syncPointerModifiers(e);
      // Always track mouse position, even when DOM cursor is not shown
      lastMousePosRef.current = { x: e.clientX, y: e.clientY };

      // Check if hovering over selection (for move cursor)
      checkSelectionHover(e.clientX, e.clientY);

      // Update brush cursor position
      const brushCursor = brushCursorRef.current;
      if (brushCursor) {
        setCursorPosition(brushCursor, e.clientX, e.clientY);
      }

      // Update eyedropper cursor position
      const eyedropperCursor = eyedropperCursorRef.current;
      if (eyedropperCursor) {
        setCursorPosition(eyedropperCursor, e.clientX, e.clientY);
      }
    };

    const handleNativePointerLeave = () => {
      if (brushCursorRef.current) brushCursorRef.current.style.display = 'none';
      if (eyedropperCursorRef.current) eyedropperCursorRef.current.style.display = 'none';
    };

    const handleNativePointerEnter = (e: PointerEvent) => {
      syncPointerModifiers(e);
      lastMousePosRef.current = { x: e.clientX, y: e.clientY };

      const brushCursor = brushCursorRef.current;
      if (brushCursor) {
        brushCursor.style.display = 'block';
        setCursorPosition(brushCursor, e.clientX, e.clientY);
      }

      const eyedropperCursor = eyedropperCursorRef.current;
      if (eyedropperCursor) {
        eyedropperCursor.style.display = 'block';
        setCursorPosition(eyedropperCursor, e.clientX, e.clientY);
      }
    };

    container.addEventListener('pointermove', handleNativePointerMove, { passive: true });
    container.addEventListener('pointerleave', handleNativePointerLeave);
    container.addEventListener('pointerenter', handleNativePointerEnter);

    return () => {
      container.removeEventListener('pointermove', handleNativePointerMove);
      container.removeEventListener('pointerleave', handleNativePointerLeave);
      container.removeEventListener('pointerenter', handleNativePointerEnter);
    };
  }, [containerRef, brushCursorRef, eyedropperCursorRef, checkSelectionHover]);

  const showDomCursor =
    isBrushTool && !splineEditActive && !isInteracting && !shouldUseHardwareCursor;

  // Show DOM eyedropper cursor when eyedropper tool is active
  // This is needed because Windows overrides CSS cursor when Alt key is held
  const showEyedropperDomCursor =
    currentTool === 'eyedropper' && !splineEditActive && !isInteracting;

  // Initialize DOM cursor position when it becomes visible
  // Handles: brush size change via keyboard, Alt key switching to eyedropper, Mode changes
  useEffect(() => {
    const lastPos = lastMousePosRef.current;
    if (!lastPos) return;

    if (showDomCursor && brushCursorRef.current) {
      setCursorPosition(brushCursorRef.current, lastPos.x, lastPos.y);
    }
    if (showEyedropperDomCursor && eyedropperCursorRef.current) {
      setCursorPosition(eyedropperCursorRef.current, lastPos.x, lastPos.y);
    }
  }, [showDomCursor, showEyedropperDomCursor, brushCursorRef, eyedropperCursorRef]);

  let cursorStyle = TOOL_CURSORS[currentTool];
  if (isInteracting) {
    cursorStyle = 'grab';
  } else if (splineEditActive) {
    if (splineHoverHandle === 'outside-rotate') {
      cursorStyle = TRANSFORM_ROTATE_CURSOR;
    } else if (splineHoverHandle === 'body') {
      cursorStyle = MOVE_TOOL_CURSOR;
    } else if (isTransformControlHoverHandle(splineHoverHandle)) {
      cursorStyle = SELECTION_MOVE_CURSOR;
    } else {
      cursorStyle = 'default';
    }
  } else if (isTransformCursorMode) {
    if (transformHoverHandle === 'outside-rotate') {
      cursorStyle = TRANSFORM_ROTATE_CURSOR;
    } else if (isTransformControlHoverHandle(transformHoverHandle)) {
      cursorStyle = SELECTION_MOVE_CURSOR;
    }
  } else if (isSelectionTool) {
    // 1. Modifiers (Ctrl/Shift) -> Hardware +/- cursor
    if ((shiftPressed || ctrlPressed) && selectionCursorStyle) {
      cursorStyle = selectionCursorStyle;
    }
    // 2. Hovering existing selection -> Move cursor
    else if (isOverSelection && hasSelection && !isCreatingSelection) {
      cursorStyle = SELECTION_MOVE_CURSOR;
    }
    // 3. Default selection tool -> Hardware cursor or native precision fallback
    else {
      cursorStyle = selectionCursorStyle || 'crosshair';
    }
  } else if (showEyedropperDomCursor) {
    // Use DOM cursor for eyedropper, hide system cursor
    cursorStyle = 'none';
  } else if (shouldUseHardwareCursor) {
    cursorStyle = hardwareCursorStyle || 'none';
  } else if (showDomCursor) {
    cursorStyle = 'none';
  }

  return {
    cursorStyle,
    showDomCursor,
    showEyedropperDomCursor,
    resolvedDomCursorPath: domResolvedCursorPath.path,
    resolvedDomCursorLodLevel: domResolvedCursorPath.lodLevel,
  };
}
