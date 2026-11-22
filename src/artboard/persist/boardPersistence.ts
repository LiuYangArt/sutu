import { canvasContentRegistry } from '@/artboard/content/canvasContentRegistry';
import { createPersistLane, type PersistLane } from '@/artboard/persist/persistScheduler';
import { writeWorkspace, type WorkspaceWriteContext } from '@/artboard/persist/workspaceTarget';
import { hasPendingCapture } from '@/artboard/returnRuntime';

/**
 * Owns the workspace save lane for the loaded board. The store registers a host that
 * reports the live board and receives sync status updates; content and dirty state come
 * from the content registry.
 */
export interface BoardPersistenceHost {
  readContext: () => WorkspaceWriteContext;
  /** Workspace now holds every listed canvas at its current version. */
  onWorkspaceSynced: (syncedItemIds: string[]) => void;
  /** A workspace write failed; `unsyncedItemIds` are still only in memory. */
  onWorkspaceFailed: (unsyncedItemIds: string[], error: unknown) => void;
}

const WORKSPACE_RETRY_DELAYS_MS = [1000, 2000, 4000] as const;
/** Debounce for board document edits (transforms, viewport, selection). */
export const BOARD_EDIT_SAVE_DEBOUNCE_MS = 400;

let host: BoardPersistenceHost | null = null;
/** Write the sync record even when no content is dirty (after a `.sutu` save). */
let syncRecordStale = false;

function requireHost(): BoardPersistenceHost {
  if (!host) throw new Error('[artboard] Board persistence host is not configured');
  return host;
}

function listWorkspaceDirtyItemIds(): string[] {
  if (canvasContentRegistry.getBoardId() === null) return [];
  return canvasContentRegistry.collectDirty('workspace').items.map((item) => item.itemId);
}

const workspaceLane: PersistLane = createPersistLane({
  run: async () => {
    const activeHost = requireHost();
    const force = syncRecordStale;
    syncRecordStale = false;
    try {
      await writeWorkspace({
        registry: canvasContentRegistry,
        readContext: activeHost.readContext,
        force,
      });
    } catch (error) {
      if (force) syncRecordStale = true;
      throw error;
    }
    const synced = canvasContentRegistry
      .listEntries()
      .filter((entry) => entry.persisted.workspace >= entry.version)
      .map((entry) => entry.itemId);
    activeHost.onWorkspaceSynced(synced);
  },
  retryDelaysMs: WORKSPACE_RETRY_DELAYS_MS,
  onError: (error) => {
    console.error('[artboard] workspace save failed', error);
    host?.onWorkspaceFailed(listWorkspaceDirtyItemIds(), error);
  },
});

export function configureBoardPersistence(nextHost: BoardPersistenceHost): void {
  host = nextHost;
}

export function requestWorkspaceSave(debounceMs = 0): void {
  workspaceLane.request({ debounceMs });
}

/** Write pending workspace changes now; rejects when the write fails. */
export async function flushWorkspace(): Promise<void> {
  await workspaceLane.flush();
}

/** The `.sutu` versions changed: rewrite the workspace sync record that stores them. */
export function markWorkspaceSyncRecordStale(): void {
  syncRecordStale = true;
  workspaceLane.request({ debounceMs: 0 });
}

/** Drop pending timers and retries before another board replaces the loaded one. */
export function cancelPendingWorkspaceSaves(): void {
  workspaceLane.cancelPending();
  syncRecordStale = false;
}

export function isBoardPersistenceIdle(): boolean {
  return workspaceLane.isIdle() && !hasPendingCapture();
}
