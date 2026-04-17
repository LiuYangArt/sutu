import { describe, expect, it } from 'vitest';
import { resolveSutuCheckpointReason } from '@/artboard/sutuCheckpointPreference';

describe('resolveSutuCheckpointReason', () => {
  it('returns undefined when the target is not a .sutu file', () => {
    expect(
      resolveSutuCheckpointReason({
        isSutuTarget: false,
        enableSutuInternalCheckpoints: true,
        trigger: 'explicit',
      })
    ).toBeUndefined();
  });

  it('returns undefined when .sutu internal checkpoints are disabled', () => {
    expect(
      resolveSutuCheckpointReason({
        isSutuTarget: true,
        enableSutuInternalCheckpoints: false,
        trigger: 'autosave',
      })
    ).toBeUndefined();
  });

  it('maps explicit saves to manual-save-sync', () => {
    expect(
      resolveSutuCheckpointReason({
        isSutuTarget: true,
        enableSutuInternalCheckpoints: true,
        trigger: 'explicit',
      })
    ).toBe('manual-save-sync');
  });

  it('maps autosave to autosave', () => {
    expect(
      resolveSutuCheckpointReason({
        isSutuTarget: true,
        enableSutuInternalCheckpoints: true,
        trigger: 'autosave',
      })
    ).toBe('autosave');
  });

  it('skips internal saves', () => {
    expect(
      resolveSutuCheckpointReason({
        isSutuTarget: true,
        enableSutuInternalCheckpoints: true,
        trigger: 'internal',
      })
    ).toBeUndefined();
  });
});
