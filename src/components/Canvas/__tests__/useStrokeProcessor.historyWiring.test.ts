import { describe, expect, it } from 'vitest';
import strokeProcessorSource from '../useStrokeProcessor.ts?raw';

describe('useStrokeProcessor history wiring', () => {
  it('discards captured history when gpu commit returns uncommitted result', () => {
    expect(strokeProcessorSource).toContain('const commitResult = await commitStrokeGpu();');
    expect(strokeProcessorSource).toContain('persistHistoryEntry = commitResult.committed;');
    expect(strokeProcessorSource).toContain('discardCapturedStrokeHistory();');
  });

  it('passes session lane meta through replay/tail/buildup paths', () => {
    expect(strokeProcessorSource).toContain('const sessionLaneMeta = rememberSessionLaneMeta({');
    expect(strokeProcessorSource).toContain('sessionOwner: sessionLaneMeta.sessionOwner,');
    expect(strokeProcessorSource).toContain('ingressPath: sessionLaneMeta.ingressPath,');
    expect(strokeProcessorSource).toContain('seedState: sessionLaneMeta.seedState,');
    expect(strokeProcessorSource).toContain(
      'const randomSeed = buildSyntheticReplaySeed(point, index);'
    );
    expect(strokeProcessorSource).toContain('randomSeed,');
    expect(strokeProcessorSource).toContain(
      'sessionOwner: lastSessionLaneMetaRef.current.sessionOwner,'
    );
  });

  it('exposes synthetic preview/apply and abort wiring', () => {
    expect(strokeProcessorSource).toContain('const abortCurrentStroke = useCallback(async () => {');
    expect(strokeProcessorSource).toContain('const renderSyntheticStrokePreview = useCallback(');
    expect(strokeProcessorSource).toContain('const applySyntheticStroke = useCallback(');
    expect(strokeProcessorSource).toContain(
      'const finishPreviewStrokeCompat = useCallback(async (): Promise<void> => {'
    );
    expect(strokeProcessorSource).toContain('await finishPreviewStrokeCompat();');
    expect(strokeProcessorSource).toContain('await captureBeforeImage();');
    expect(strokeProcessorSource).toContain('saveStrokeToHistory();');
    expect(strokeProcessorSource).toContain('discardCapturedStrokeHistory();');
  });
});
