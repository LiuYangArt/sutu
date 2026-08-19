import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  useCursor,
  __createCursorSvgForTest,
  __resetHardwareCursorCacheForTest,
} from '../useCursor';

type UseCursorProps = Parameters<typeof useCursor>[0];

function createProps(overrides: Partial<UseCursorProps> = {}): UseCursorProps {
  return {
    currentTool: 'brush',
    currentSize: 24,
    scale: 1,
    spacePressed: false,
    isPanning: false,
    containerRef: { current: null } as React.RefObject<HTMLDivElement>,
    brushCursorRef: { current: null } as React.RefObject<HTMLDivElement>,
    eyedropperCursorRef: { current: null } as React.RefObject<HTMLDivElement>,
    brushRoundness: 100,
    brushAngle: 0,
    brushTexture: null,
    canvasRef: { current: null } as React.RefObject<HTMLCanvasElement>,
    ...overrides,
  };
}

const SIMPLE_CURSOR_PATH = 'M0 0 L1 0 L1 1 L0 1 Z';
const LOD0_CURSOR_PATH = 'M0 0 L1 0 L1 0.8 L0 1 Z';
const LOD1_CURSOR_PATH = 'M0 0 L1 0 L1 1 L0.2 1 Z';
const LOD2_CURSOR_PATH = 'M0 0 L1 0 L0.8 1 L0 1 Z';
const OVER_LIMIT_CURSOR_PATH = `${SIMPLE_CURSOR_PATH} `.repeat(12001);

function getLastBtoaInput(spy: { mock: { calls: unknown[][] } }): string {
  const lastCall = spy.mock.calls[spy.mock.calls.length - 1];
  return typeof lastCall?.[0] === 'string' ? lastCall[0] : '';
}

function parseBrushCursorSvgSize(svg: string): { width: number; viewBoxSize: number } {
  const match = svg.match(/<svg width="(\d+)" height="\d+" viewBox="0 0 (\d+) (\d+)"/);
  expect(match).not.toBeNull();
  const width = Number(match?.[1]);
  const viewBoxWidth = Number(match?.[2]);
  const viewBoxHeight = Number(match?.[3]);
  expect(viewBoxWidth).toBe(viewBoxHeight);
  return { width, viewBoxSize: viewBoxWidth };
}

function parseFirstHotspot(cursorStyle: string): string {
  const match = cursorStyle.match(/\) \d+(?:\.\d+)?x\) ([\d.]+ [\d.]+), url/);
  expect(match).not.toBeNull();
  return match?.[1] ?? '';
}

function setDevicePixelRatio(value: number): void {
  Object.defineProperty(window, 'devicePixelRatio', {
    configurable: true,
    value,
  });
}

