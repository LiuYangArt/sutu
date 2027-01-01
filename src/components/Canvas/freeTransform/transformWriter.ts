import { documentTarget, prepareWrite, requireDocumentRecovery } from '@/document/transactions';
import { useSelectionStore } from '@/stores/selection';

export function transformWriter(
  origin: ReturnType<typeof documentTarget>,
  layerId: string,
  valid: () => boolean
) {
  const selection = useSelectionStore.getState();
  const writer = prepareWrite(
    {
      ...origin,
      layerId,
      selectionGeneration: selection.selectionMaskBuildId,
      expectedSelectionRevision: selection.selectionMaskRevision,
    },
    valid,
    'transform'
  );
  if (!writer) return null;
  return {
    abort: writer.abort,
    finish() {
      if (!writer.finishHistory()) {
        requireDocumentRecovery(origin);
        throw Error('TRANSFORM_WRITER_LOST');
      }
    },
  };
}
