import {
  bindFloatingSelectionSession,
  clearFloatingSelectionSession,
  closeFinalizedFloatingSelectionSession,
  closeTransferredFloatingSelectionSession,
  finalizeFloatingSelectionSession,
  hasFloatingSelectionSession,
  invalidateFloatingSelectionSession,
  peekFloatingSelectionSession,
  upsertFloatingSelectionSession,
  type FloatingSelectionSession,
} from '@/stores/floatingSelectionSession';

export type { FloatingSelectionSession };

/** Public compatibility facade while canonical resources remain private to floatingEdit. */
export const floatingEditSessionStore = {
  bind: bindFloatingSelectionSession,
  clear: clearFloatingSelectionSession,
  closeFinalized: closeFinalizedFloatingSelectionSession,
  closeTransferred: closeTransferredFloatingSelectionSession,
  finalize: finalizeFloatingSelectionSession,
  hasActive: hasFloatingSelectionSession,
  invalidate: invalidateFloatingSelectionSession,
  peek: peekFloatingSelectionSession,
  upsert: upsertFloatingSelectionSession,
};
