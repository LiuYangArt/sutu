/**
 * Canvas navigation and explicit save behavior on the real store, registry and workspace
 * repo (GPU canvas and Tauri faked by the persistence harness).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getIndexedDbRecord } from '@/test/browserStorageMocks';
import type { WorkspaceSyncRecord } from '@/workspace/repo/artboardWorkspaceRepo';
import {
  bootApp,
  createBoardWithCanvases,
  enterCanvas,
  expectCanvasLayers,
  fakeCanvas,
  fakeTauri,
  px,
  readWorkspaceCanvases,
  restartApp,
  returnToBoard,
  runUntilSettled,
  settle,
  shutdownHarness,
  type ArtboardHarnessApp,
} from './harness/artboardPersistHarness';

vi.mock('@/artboard/projectBridge', async (importOriginal) => {
  const { createProjectBridgeMock } = await import('./harness/artboardPersistHarness');
  return createProjectBridgeMock(await importOriginal());
});
vi.mock('@/stores/fileCanvasExport', async (importOriginal) => {
  const { createFileCanvasExportMock } = await import('./harness/artboardPersistHarness');
  return createFileCanvasExportMock(await importOriginal());
});
vi.mock('@/platform/adapter', async (importOriginal) => {
  const { createAdapterMock } = await import('./harness/artboardPersistHarness');
  return createAdapterMock(await importOriginal());
});

const SUTU_PATH = 'C:/artboards/board.sutu';
const SUTU_COPY_PATH = 'C:/artboards/board-copy.sutu';

afterEach(async () => {
  await shutdownHarness();
});

async function setupBoard(app: ArtboardHarnessApp) {
  const { boardId, itemIds, backgroundLayerIds } = await createBoardWithCanvases(app, 2);
  const [itemA, itemB] = itemIds;
  const [bgA] = backgroundLayerIds;
  if (!itemA || !itemB || !bgA) throw new Error('expected two canvases');
  const durable = await readWorkspaceCanvases(app, boardId);
  const initialA = durable.layers[itemA]?.[bgA];
  if (!initialA) throw new Error('expected canvas A in the workspace');
  return { boardId, itemA, itemB, bgA, initialA };
}

async function explicitSave(app: ArtboardHarnessApp, saveAs = false): Promise<boolean> {
  const saved = await runUntilSettled(
    app.store.getState().saveCurrentBoard(saveAs, 'all', 'explicit')
  );
  await settle(100);
  return saved;
}

describe('canvas navigation', () => {
  it('switches to the board before the capture finishes', async () => {
    const app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(81));
    fakeCanvas.setCaptureDelay(50);
    const versionBefore = app.registry.get(board.itemA)?.version;

    expect(await app.store.getState().returnToBoard()).toBe(true);
    expect(app.store.getState().appMode).toBe('artboard-browse');
    expect(app.store.getState().linkedSession).toBeNull();
    expect(app.registry.get(board.itemA)?.version).toBe(versionBefore);

    await settle(200);
    expect(app.registry.get(board.itemA)?.version).toBeGreaterThan(versionBefore ?? 0);
  });

  it('keeps a viewport changed inside the canvas', async () => {
    const app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    app.store.getState().setViewport({ scale: 2, offsetX: 10, offsetY: 20 });
    await returnToBoard(app);

    expect(app.store.getState().currentBoard?.viewport).toEqual({
      scale: 2,
      offsetX: 10,
      offsetY: 20,
    });
  });

  it('marks a canvas unsynced when its capture fails and keeps the strokes on the GPU', async () => {
    let app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(82));
    fakeCanvas.failNextCapture();
    await returnToBoard(app);

    expect(app.store.getState().appMode).toBe('artboard-browse');
    expect(app.store.getState().itemSyncStatuses[board.itemA]?.state).toBe('unsynced');

    // The resident canvas still holds the strokes, so re-entering must not reload it.
    await enterCanvas(app, board.itemA);
    expect(fakeCanvas.layers()).toEqual([{ id: board.bgA, bytes: px(82) }]);
    await returnToBoard(app);
    expect(app.store.getState().itemSyncStatuses[board.itemA]).toBeUndefined();

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(82) });
  });

  it('loads a canvas the registry unloaded back from the workspace', async () => {
    const app = await bootApp();
    const board = await setupBoard(app);
    app.registry.evictClean(0);
    expect(app.registry.get(board.itemA)?.snapshot).toBeNull();

    await enterCanvas(app, board.itemA);
    expect(app.store.getState().canvasEntryState).toBe('ready');
    expect(fakeCanvas.layers()).toEqual([{ id: board.bgA, bytes: board.initialA }]);
  });

  it('captures the open canvas on an explicit save and stays in the canvas', async () => {
    let app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(83));

    expect(await explicitSave(app)).toBe(true);
    expect(app.store.getState().appMode).toBe('artboard-inline-edit');

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(83) });
  });
});

describe('startup and exit', () => {
  it('restores a new board that was never entered after a restart', async () => {
    let app = await bootApp();
    const board = await setupBoard(app);

    app = await restartApp();
    expect(await runUntilSettled(app.store.getState().restoreOnStartup())).toBe(true);
    expect(app.store.getState().currentBoard?.boardId).toBe(board.boardId);
    expect(app.store.getState().currentBoard?.items.map((item) => item.id)).toEqual([
      board.itemA,
      board.itemB,
    ]);
  });

  it('stops exit when the open canvas cannot be read back', async () => {
    const app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(86));
    fakeCanvas.failNextCapture();

    await expect(
      runUntilSettled(
        app.flushArtboardForExit({
          hasBoard: true,
          flushBoard: app.store.getState().flushBoardForExit,
          runAutoSaveTick: async () => {
            throw new Error('canvas-only autosave must not run for an artboard');
          },
        })
      )
    ).rejects.toThrow('GPU readback failed');
    expect(app.store.getState().itemSyncStatuses[board.itemA]?.cause).toBe('capture');
    expect(app.store.getState().appMode).toBe('artboard-inline-edit');
    expect(fakeCanvas.layers()).toEqual([{ id: board.bgA, bytes: px(86) }]);
  });
});

describe('explicit .sutu save', () => {
  it('asks for a path on the first save and writes nothing when cancelled', async () => {
    fakeTauri.useRuntime('tauri');
    const app = await bootApp();
    fakeTauri.useRuntime('tauri');
    fakeTauri.setSaveDialogPath(null);
    await setupBoard(app);

    expect(await explicitSave(app)).toBe(false);
    expect(fakeTauri.saveRequests()).toEqual([]);
    expect(app.store.getState().isSaving).toBe(false);
  });

  it('writes every canvas to a new file and only changed canvases to the same file', async () => {
    fakeTauri.useRuntime('tauri');
    const app = await bootApp();
    fakeTauri.useRuntime('tauri');
    fakeTauri.setSaveDialogPath(SUTU_PATH);
    const board = await setupBoard(app);
    const bothItems = [board.itemA, board.itemB].sort();

    expect(await explicitSave(app)).toBe(true);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(84));
    await returnToBoard(app);
    expect(await explicitSave(app)).toBe(true);
    expect(await explicitSave(app)).toBe(true);
    fakeTauri.setSaveDialogPath(SUTU_COPY_PATH);
    expect(await explicitSave(app, true)).toBe(true);

    expect(
      fakeTauri.saveRequests().map(({ path, managedSnapshotWriteMode, snapshotItemIds }) => ({
        path,
        managedSnapshotWriteMode,
        snapshotItemIds,
      }))
    ).toEqual([
      { path: SUTU_PATH, managedSnapshotWriteMode: 'all', snapshotItemIds: bothItems },
      { path: SUTU_PATH, managedSnapshotWriteMode: 'dirty', snapshotItemIds: [board.itemA] },
      { path: SUTU_PATH, managedSnapshotWriteMode: 'dirty', snapshotItemIds: [] },
      { path: SUTU_COPY_PATH, managedSnapshotWriteMode: 'all', snapshotItemIds: bothItems },
    ]);
    expect(fakeTauri.saveRequests().every((request) => request.bytesArePlainArrays)).toBe(true);
    // Full layer PNGs only: Rust replaces each written layer and drops its old tile heads.
    expect(
      fakeTauri
        .saveRequests()
        .every((request) => !request.hasDirtyTiles && request.layerPixelsComplete)
    ).toBe(true);
    expect(app.store.getState().currentBoardPath).toBe(SUTU_COPY_PATH);
  });

  it('remembers after a restart which canvases the file already holds', async () => {
    fakeTauri.useRuntime('tauri');
    let app = await bootApp();
    fakeTauri.useRuntime('tauri');
    fakeTauri.setSaveDialogPath(SUTU_PATH);
    const board = await setupBoard(app);
    expect(await explicitSave(app)).toBe(true);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(85));
    await returnToBoard(app);

    app = await restartApp();
    expect(await runUntilSettled(app.store.getState().restoreOnStartup())).toBe(true);
    expect(await explicitSave(app)).toBe(true);

    const requests = fakeTauri.saveRequests();
    const last = requests[requests.length - 1];
    expect(last).toMatchObject({
      path: SUTU_PATH,
      managedSnapshotWriteMode: 'dirty',
      snapshotItemIds: [board.itemA],
    });
  });

  it('stores the file commit of the last save in the workspace sync record', async () => {
    fakeTauri.useRuntime('tauri');
    let app = await bootApp();
    fakeTauri.useRuntime('tauri');
    fakeTauri.setSaveDialogPath(SUTU_PATH);
    const board = await setupBoard(app);
    expect(await explicitSave(app)).toBe(true);
    const savedCommitId = fakeTauri.file(SUTU_PATH).commitId;
    expect(app.store.getState().sutuCommitId).toBe(savedCommitId);
    expect(readSyncRecord(board.boardId)?.sutuCommitId).toBe(savedCommitId);

    // A later internal save rewrites the record and must keep the commit id.
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(87));
    await returnToBoard(app);
    expect(readSyncRecord(board.boardId)?.sutuCommitId).toBe(savedCommitId);

    app = await restartApp();
    expect(await runUntilSettled(app.store.getState().restoreOnStartup())).toBe(true);
    expect(app.store.getState().sutuCommitId).toBe(savedCommitId);
  });

  it('takes the commit id from the file when opening it', async () => {
    fakeTauri.useRuntime('tauri');
    let app = await bootApp();
    fakeTauri.useRuntime('tauri');
    fakeTauri.setSaveDialogPath(SUTU_PATH);
    const board = await setupBoard(app);
    expect(await explicitSave(app)).toBe(true);

    app = await restartApp();
    expect(await runUntilSettled(app.store.getState().openBoardFromPath(SUTU_PATH))).toBe(true);
    await settle(100);
    const fileCommitId = fakeTauri.file(SUTU_PATH).commitId;
    expect(app.store.getState().sutuCommitId).toBe(fileCommitId);
    expect(readSyncRecord(board.boardId)?.sutuCommitId).toBe(fileCommitId);
  });
});

function readSyncRecord(boardId: string): WorkspaceSyncRecord | undefined {
  const record = getIndexedDbRecord('sutu-artboards', 'boards', boardId) as
    | { sync?: WorkspaceSyncRecord }
    | undefined;
  return record?.sync;
}
