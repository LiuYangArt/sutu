import { describe, expect, it } from 'vitest';
import gpuFillGradientSource from '../canvasRuntime/useCanvasGpuFillAndGradientCommit.ts?raw';

function getSelectionAutoFillGpuCommitBlock(source: string): string {
  const match = source.match(
    /const commitSelectionFillGpu = useCallback\([\s\S]*?\n\s*commitSelectionFillGpuRef\.current = commitSelectionFillGpu;/
  );
  if (!match) {
    const runtimeMatch = source.match(
      /const commitSelectionFillGpu = useCallback\([\s\S]*?\n\s*const commitGradientGpu = useCallback\(/
    );
    if (runtimeMatch) {
      return runtimeMatch[0];
    }
  }
  return match?.[0] ?? '';
}

describe('selection auto-fill gpu wiring', () => {
  it('uses committed selection snapshot mask before gpu fill commit', () => {
    const block = getSelectionAutoFillGpuCommitBlock(gpuFillGradientSource);
    expect(block).toContain('syncSelectionMaskSnapshotToGpu(');
    expect(block).toContain('params.selectionMask');
  });

  it('forces immediate gpu->cpu tile sync after selection fill commit', () => {
    const block = getSelectionAutoFillGpuCommitBlock(gpuFillGradientSource);
    expect(block).toContain(
      'const synced = await syncGpuLayerTilesToCpu(params.layerId, committedTiles);'
    );
    expect(block).toContain("return fail('readback sync failed after commit'");
  });

  it('does not defer selection fill sync via pending tile scheduler', () => {
    const block = getSelectionAutoFillGpuCommitBlock(gpuFillGradientSource);
    expect(block).not.toContain('trackPendingGpuCpuSyncTiles(params.layerId, committedTiles)');
    expect(block).not.toContain('schedulePendingGpuCpuSync(params.layerId)');
  });
});
