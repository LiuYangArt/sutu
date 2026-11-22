import { captureOpenCanvas } from '@/artboard/content/openCanvasCapture';
import type { ReturnStoreState } from '@/artboard/navigation/returnToBoard';
import { flushWorkspace, requestWorkspaceSave } from '@/artboard/persist/boardPersistence';
import { hasPendingCapture, waitForPendingCapture } from '@/artboard/returnRuntime';
import { getCanvasContentChangeCount, getPaintInputActivity } from '@/stores/canvasContentActivity';
import { useDocumentStore } from '@/stores/document';
import { hasFloatingSelectionSession } from '@/stores/floatingSelectionSession';
import { useTransformToolbarStore } from '@/stores/transformToolbar';

/**
 * Idle capture while editing a board canvas (plan §5.5, fixes §3.2 #12): once the canvas
 * changed, nothing was painted for {@link IDLE_CAPTURE_QUIET_MS} and the last capture is at
 * least {@link IDLE_CAPTURE_MIN_INTERVAL_MS} old, capture the canvas in place and request
 * a workspace save. A crash then loses at most the last ~30 s of edits.
 *
 * The capture never forces anything the user is still doing: an active stroke, a floating
 * selection or a free transform postpones it (`__prepareCanvasSnapshot` would commit them).
 */
export const IDLE_CAPTURE_QUIET_MS = 2_000;
export const IDLE_CAPTURE_MIN_INTERVAL_MS = 30_000;
const IDLE_CAPTURE_TICK_MS = 1_000;
/** Writes in this window after entry are the layer load uploading to the GPU, not edits. */
const ENTRY_SETTLE_MS = 500;

export interface IdleCaptureStoreState extends ReturnStoreState {
  isSaving: boolean;
  isLoading: boolean;
}

interface IdleCaptureAccess {
  get: () => IdleCaptureStoreState;
  set: (partial: Partial<IdleCaptureStoreState>) => void;
}

interface IdleCaptureStore {
  getState: () => IdleCaptureStoreState;
  setState: (partial: Partial<IdleCaptureStoreState>) => void;
  subscribe: (listener: (state: IdleCaptureStoreState) => void) => () => void;
}

interface EditSession {
  key: string;
  readyAtMs: number;
  /** Content stamp of the last capture; undefined until the entry settled, null = unknown. */
  capturedStamp: string | null | undefined;
  lastCaptureAtMs: number;
  lastStamp: string;
  lastStampChangeAtMs: number;
}

let documentMetaVersion = 0;
let session: EditSession | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let captureInFlight = false;

function readContentStamp(): string {
  const paint = getPaintInputActivity();
  return `${getCanvasContentChangeCount()}:${paint.lastPaintInputAtMs}:${documentMetaVersion}`;
}

function sessionKey(state: IdleCaptureStoreState): string | null {
  if (state.appMode !== 'artboard-inline-edit' || state.canvasEntryState !== 'ready') return null;
  if (!state.currentBoard || !state.linkedSession) return null;
  return `${state.currentBoard.boardId}:${state.linkedSession.itemId}:${state.canvasHydrationSessionId ?? ''}`;
}

/** No stroke, floating selection or free transform that a capture would commit. */
function isEditQuiet(): boolean {
  return (
    !getPaintInputActivity().strokeActive &&
    !hasFloatingSelectionSession() &&
    !useTransformToolbarStore.getState().isActive
  );
}

/** Nothing the user is still doing would be committed or torn by a capture now. */
function isCanvasQuiet(state: IdleCaptureStoreState): boolean {
  return (
    isEditQuiet() && !hasPendingCapture() && !captureInFlight && !state.isSaving && !state.isLoading
  );
}

function hasChangesSinceCapture(current: EditSession, stamp: string): boolean {
  return current.capturedStamp !== undefined && current.capturedStamp !== stamp;
}

