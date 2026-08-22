import { describe, expect, it, vi } from 'vitest';
import { computeLassoRandomOffset } from './lassoTessellation';
import { renderLassoTextureToAccumulator } from './renderLassoTextureToAccumulator';
import type { LassoTextureStrokePipeline } from './LassoTextureStrokePipeline';

describe('renderLassoTextureToAccumulator', () => {
  it('begins only once and accumulates later contour frames', () => {
    const beginStroke = vi.fn();
    const render = vi.fn();
    const host = {
      active: false,
      width: 256,
      height: 256,
      pingPongBuffer: {
        source: {} as GPUTexture,
        textureWidth: 256,
        textureHeight: 256,
      },
      beginStroke() {
        beginStroke();
        host.active = true;
      },
      expandDirtyRectForRect: vi.fn(),
      requestPreviewUpdate: vi.fn(),
    };
    const pipeline = { render } as unknown as LassoTextureStrokePipeline;
    const settings = {
      color: '#000000',
      opacity: 1,
      size: 20,
      jitter: 0.44,
      colorStroke: 1,
      constrainToLasso: false,
      strokeTime: 1,
      texture: { id: 'radial-grain', maskUrl: '/mask.png', colorNoiseUrl: '/noise.png' } as const,
    };
    const points = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 50, y: 100 },
    ];
    renderLassoTextureToAccumulator(host, pipeline, points, settings);
    renderLassoTextureToAccumulator(host, pipeline, points, settings);
    expect(beginStroke).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(2);
    const firstOffset = render.mock.calls[0]![5];
    const secondOffset = render.mock.calls[1]![5];
    expect(firstOffset).toEqual(computeLassoRandomOffset(1, 0, 0, 6));
    expect(secondOffset).toEqual(firstOffset);

    renderLassoTextureToAccumulator(host, pipeline, [...points, { x: 0, y: 100 }], settings);
    expect(render.mock.calls[2]![5]).not.toEqual(firstOffset);
  });

  it('uses the current mesh for clipping and expands preview to the replaced mask bounds', () => {
    const host = {
      active: true,
      width: 256,
      height: 256,
      pingPongBuffer: {
        source: {} as GPUTexture,
        textureWidth: 256,
        textureHeight: 256,
      },
      beginStroke: vi.fn(),
      expandDirtyRectForRect: vi.fn(),
      requestPreviewUpdate: vi.fn(),
    };
    const renderedMeshes: unknown[] = [];
    const colorRender = vi.fn((_target: GPUTexture, vertices: unknown) => {
      renderedMeshes.push(vertices);
    });
    const pipeline = { render: colorRender } as unknown as LassoTextureStrokePipeline;
    const clipBounds = { left: 2, top: 3, right: 140, bottom: 150 };
    const clippedMeshes: unknown[] = [];
    const clipPipeline = {
      render: vi.fn((_source: GPUTexture, vertices: unknown) => {
        clippedMeshes.push(vertices);
        return clipBounds;
      }),
    };
    const settings = {
      color: '#000000',
      opacity: 1,
      size: 20,
      jitter: 0.44,
      colorStroke: 1,
      constrainToLasso: true,
      strokeTime: 1,
      texture: { id: 'radial-grain', maskUrl: '/mask.png', colorNoiseUrl: '/noise.png' } as const,
    };

    renderLassoTextureToAccumulator(
      host,
      pipeline,
      [
        { x: 10, y: 10 },
        { x: 100, y: 10 },
        { x: 50, y: 100 },
      ],
      settings,
      clipPipeline as never
    );

    expect(clipPipeline.render).toHaveBeenCalledTimes(1);
    expect(clippedMeshes[0]).toBe(renderedMeshes[0]);
    expect(host.expandDirtyRectForRect).toHaveBeenCalledWith(clipBounds);
    expect(host.requestPreviewUpdate).toHaveBeenCalledWith(clipBounds);
  });
});
