import { describe, expect, it } from 'vitest';
import rendererSource from './GpuCanvasRenderer.ts?raw';
import colorEffectsSource from './gpuCanvasRendererColorEffects.ts?raw';

describe('GpuCanvasRenderer selection fill commit path', () => {
  it('commits selection fill through tile-based dirty rect traversal', () => {
    expect(rendererSource).toMatch(/commitSelectionFill\(params: CommitSelectionFillParams\)/);
    expect(rendererSource).toContain(
      'return commitSelectionFillEffect(this.createColorEffectContext(), params);'
    );
    expect(colorEffectsSource).toContain('const fillDirtyRect = fill.dirtyRect ?? {');
    expect(colorEffectsSource).toContain('const tiles = ctx.getTilesForRect(fillDirtyRect);');
  });

  it('preserves outside-dirty pixels during partial-tile selection fill commits', () => {
    const preservePattern =
      /const preserveOutsideDirtyRegion = !ctx\.isFullTileDraw\(drawRegion, rect\);[\s\S]*loadExistingTarget: preserveOutsideDirtyRegion,/;
    expect(colorEffectsSource).toMatch(preservePattern);
  });
});
