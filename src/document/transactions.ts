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

// Unlike a document epoch, this sequence survives reset during a device rebuild.
let invalidations = 0;
export function deviceInvalidations() {
  return invalidations;
}
export function invalidateDocumentDevice() {
  invalidations++;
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

type Interaction = 'stroke-end' | 'selection' | 'transform' | 'move' | 'curves';
const probes = new Map<Interaction, () => boolean>();
// Sample live refs at both acquisition and publication. React snapshots lag pointer dispatch.
export function observeInteraction(mode: Interaction, probe: () => boolean) {
  probes.set(mode, probe);
  return () => {
    if (probes.get(mode) === probe) probes.delete(mode);
  };
}
function interactionState(owner?: Interaction) {
  if (owner !== 'stroke-end' && getPaintInputActivity().strokeActive) return 'stroke';
  for (const [kind, active] of probes)
    if (kind !== owner && active()) return kind === 'stroke-end' ? 'stroke' : kind;
  return 'idle';
}
export function documentWriteState(owner?: Interaction) {
  if (documentNeedsRecovery()) return 'recovery';
  if (isAppExitBlockingInput()) return 'closing';
  if (current().writer || historyTraversalActive()) return 'committing';
  return interactionState(owner);
}
export function inputBlocked(owner?: Interaction) {
  return documentWriteState(owner) !== 'idle';
}
const committed = new Set<() => void>();
export function onDocumentCommit(handler: () => void) {
  committed.add(handler);
  return () => {
    committed.delete(handler);
  };
}
function notifyCommitted() {
  if (!committed.size) return;
  const target = documentTarget();
  queueMicrotask(() => {
    if (!sameDocument(target)) return;
    for (const listener of committed) listener();
  });
}
// No await between the final check, publishing pixels and publishing history.
export function prepareWrite(target: WriteTarget, validate: () => boolean, mode?: Interaction) {
  const s = current();
  const token = Symbol();
  const valid = () =>
    sameDocument(target) &&
    s.revision === target.expectedRevision &&
    target.contentVersion === getCanvasContentChangeCount() &&
    (target.authorized?.() ?? true) &&
    !isAppExitBlockingInput() &&
    !s.recoveryRequired &&
    interactionState(mode) === 'idle' &&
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
      notifyCommitted();
      return true;
    },
    abort,
    commit(publish: () => boolean) {
      if (!owns()) return false;
      if (!publish()) return false;
      s.revision++;
      abort();
      notifyCommitted();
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
  if (inputBlocked()) return;
  const owner = documentTarget();
  traversal = owner;
  return () => {
    if (traversal === owner) traversal = undefined;
  };
}
export function documentReadBlocked() {
  return documentWriteActive() || historyTraversalActive() || interactionState() !== 'idle';
}
