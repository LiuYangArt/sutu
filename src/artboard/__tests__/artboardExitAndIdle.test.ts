/**
 * App exit (plan §5.7) on the real store, registry and workspace repo (GPU canvas and
 * Tauri faked by the persistence harness). A restart right after the flush stands for the
 * window being destroyed: only what the flush made durable survives.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { failNextIndexedDbTransaction } from '@/test/browserStorageMocks';
import {
  bootApp,
  createBoardWithCanvases,
  enterCanvas,
  expectCanvasLayers,
  fakeCanvas,
  px,
  readWorkspaceCanvases,
  restartApp,
  runUntilSettled,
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

afterEach(async () => {
  await shutdownHarness();
});

async function setupBoard(app: ArtboardHarnessApp) {
  const { boardId, itemIds, backgroundLayerIds } = await createBoardWithCanvases(app, 2);
  const [itemA, itemB] = itemIds;
  const [bgA, bgB] = backgroundLayerIds;
  if (!itemA || !itemB || !bgA || !bgB) throw new Error('expected two canvases');
  const durable = await readWorkspaceCanvases(app, boardId);
  const initialA = durable.layers[itemA]?.[bgA];
  if (!initialA) throw new Error('expected canvas A in the workspace');
  return { boardId, itemA, itemB, bgA, bgB, initialA };
}

async function exitApp(app: ArtboardHarnessApp): Promise<void> {
  await runUntilSettled(
    app.flushArtboardForExit({
      hasBoard: true,
      flushBoard: app.store.getState().flushBoardForExit,
      runAutoSaveTick: async () => {
        throw new Error('canvas-only autosave must not run for an artboard');
      },
    })
  );
}

describe('app exit', () => {
  it('waits for a return capture still in flight', async () => {
    let app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(61));
    fakeCanvas.setCaptureDelay(50);
    // Return starts the capture in the background; exit follows before it finished.
    await app.store.getState().returnToBoard();
    expect(app.store.getState().appMode).toBe('artboard-browse');

    await exitApp(app);

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(61) });
  });

  it('does not capture a canvas whose layers are still loading', async () => {
    let app = await bootApp();
    const board = await setupBoard(app);
    fakeCanvas.blockHydration();
    await enterCanvas(app, board.itemA);
    expect(app.store.getState().canvasEntryState).not.toBe('ready');
    const capturesBefore = fakeCanvas.captureCount();

    await exitApp(app);

    expect(fakeCanvas.captureCount()).toBe(capturesBefore);
    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: board.initialA });
  });

  it('fails when the workspace write fails, and a retry succeeds', async () => {
    let app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(62));

    failNextIndexedDbTransaction();
    await expect(exitApp(app)).rejects.toThrow();
    expect(app.store.getState().appMode).toBe('artboard-inline-edit');

    await exitApp(app);
    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(62) });
  });

  it('fails while an earlier capture of another canvas is still unread', async () => {
    const app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(63));
    fakeCanvas.failNextCapture();
    await runUntilSettled(app.store.getState().returnToBoard());
    expect(app.store.getState().itemSyncStatuses[board.itemA]?.cause).toBe('capture');

    await expect(exitApp(app)).rejects.toThrow('could not be read back');
  });
});