async function captureIfChanged(
  access: IdleCaptureAccess,
  current: EditSession,
  stamp: string,
  now: number
): Promise<void> {
  const previousCaptureAtMs = current.lastCaptureAtMs;
  current.lastCaptureAtMs = now;
  captureInFlight = true;
  try {
    const result = await captureOpenCanvas(access, {
      abortIfContentChanged: true,
      // The capture ran isCanvasQuiet itself; a stroke may start before the read-back.
      canStartReadBack: () => isEditQuiet(),
    });
    if (session !== current) return;
    if (result === 'captured') {
      current.capturedStamp = stamp;
      requestWorkspaceSave();
    } else {
      // Painted during the read-back: try again once the canvas is quiet.
      current.lastCaptureAtMs = previousCaptureAtMs;
    }
  } catch (error) {
    // captureOpenCanvas marked the canvas unsynced; retry in the next window.
    console.error('[artboard] idle capture failed', error);
  } finally {
    captureInFlight = false;
  }
}

function tick(store: IdleCaptureStore): void {
  const state = store.getState();
  const current = session;
  if (!current || sessionKey(state) !== current.key) return;
  const now = Date.now();
  const stamp = readContentStamp();
  if (stamp !== current.lastStamp) {
    current.lastStamp = stamp;
    current.lastStampChangeAtMs = now;
  }
  if (current.capturedStamp === undefined) {
    if (now - current.readyAtMs < ENTRY_SETTLE_MS) return;
    // A stroke since entry is an edit even if the load writes came later.
    current.capturedStamp =
      getPaintInputActivity().lastPaintInputAtMs > current.readyAtMs ? null : stamp;
  }
  if (!hasChangesSinceCapture(current, stamp)) return;
  if (now - current.lastStampChangeAtMs < IDLE_CAPTURE_QUIET_MS) return;
  if (now - getPaintInputActivity().lastPaintInputAtMs < IDLE_CAPTURE_QUIET_MS) return;
  if (now - current.lastCaptureAtMs < IDLE_CAPTURE_MIN_INTERVAL_MS) return;
  if (!isCanvasQuiet(state)) return;
  void captureIfChanged({ get: store.getState, set: store.setState }, current, stamp, now);
}

function syncSession(store: IdleCaptureStore, state: IdleCaptureStoreState): void {
  const key = sessionKey(state);
  if (key === null) {
    session = null;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    return;
  }
  if (session?.key !== key) {
    const now = Date.now();
    session = {
      key,
      readyAtMs: now,
      capturedStamp: undefined,
      lastCaptureAtMs: now,
      lastStamp: readContentStamp(),
      lastStampChangeAtMs: now,
    };
  }
  timer ??= setInterval(() => tick(store), IDLE_CAPTURE_TICK_MS);
}

/** Start following the artboard store. Called once when the store is created. */
export function installIdleCapture(store: IdleCaptureStore): void {
  useDocumentStore.subscribe((next, previous) => {
    if (
      next.layers !== previous.layers ||
      next.width !== previous.width ||
      next.height !== previous.height
    ) {
      documentMetaVersion += 1;
    }
  });
  store.subscribe((state) => syncSession(store, state));
  syncSession(store, store.getState());
}

/**
 * The page is being hidden or closed (Web, plan §5.7): write what was already captured,
 * then capture the open canvas if it changed and nothing is in progress, and write again.
 * The browser does not wait for this; only the last completed transaction survives.
 */
export async function persistBoardOnPageHide(access: IdleCaptureAccess): Promise<void> {
  if (!access.get().currentBoard) return;
  const firstFlush = flushWorkspace();
  const state = access.get();
  const current = session;
  const stamp = readContentStamp();
  if (
    current &&
    sessionKey(state) === current.key &&
    (current.capturedStamp === undefined || hasChangesSinceCapture(current, stamp)) &&
    isCanvasQuiet(state)
  ) {
    await captureIfChanged(access, current, stamp, Date.now());
  }
  await waitForPendingCapture();
  await firstFlush;
  await flushWorkspace();
}

export function getIdleCaptureSessionForTests(): Readonly<EditSession> | null {
  return session;
}
