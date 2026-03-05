import { describe, expect, it } from 'vitest';
import { computePsGenerationRegion, computePsImportPlacement } from '@/utils/ai/psImportPlacement';

describe('PS import placement helpers', () => {
  it('expands selection to nearest PS ratio while keeping selection centered', () => {
    const region = computePsGenerationRegion(
      {
        x: 100,
        y: 100,
        width: 500,
        height: 300,
      },
      1000,
      1000
    );

    expect(region).toEqual({
      x: 84,
      y: 100,
      width: 533,
      height: 300,
    });
  });

  it('uses canvas-height-based scaling for full-canvas import', () => {
    const placement = computePsImportPlacement({
      imageWidth: 896,
      imageHeight: 1024,
      canvasWidth: 1800,
      canvasHeight: 2048,
      region: null,
    });

    expect(placement.offsetX).toBe(4);
    expect(placement.offsetY).toBe(0);
    expect(placement.drawWidth).toBe(1792);
    expect(placement.drawHeight).toBe(2048);
  });

  it('scales by region height when region is wider than the image', () => {
    const placement = computePsImportPlacement({
      imageWidth: 512,
      imageHeight: 1024,
      canvasWidth: 2000,
      canvasHeight: 1200,
      region: {
        x: 300,
        y: 200,
        width: 1200,
        height: 600,
      },
    });

    expect(placement.drawWidth).toBe(300);
    expect(placement.drawHeight).toBe(600);
    expect(placement.offsetX).toBe(750);
    expect(placement.offsetY).toBe(200);
  });

  it('scales by region width when region is narrower than the image', () => {
    const placement = computePsImportPlacement({
      imageWidth: 1024,
      imageHeight: 512,
      canvasWidth: 2000,
      canvasHeight: 1200,
      region: {
        x: 300,
        y: 200,
        width: 600,
        height: 1200,
      },
    });

    expect(placement.drawWidth).toBe(600);
    expect(placement.drawHeight).toBe(300);
    expect(placement.offsetX).toBe(300);
    expect(placement.offsetY).toBe(650);
  });
});
