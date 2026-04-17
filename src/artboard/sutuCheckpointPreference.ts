import type { ArtboardPersistTrigger } from '@/artboard/persistQueue';
import type { ArtboardCheckpointReason } from '@/artboard/types';

interface ResolveSutuCheckpointReasonArgs {
  isSutuTarget: boolean;
  enableSutuInternalCheckpoints: boolean;
  trigger: ArtboardPersistTrigger;
}

export function resolveSutuCheckpointReason(
  args: ResolveSutuCheckpointReasonArgs
): ArtboardCheckpointReason | undefined {
  if (!args.isSutuTarget || !args.enableSutuInternalCheckpoints) {
    return undefined;
  }
  if (args.trigger === 'explicit') {
    return 'manual-save-sync';
  }
  if (args.trigger === 'autosave') {
    return 'autosave';
  }
  return undefined;
}
