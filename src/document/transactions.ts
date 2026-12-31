import { getDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import { getCanvasContentChangeCount, getPaintInputActivity } from '@/stores/canvasContentActivity';
import { isAppExitBlockingInput } from '@/stores/appExit';

// Single open document per renderer today. These are session identities, never file paths.
// Local session tokens must also work over a non-secure development origin.
let serial = 0;
const identity = () => globalThis.crypto?.randomUUID?.() ?? 'local-' + ++serial;
const workspaceId = identity();
let session = makeSession();
function makeSession() {
  return {
    workspaceId,
    docId: identity(),
    documentEpoch: getDocumentSessionEpoch(),
    revision: 0,
    recoveryRequired: false,
    deviceEpoch: 0,
    writer: null as symbol | null,
  };
}
function current() {
  if (session.documentEpoch !== getDocumentSessionEpoch()) session = makeSession();
  return session;
}

export function documentTarget() {
  const { docId, documentEpoch, revision, deviceEpoch } = current();
  return {
    workspaceId,
    docId,
    documentEpoch,
    deviceEpoch,
    expectedRevision: revision,
    contentVersion: getCanvasContentChangeCount(),
  };
}
export type WriteTarget = ReturnType<typeof documentTarget> & {
  layerId: string;
  selectionGeneration: number;
  expectedSelectionRevision: number | null;
  authorized?: () => boolean;
};

export function sameDocument(target: ReturnType<typeof documentTarget>) {
  const s = current();
  return (
    target.workspaceId === s.workspaceId &&
    target.docId === s.docId &&
    target.documentEpoch === s.documentEpoch &&
    target.deviceEpoch === s.deviceEpoch
  );
}
export function committedSnapshotCurrent(target: ReturnType<typeof documentTarget>) {
  return (
    sameDocument(target) &&
    target.expectedRevision === current().revision &&
    target.contentVersion === getCanvasContentChangeCount() &&
    !documentReadBlocked()
  );
}

export function invalidateDocumentDevice() {
  current().deviceEpoch++;
}

export function requireDocumentRecovery(target: ReturnType<typeof documentTarget>) {
  if (sameDocument(target)) current().recoveryRequired = true;
}
export function documentNeedsRecovery() {
  return current().recoveryRequired;
}
export function documentWriteActive() {
  return current().writer !== null || documentNeedsRecovery();
}

// No await between the final check, publishing pixels and publishing history.
export function prepareWrite(target: WriteTarget, validate: () => boolean, mode?: 'stroke-end') {
  const s = current();
  const token = Symbol();
  const valid = () =>
    sameDocument(target) &&
    s.revision === target.expectedRevision &&
    target.contentVersion === getCanvasContentChangeCount() &&
    (target.authorized?.() ?? true) &&
    !isAppExitBlockingInput() &&
    (mode === 'stroke-end' || !getPaintInputActivity().strokeActive) &&
    validate();
  if (documentWriteActive() || !valid()) return null;
  s.writer = token;
  const owns = () => s.writer === token && valid();
  const abort = () => {
    if (s.writer === token) s.writer = null;
  };
  return {
    valid: owns,
    // A history replay changes the pixel counter itself while it owns the writer.
    finishHistory() {
      if (
        s.writer !== token ||
        !sameDocument(target) ||
        s.revision !== target.expectedRevision ||
        !validate()
      )
        return false;
      s.revision++;
      abort();
      return true;
    },
    abort,
    commit(publish: () => boolean) {
      if (!owns()) return false;
      if (!publish()) return false;
      s.revision++;
      abort();
      return true;
    },
  };
}

// An activating document is not a committed source for save or edits.
export function beginHydration() {
  const s = current(),
    key = Symbol();
  if (s.writer) throw Error('DOCUMENT_BUSY');
  s.writer = key;
  return () => {
    if (s.writer === key) s.writer = null;
  };
}

let traversal: ReturnType<typeof documentTarget> | undefined;
export function historyTraversalActive() {
  return !!traversal && sameDocument(traversal);
}
export function beginHistoryTraversal() {
  if (historyTraversalActive() || documentWriteActive()) return;
  const owner = documentTarget();
  traversal = owner;
  return () => {
    if (traversal === owner) traversal = undefined;
  };
}
export function documentReadBlocked() {
  return documentWriteActive() || historyTraversalActive();
}
