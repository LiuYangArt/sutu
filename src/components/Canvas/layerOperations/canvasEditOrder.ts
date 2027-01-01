import { useDocumentStore } from '@/stores/document';
import { getDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import { useSelectionStore } from '@/stores/selection';

type Surface = { current: object | null };
const queues = new WeakMap<object, { epoch: number; settled: Promise<void> }>();
const finalizers = new Map<number, Promise<boolean>>();

export function trackSelectionCommit(id: number, work: Promise<void>) {
  const completion = work.then(
    () => true,
    (error) => {
      console.error('[Selection] Finalization failed', id, error);
      return false;
    }
  );
  finalizers.set(id, completion);
  void completion.then(() => {
    if (finalizers.get(id) === completion) finalizers.delete(id);
  });
}

export function waitForCanvasEdits(surface: Surface) {
  const item = surface.current ? queues.get(surface.current) : undefined;
  return item?.epoch === getDocumentSessionEpoch() ? item.settled : undefined;
}

export function orderCanvasEdit<T>(surface: Surface, work: () => Promise<T>, cancelled: T) {
  const owner = surface.current;
  if (!owner) return Promise.resolve(cancelled);
  const epoch = getDocumentSessionEpoch();
  const previous = waitForCanvasEdits(surface);
  const result = Promise.resolve(previous).then(() =>
    surface.current === owner && getDocumentSessionEpoch() === epoch ? work() : cancelled
  );
  const settled = result.then(
    () => undefined,
    (error) => {
      console.error('[Canvas] Ordered edit failed', error);
    }
  );
  queues.set(owner, { epoch, settled });
  void settled.then(() => {
    if (queues.get(owner)?.settled === settled) queues.delete(owner);
  });
  return result;
}

export function selectionCommitInProgress() {
  const state = useSelectionStore.getState();
  return state.selectionMaskPending || finalizers.has(state.selectionMaskBuildId);
}

export function selectionAtDispatch(valid: () => boolean) {
  const state = useSelectionStore.getState();
  const id = state.selectionMaskBuildId;
  const finalizer = finalizers.get(id);
  const pending = state.selectionMaskPending;
  return async () => {
    if (
      pending &&
      useSelectionStore.getState().selectionMaskPending &&
      useSelectionStore.getState().selectionMaskBuildId === id
    ) {
      await new Promise<void>((resolve) => {
        const done = () => {
          unsubscribe();
          unsubscribeDocument();
          resolve();
        };
        const unsubscribe = useSelectionStore.subscribe((next) => {
          if (next.selectionMaskBuildId !== id || !next.selectionMaskPending) done();
        });
        const unsubscribeDocument = useDocumentStore.subscribe(() => {
          if (!valid()) done();
        });
      });
    }
    if (!valid()) return false;
    if (finalizer && !(await finalizer)) return false;
    const current = useSelectionStore.getState();
    return (
      current.selectionMaskBuildId === id &&
      !current.selectionMaskPending &&
      !!current.selectionMask &&
      current.hasSelection &&
      (pending
        ? current.completedMaskBuildId === id
        : current.selectionMask === state.selectionMask &&
          current.selectionMaskRevision === state.selectionMaskRevision)
    );
  };
}