describe('useCursor', () => {
  beforeEach(() => {
    __resetHardwareCursorCacheForTest();
    setDevicePixelRatio(1);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses a crosshair for texture lasso', () => {
    const { result } = renderHook(() => useCursor(createProps({ currentTool: 'texture-lasso' })));

    expect(result.current.cursorStyle).toBe('crosshair');
  });

  it('<=24 硬件模式优先选择 LOD2', () => {
    const btoaSpy = vi.spyOn(globalThis, 'btoa');
    const props = createProps({
      currentSize: 24,
      brushTexture: {
        cursorId: 'tip-hardware-lod2',
        cursorPath: SIMPLE_CURSOR_PATH,
        cursorPathLod0: LOD0_CURSOR_PATH,
        cursorPathLod1: LOD1_CURSOR_PATH,
        cursorPathLod2: LOD2_CURSOR_PATH,
      },
    });

    const { result } = renderHook(() => useCursor(props));

    expect(result.current.showDomCursor).toBe(false);
    expect(
      result.current.cursorStyle.startsWith('-webkit-image-set(url("data:image/svg+xml;base64,')
    ).toBe(true);
    expect(getLastBtoaInput(btoaSpy)).toContain(LOD2_CURSOR_PATH);
  });

  it('>24 hardware mode prefers LOD0', () => {
    const btoaSpy = vi.spyOn(globalThis, 'btoa');
    const props = createProps({
      currentSize: 48,
      brushTexture: {
        cursorId: 'tip-hardware-lod0',
        cursorPath: SIMPLE_CURSOR_PATH,
        cursorPathLod0: LOD0_CURSOR_PATH,
        cursorPathLod1: LOD1_CURSOR_PATH,
        cursorPathLod2: LOD2_CURSOR_PATH,
      },
    });

    const { result } = renderHook(() => useCursor(props));

    expect(result.current.showDomCursor).toBe(false);
    expect(
      result.current.cursorStyle.startsWith('-webkit-image-set(url("data:image/svg+xml;base64,')
    ).toBe(true);
    expect(getLastBtoaInput(btoaSpy)).toContain(LOD0_CURSOR_PATH);
  });

  it('small brush with over-limit cursorPath falls back to DOM cursor', () => {
    const props = createProps({
      currentSize: 24,
      brushTexture: {
        cursorId: 'tip-over-limit',
        cursorPath: OVER_LIMIT_CURSOR_PATH,
      },
    });

    const { result } = renderHook(() => useCursor(props));

    expect(result.current.showDomCursor).toBe(true);
    expect(result.current.cursorStyle).toBe('none');
  });

  it('falls back to DOM cursor when hardware complexity budget is exceeded', () => {
    const props = createProps({
      currentSize: 24,
      brushTexture: {
        cursorId: 'tip-complexity-over-budget',
        cursorPath: SIMPLE_CURSOR_PATH,
        cursorPathLod2: LOD2_CURSOR_PATH,
        cursorComplexityLod2: {
          pathLen: LOD2_CURSOR_PATH.length,
          segmentCount: 9001,
          contourCount: 1,
        },
      },
    });

    const { result } = renderHook(() => useCursor(props));

    expect(result.current.showDomCursor).toBe(true);
    expect(result.current.cursorStyle).toBe('none');
  });

  it('DOM 模式默认选择 LOD0', () => {
    const props = createProps({
      currentSize: 180,
      brushTexture: {
        cursorId: 'tip-large',
        cursorPath: SIMPLE_CURSOR_PATH,
        cursorPathLod0: LOD0_CURSOR_PATH,
        cursorPathLod1: LOD1_CURSOR_PATH,
        cursorPathLod2: LOD2_CURSOR_PATH,
      },
    });

    const { result } = renderHook(() => useCursor(props));

    expect(result.current.showDomCursor).toBe(true);
    expect(result.current.cursorStyle).toBe('none');
    expect(result.current.resolvedDomCursorPath).toBe(LOD0_CURSOR_PATH);
  });

  it('缺失 LOD 字段时回退 legacy cursorPath', () => {
    const props = createProps({
      currentSize: 180,
      brushTexture: {
        cursorId: 'tip-legacy-only',
        cursorPath: SIMPLE_CURSOR_PATH,
      },
    });

    const { result } = renderHook(() => useCursor(props));
    expect(result.current.showDomCursor).toBe(true);
    expect(result.current.resolvedDomCursorPath).toBe(SIMPLE_CURSOR_PATH);
  });

  it('forceDomCursor debug switch disables hardware cursor even for small brush', () => {
    const btoaSpy = vi.spyOn(globalThis, 'btoa');
    const props = createProps({
      currentSize: 24,
      forceDomCursor: true,
      brushTexture: {
        cursorId: 'tip-force-dom',
        cursorPath: SIMPLE_CURSOR_PATH,
      },
    });

    const { result } = renderHook(() => useCursor(props));
    expect(result.current.showDomCursor).toBe(true);
    expect(result.current.cursorStyle).toBe('none');
    expect(btoaSpy).not.toHaveBeenCalled();
  });
  it('uses DOM cursor for size 90 at DPR 2 and hardware cursor at DPR 1', () => {
    const dprOneProps = createProps({ currentSize: 90 });

    const dprOne = renderHook(() => useCursor(dprOneProps));
    expect(dprOne.result.current.showDomCursor).toBe(false);
    expect(
      dprOne.result.current.cursorStyle.startsWith(
        '-webkit-image-set(url("data:image/svg+xml;base64,'
      )
    ).toBe(true);
    dprOne.unmount();

    __resetHardwareCursorCacheForTest();
    setDevicePixelRatio(2);

    const dprTwo = renderHook(() => useCursor(dprOneProps));
    expect(dprTwo.result.current.showDomCursor).toBe(true);
    expect(dprTwo.result.current.cursorStyle).toBe('none');
    dprTwo.unmount();
  });

  it('creates hardware cursor SVG with an even width', () => {
    const btoaSpy = vi.spyOn(globalThis, 'btoa');

    __createCursorSvgForTest(95, 100, 0, null, 1);

    const svg = getLastBtoaInput(btoaSpy);
    const { width } = parseBrushCursorSvgSize(svg);
    expect(width % 2).toBe(0);
  });

  it('creates DPR 2 hardware cursor SVG with device px width and CSS px viewBox', () => {
    const btoaSpy = vi.spyOn(globalThis, 'btoa');

    __createCursorSvgForTest(48, 100, 0, null, 2);

    const svg = getLastBtoaInput(btoaSpy);
    const { width, viewBoxSize } = parseBrushCursorSvgSize(svg);
    expect(width).toBe(viewBoxSize * 2);
  });

  it('uses image-set while keeping hotspot in CSS px', () => {
    const dprOneStyle = __createCursorSvgForTest(48, 100, 0, null, 1);
    const dprTwoStyle = __createCursorSvgForTest(48, 100, 0, null, 2);

    expect(dprTwoStyle).toContain('image-set(');
    expect(parseFirstHotspot(dprTwoStyle)).toBe(parseFirstHotspot(dprOneStyle));
  });

  it('uses hand cursor when free-transform hovers outside rotate zone', () => {
    const props = createProps({
      currentTool: 'transform',
      transformModeLock: 'auto',
      transformHoverHandle: 'outside-rotate',
    });

    const { result } = renderHook(() => useCursor(props));
    expect(result.current.cursorStyle).toContain(', grab');
  });

  it('uses mouse-pointer-2 cursor when free-transform hovers control handles', () => {
    const props = createProps({
      currentTool: 'transform',
      transformModeLock: 'auto',
      transformHoverHandle: 'edge-top',
    });

    const { result } = renderHook(() => useCursor(props));
    expect(result.current.cursorStyle).toContain(', default');
  });

  it('keeps move cursor when free-transform hovers body area', () => {
    const props = createProps({
      currentTool: 'transform',
      transformModeLock: 'auto',
      transformHoverHandle: 'body',
    });

    const { result } = renderHook(() => useCursor(props));
    expect(result.current.cursorStyle).toContain(', move');
  });

  it('hides brush DOM cursor and uses transform control cursor during spline edit', () => {
    const props = createProps({
      splineEditActive: true,
      splineHoverHandle: 'corner-br',
    });

    const { result } = renderHook(() => useCursor(props));
    expect(result.current.showDomCursor).toBe(false);
    expect(result.current.cursorStyle).toContain(', default');
  });

  it('uses rotate cursor during spline edit outside-rotate hover', () => {
    const props = createProps({
      splineEditActive: true,
      splineHoverHandle: 'outside-rotate',
    });

    const { result } = renderHook(() => useCursor(props));
    expect(result.current.cursorStyle).toContain(', grab');
  });

  it('uses move cursor during spline edit body hover', () => {
    const props = createProps({
      splineEditActive: true,
      splineHoverHandle: 'body',
    });

    const { result } = renderHook(() => useCursor(props));
    expect(result.current.cursorStyle).toContain(', move');
  });

  it('clears a stale Ctrl cursor modifier from the next canvas pointer event', () => {
    const container = document.createElement('div');
    const props = createProps({
      currentTool: 'lasso',
      containerRef: { current: container } as React.RefObject<HTMLDivElement>,
    });
    const { result } = renderHook(() => useCursor(props));

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control' }));
    });
    const staleModifierCursor = result.current.cursorStyle;

    act(() => {
      container.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, ctrlKey: false }));
    });
    expect(result.current.cursorStyle).not.toBe(staleModifierCursor);
  });

  it('reuses cached hardware cursor URL for identical key', () => {
    const btoaSpy = vi.spyOn(globalThis, 'btoa');
    const props = createProps({
      brushTexture: {
        cursorId: 'cache-tip-hit',
        cursorPath: SIMPLE_CURSOR_PATH,
      },
      brushAngle: 5,
    });

    const first = renderHook(() => useCursor(props));
    first.unmount();
    expect(btoaSpy).toHaveBeenCalledTimes(1);

    const second = renderHook(() => useCursor(props));
    second.unmount();
    expect(btoaSpy).toHaveBeenCalledTimes(1);
  });

  it('rebuilds hardware cursor URL when cache key changes', () => {
    const btoaSpy = vi.spyOn(globalThis, 'btoa');
    const firstProps = createProps({
      currentSize: 24,
      brushTexture: {
        cursorId: 'cache-tip-key-change',
        cursorPath: SIMPLE_CURSOR_PATH,
      },
      brushAngle: 10,
    });
    const secondProps = createProps({
      currentSize: 25,
      brushTexture: {
        cursorId: 'cache-tip-key-change',
        cursorPath: SIMPLE_CURSOR_PATH,
      },
      brushAngle: 10,
    });

    const first = renderHook(() => useCursor(firstProps));
    first.unmount();
    expect(btoaSpy).toHaveBeenCalledTimes(1);

    const second = renderHook(() => useCursor(secondProps));
    second.unmount();
    expect(btoaSpy).toHaveBeenCalledTimes(2);
  });

  it('evicts oldest cache entry when capacity is exceeded', () => {
    const btoaSpy = vi.spyOn(globalThis, 'btoa');

    for (let angle = 0; angle <= 64; angle += 1) {
      const props = createProps({
        brushAngle: angle,
        brushTexture: {
          cursorId: 'cache-tip-eviction',
          cursorPath: SIMPLE_CURSOR_PATH,
        },
      });
      const hook = renderHook(() => useCursor(props));
      hook.unmount();
    }

    const callsAfterFill = btoaSpy.mock.calls.length;

    const evictedKeyProps = createProps({
      brushAngle: 0,
      brushTexture: {
        cursorId: 'cache-tip-eviction',
        cursorPath: SIMPLE_CURSOR_PATH,
      },
    });
    const remount = renderHook(() => useCursor(evictedKeyProps));
    remount.unmount();

    expect(btoaSpy.mock.calls.length).toBe(callsAfterFill + 1);
  });
});
