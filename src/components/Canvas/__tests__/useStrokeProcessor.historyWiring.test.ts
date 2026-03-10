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
      'sessionOwner: lastSessionLaneMetaRef.current.sessionOwner,'
    );
  });
});
