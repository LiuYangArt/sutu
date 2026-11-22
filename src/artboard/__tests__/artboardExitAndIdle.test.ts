/**
 * App exit (plan §5.7), idle capture while editing (§5.5) and the Web page-hide write, on
 * the real store, registry and workspace repo (GPU canvas and Tauri faked by the
 * persistence harness). A restart stands for the window being destroyed or the process
 * being killed: only what was already durable survives.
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

describe('idle capture while editing', () => {
  async function durableA(board: { boardId: string; itemA: string }) {
    const restarted = await restartApp();
    return (await readWorkspaceCanvases(restarted, board.boardId)).layers[board.itemA];
  }

  it('captures once the canvas is quiet and 30 s passed since entry', async () => {
    const app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    const capturesBefore = fakeCanvas.captureCount();
    fakeCanvas.stroke(board.bgA, px(64));

    await settle(25_000, 500);
    expect(fakeCanvas.captureCount()).toBe(capturesBefore);
    await settle(8_000, 500);
    expect(fakeCanvas.captureCount()).toBe(capturesBefore + 1);
    expect(app.store.getState().appMode).toBe('artboard-inline-edit');
    expectCanvasLayers(await durableA(board), { [board.bgA]: px(64) });
  });

  it('waits at least 30 s between captures and 2 s after the last stroke', async () => {
    const app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    const capturesBefore = fakeCanvas.captureCount();
    fakeCanvas.stroke(board.bgA, px(65));
    await settle(33_000, 500);
    expect(fakeCanvas.captureCount()).toBe(capturesBefore + 1);

    // Keep painting every second: no capture while strokes keep coming.
    for (let second = 0; second < 40; second += 1) {
      fakeCanvas.stroke(board.bgA, px(66));
      await settle(1_000, 500);
    }
    expect(fakeCanvas.captureCount()).toBe(capturesBefore + 1);
    await settle(3_000, 500);
    expect(fakeCanvas.captureCount()).toBe(capturesBefore + 2);
    expectCanvasLayers(await durableA(board), { [board.bgA]: px(66) });
  });

  it('does not capture a canvas nobody changed', async () => {
    const app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    const capturesBefore = fakeCanvas.captureCount();

    await settle(70_000, 1_000);

    expect(fakeCanvas.captureCount()).toBe(capturesBefore);
  });

  it('waits while a stroke or a free transform is in progress', async () => {
    const app = await bootApp();
    const board = await setupBoard(app);
    const { useTransformToolbarStore } = await import('@/stores/transformToolbar');
    await enterCanvas(app, board.itemA);
    const capturesBefore = fakeCanvas.captureCount();
    fakeCanvas.stroke(board.bgA, px(67));

    fakeCanvas.beginStroke();
    await settle(40_000, 1_000);
    expect(fakeCanvas.captureCount()).toBe(capturesBefore);
    fakeCanvas.endStroke();

    useTransformToolbarStore.setState({ isActive: true });
    await settle(10_000, 1_000);
    expect(fakeCanvas.captureCount()).toBe(capturesBefore);
    useTransformToolbarStore.setState({ isActive: false });

    await settle(3_000, 500);
    expect(fakeCanvas.captureCount()).toBe(capturesBefore + 1);
  });

  it('discards a capture during which the canvas was painted, then captures again', async () => {
    const app = await bootApp();
    const { hasPendingCapture } = await import('@/artboard/returnRuntime');
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    const versionBefore = app.registry.get(board.itemA)?.version;
    fakeCanvas.stroke(board.bgA, px(68));
    fakeCanvas.setCaptureDelay(400);
    for (let elapsed = 0; !hasPendingCapture(); elapsed += 100) {
      if (elapsed > 40_000) throw new Error('idle capture did not start');
      await settle(100, 100);
    }

    // A stroke lands while the idle capture reads the layers.
    fakeCanvas.stroke(board.bgA, px(69));
    await settle(500, 50);
    expect(hasPendingCapture()).toBe(false);
    expect(app.registry.get(board.itemA)?.version).toBe(versionBefore);

    await settle(4_000, 100);
    expect(app.registry.get(board.itemA)?.version).not.toBe(versionBefore);
    expectCanvasLayers(await durableA(board), { [board.bgA]: px(69) });
  });

  it('does not start the read-back when a stroke began during the composite read', async () => {
    const app = await bootApp();
    const { hasPendingCapture } = await import('@/artboard/returnRuntime');
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    const capturesBefore = fakeCanvas.captureCount();
    fakeCanvas.stroke(board.bgA, px(72));
    fakeCanvas.setDisplayCanvasDelay(400);
    fakeCanvas.takeLayerReads();
    for (let elapsed = 0; !hasPendingCapture(); elapsed += 100) {
      if (elapsed > 40_000) throw new Error('idle capture did not start');
      await settle(100, 100);
    }

    // Preparing the read-back would finish this stroke early.
    fakeCanvas.beginStroke();
    await settle(1_000, 50);

    expect(hasPendingCapture()).toBe(false);
    expect(fakeCanvas.takeLayerReads()).toEqual([]);
    expect(fakeCanvas.captureCount()).toBe(capturesBefore);
  });

  it('marks the canvas unsynced when an idle capture fails', async () => {
    const app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.stroke(board.bgA, px(70));
    fakeCanvas.failNextCapture();
    await settle(33_000, 500);
    expect(app.store.getState().itemSyncStatuses[board.itemA]?.cause).toBe('capture');

    // The next window succeeds and clears it.
    await settle(31_000, 500);
    expect(app.store.getState().itemSyncStatuses[board.itemA]).toBeUndefined();
    expectCanvasLayers(await durableA(board), { [board.bgA]: px(70) });
  });
});

describe('Web page hide', () => {
  it('captures the open canvas and writes the workspace without waiting 30 s', async () => {
    let app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.stroke(board.bgA, px(71));
    await settle(1_000, 500);

    await runUntilSettled(app.store.getState().persistBoardOnPageHide());

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(71) });
  });

  it('does not commit a floating edit: the stroke in progress is left out', async () => {
    const app = await bootApp();
    const board = await setupBoard(app);
    await enterCanvas(app, board.itemA);
    const capturesBefore = fakeCanvas.captureCount();
    fakeCanvas.beginStroke();

    await runUntilSettled(app.store.getState().persistBoardOnPageHide());

    expect(fakeCanvas.captureCount()).toBe(capturesBefore);
  });
});
