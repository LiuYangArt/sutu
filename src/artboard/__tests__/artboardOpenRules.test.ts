/**
 * Opening a `.sutu` file whose board is also in the workspace (plan §5.9 open rules), and
 * the shared load order (capture the open canvas first).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { failNextIndexedDbTransaction, getIndexedDbRecord } from '@/test/browserStorageMocks';
import type { BinaryPayload, ProjectDataV2 } from '@/platform/formats/types';
import type { WorkspaceSyncRecord } from '@/workspace/repo/artboardWorkspaceRepo';
import { chooseSutuOpenSource } from '@/artboard/sutuOpenSource';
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
const OTHER_PATH = 'C:/artboards/other.sutu';

afterEach(async () => {
  await shutdownHarness();
});

async function bootDesktop(): Promise<ArtboardHarnessApp> {
  fakeTauri.useRuntime('tauri');
  const app = await bootApp();
  fakeTauri.useRuntime('tauri');
  fakeTauri.setSaveDialogPath(SUTU_PATH);
  return app;
}

async function setupSavedBoard(app: ArtboardHarnessApp) {
  const { boardId, itemIds, backgroundLayerIds } = await createBoardWithCanvases(app, 2);
  const [itemA, itemB] = itemIds;
  const [bgA, bgB] = backgroundLayerIds;
  if (!itemA || !itemB || !bgA || !bgB) throw new Error('expected two canvases');
  expect(await explicitSave(app)).toBe(true);
  const durable = await readWorkspaceCanvases(app, boardId);
  const initialA = durable.layers[itemA]?.[bgA];
  const initialB = durable.layers[itemB]?.[bgB];
  if (!initialA || !initialB) throw new Error('expected both canvases in the workspace');
  return { boardId, itemA, itemB, bgA, bgB, initialA, initialB };
}

async function explicitSave(app: ArtboardHarnessApp, saveAs = false): Promise<boolean> {
  const saved = await runUntilSettled(
    app.store.getState().saveCurrentBoard(saveAs, 'all', 'explicit')
  );
  await settle(100);
  return saved;
}

async function drawAndReturn(
  app: ArtboardHarnessApp,
  itemId: string,
  layerId: string,
  tag: number
) {
  await enterCanvas(app, itemId);
  fakeCanvas.draw(layerId, px(tag));
  await returnToBoard(app);
}

async function openFile(app: ArtboardHarnessApp, path: string): Promise<void> {
  expect(await runUntilSettled(app.store.getState().openBoardFromPath(path))).toBe(true);
  await settle(600);
}

function readSyncRecord(boardId: string): WorkspaceSyncRecord | undefined {
  const record = getIndexedDbRecord('sutu-artboards', 'boards', boardId) as
    | { sync?: WorkspaceSyncRecord }
    | undefined;
  return record?.sync;
}

function toArray(bytes: BinaryPayload | undefined): number[] | null {
  if (bytes === undefined) return null;
  if (Array.isArray(bytes)) return bytes;
  return Array.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes);
}

function layerBytes(project: ProjectDataV2 | undefined, layerId: string): number[] | null {
  return toArray(project?.layers.find((layer) => layer.id === layerId)?.layerPngBytes);
}

describe('chooseSutuOpenSource', () => {
  const head = (sutuCommitId: string | null | undefined) => ({
    writerRevision: 3,
    sync: { boardVersion: 1, boardPersistedSutu: 1, sutuPath: SUTU_PATH, sutuCommitId, items: {} },
  });

  it('uses the file when the workspace does not have the board', () => {
    expect(chooseSutuOpenSource({ fileCommitId: 'c1', workspace: null })).toBe('file');
  });

  it('uses the workspace only when both commit ids are known and equal', () => {
    expect(chooseSutuOpenSource({ fileCommitId: 'c1', workspace: head('c1') })).toBe('workspace');
    expect(chooseSutuOpenSource({ fileCommitId: 'c2', workspace: head('c1') })).toBe(
      'file-after-backup'
    );
    expect(chooseSutuOpenSource({ fileCommitId: null, workspace: head(null) })).toBe(
      'file-after-backup'
    );
    expect(chooseSutuOpenSource({ fileCommitId: 'c1', workspace: head(undefined) })).toBe(
      'file-after-backup'
    );
    expect(
      chooseSutuOpenSource({ fileCommitId: 'c1', workspace: { writerRevision: 1, sync: null } })
    ).toBe('file-after-backup');
  });
});

describe('opening a .sutu file whose board is in the workspace', () => {
  it('keeps workspace edits when the file did not change since the last sync', async () => {
    let app = await bootDesktop();
    const board = await setupSavedBoard(app);
    await drawAndReturn(app, board.itemA, board.bgA, 101);

    app = await restartApp();
    await openFile(app, SUTU_PATH);
    expect(app.store.getState().sutuCommitId).toBe(fakeTauri.file(SUTU_PATH).commitId);
    expect(await runUntilSettled(app.repo.loadBoardBackup(board.boardId))).toBeNull();

    // Versions came back from the sync record: only the edited canvas is unsaved.
    expect(await explicitSave(app)).toBe(true);
    const requests = fakeTauri.saveRequests();
    expect(requests[requests.length - 1]).toMatchObject({
      path: SUTU_PATH,
      managedSnapshotWriteMode: 'dirty',
      snapshotItemIds: [board.itemA],
    });

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(101) });
    expectCanvasLayers(durable.layers[board.itemB], { [board.bgB]: board.initialB });
  });

  it('uses the file and backs up the workspace when the file was changed elsewhere', async () => {
    let app = await bootDesktop();
    const board = await setupSavedBoard(app);
    await drawAndReturn(app, board.itemA, board.bgA, 102);
    const saved = fakeTauri.file(SUTU_PATH);
    const fileProjectA = saved.managedSnapshots[board.itemA];
    if (!fileProjectA) throw new Error('expected canvas A in the file');
    fakeTauri.writeFileExternally(SUTU_PATH, {
      board: saved.board,
      managedSnapshots: {
        ...saved.managedSnapshots,
        [board.itemA]: {
          ...fileProjectA,
          layers: fileProjectA.layers.map((layer) =>
            layer.id === board.bgA ? { ...layer, layerPngBytes: px(103) } : layer
          ),
        },
      },
    });

    app = await restartApp();
    await openFile(app, SUTU_PATH);

    const backup = await runUntilSettled(app.repo.loadBoardBackup(board.boardId));
    expect(layerBytes(backup?.managedSnapshots[board.itemA], board.bgA)).toEqual(px(102));

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(103) });
    expectCanvasLayers(durable.layers[board.itemB], { [board.bgB]: board.initialB });
  });

  it('uses the file when its save succeeded but the sync record was not written', async () => {
    let app = await bootDesktop();
    const board = await setupSavedBoard(app);
    await drawAndReturn(app, board.itemA, board.bgA, 104);
    const syncedCommitId = readSyncRecord(board.boardId)?.sutuCommitId;

    // The .sutu write lands, the following sync record write does not (crash before retry).
    failNextIndexedDbTransaction();
    expect(await explicitSave(app)).toBe(true);
    const fileCommitId = fakeTauri.file(SUTU_PATH).commitId;
    expect(readSyncRecord(board.boardId)?.sutuCommitId).toBe(syncedCommitId);
    expect(syncedCommitId).not.toBe(fileCommitId);

    app = await restartApp();
    await openFile(app, SUTU_PATH);
    expect(app.store.getState().sutuCommitId).toBe(fileCommitId);
    expect(await runUntilSettled(app.repo.loadBoardBackup(board.boardId))).not.toBeNull();

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(104) });
  });

  it('uses the file without a backup when the workspace does not have the board', async () => {
    let app = await bootDesktop();
    const board = await setupSavedBoard(app);
    const saved = fakeTauri.file(SUTU_PATH);
    const otherBoardId = 'board-from-elsewhere';
    fakeTauri.writeFileExternally(OTHER_PATH, {
      board: {
        ...saved.board,
        boardId: otherBoardId,
        // A file from another machine: no workspace object ids of this workspace.
        items: saved.board.items.map((item) => ({
          ...item,
          source: { ...item.source, webObjectId: undefined },
        })),
      },
      managedSnapshots: saved.managedSnapshots,
    });

    app = await restartApp();
    await openFile(app, OTHER_PATH);
    expect(app.store.getState().currentBoard?.boardId).toBe(otherBoardId);
    expect(await runUntilSettled(app.repo.loadBoardBackup(otherBoardId))).toBeNull();

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, otherBoardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: board.initialA });
  });

  it('captures the open canvas before opening a file', async () => {
    let app = await bootDesktop();
    const board = await setupSavedBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(105));

    await openFile(app, SUTU_PATH);
    expect(app.store.getState().appMode).toBe('artboard-browse');
    expect(app.store.getState().linkedSession).toBeNull();

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(105) });
  });

  it('does not open a file while the open canvas cannot be read back', async () => {
    const app = await bootDesktop();
    const board = await setupSavedBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(106));
    fakeCanvas.failNextCapture();

    expect(await runUntilSettled(app.store.getState().openBoardFromPath(SUTU_PATH))).toBe(false);
    expect(app.store.getState().appMode).toBe('artboard-inline-edit');
    expect(fakeCanvas.layers()).toEqual([{ id: board.bgA, bytes: px(106) }]);
  });

  // Open question: Save As keeps the boardId, so two files share one workspace board. The
  // sync record follows the last saved file; opening the other one takes the file and
  // replaces the single backup. This test pins the current behavior.
  it('treats the other file of a Save As pair as changed elsewhere', async () => {
    let app = await bootDesktop();
    const board = await setupSavedBoard(app);
    fakeTauri.setSaveDialogPath(SUTU_COPY_PATH);
    expect(await explicitSave(app, true)).toBe(true);
    expect(fakeTauri.file(SUTU_COPY_PATH).board.boardId).toBe(board.boardId);

    app = await restartApp();
    await openFile(app, SUTU_PATH);
    expect(app.store.getState().currentBoardPath).toBe(SUTU_PATH);
    expect(await runUntilSettled(app.repo.loadBoardBackup(board.boardId))).not.toBeNull();
  });
});
