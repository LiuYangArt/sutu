/**
 * Regression tests for the artboard persistence plan
 * (`docs/plans/2026-11-22-artboard-persistence-refactor-plan.md`, §3.2).
 *
 * Each test is named after its issue number. Tests for issues that are not fixed yet use
 * `it.fails` and name the plan step (§8) expected to fix them; when that step lands the
 * `.fails` marker is removed. Acceptance is "restart, reload, compare every layer".
 *
 * Status after step 5: #1-#11, #13-#15 pass; #12 (step 6) is still a known bug. #10 and
 * #13 were planned for steps 6 and 4 but the step 3 save path already fixes them.
 *
 * Issues covered elsewhere:
 * - #1 at the capture level: `projectBridge.test.ts`.
 * - #4: `src-tauri/src/workspace/sutu_file_tests.rs` (Rust: a layer saved with full pixels
 *   drops its tile heads); the frontend side is in `artboardNavigationSave.test.ts`.
 * - #5: `src-tauri/src/workspace/sutu_checkpoints_tests.rs` (Rust: tile heads are folded
 *   into layer bases before a checkpoint).
 * - Navigation and explicit `.sutu` save behavior: `artboardNavigationSave.test.ts`.
 * - `.sutu` open rules (#9 and the other cases of plan §5.9): `artboardOpenRules.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { failNextIndexedDbTransaction, getIndexedDbRecord } from '@/test/browserStorageMocks';
import type { ProjectDataV2 } from '@/platform/formats/types';
import {
  BLANK_LAYER_PNG,
  bootApp,
  createBoardWithCanvases,
  enterCanvas,
  expectCanvasLayers,
  fakeCanvas,
  fakeIo,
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

/**
 * Known open issues are expected to fail. Set `ARTBOARD_SHOW_KNOWN_BUGS=1` to run them as
 * plain tests and see the actual assertion failure (used to check they fail for the
 * intended reason, not because of a broken setup).
 */
const testEnv = (globalThis as { process?: { env: Record<string, string | undefined> } }).process
  ?.env;
const knownBug = testEnv?.ARTBOARD_SHOW_KNOWN_BUGS === '1' ? it : it.fails;

afterEach(async () => {
  await shutdownHarness();
});

interface TwoCanvasBoard {
  boardId: string;
  itemA: string;
  itemB: string;
  bgA: string;
  bgB: string;
  initialA: number[];
  initialB: number[];
}

async function setupTwoCanvasBoard(app: ArtboardHarnessApp): Promise<TwoCanvasBoard> {
  const { boardId, itemIds, backgroundLayerIds } = await createBoardWithCanvases(app, 2);
  const [itemA, itemB] = itemIds;
  const [bgA, bgB] = backgroundLayerIds;
  if (!itemA || !itemB || !bgA || !bgB) throw new Error('expected two canvases');
  const durable = await readWorkspaceCanvases(app, boardId);
  const initialA = durable.layers[itemA]?.[bgA];
  const initialB = durable.layers[itemB]?.[bgB];
  if (!initialA || !initialB) throw new Error('expected both canvases in the workspace');
  return { boardId, itemA, itemB, bgA, bgB, initialA, initialB };
}

async function explicitSave(app: ArtboardHarnessApp): Promise<void> {
  const saved = await runUntilSettled(
    app.store.getState().saveCurrentBoard(false, 'all', 'explicit')
  );
  if (!saved) throw new Error('explicit save failed');
  await settle(100);
}

function fileLayer(path: string, itemId: string, layerId: string): number[] | null {
  const snapshot: ProjectDataV2 | undefined = fakeTauri.file(path).managedSnapshots[itemId];
  const bytes = snapshot?.layers.find((layer) => layer.id === layerId)?.layerPngBytes;
  return bytes ? Array.from(bytes as ArrayLike<number>) : null;
}

function storedLayer(app: ArtboardHarnessApp, itemId: string): number[] | null {
  const objectId = app.store.getState().currentBoard?.items.find((item) => item.id === itemId)
    ?.source.webObjectId;
  if (!objectId) throw new Error(`expected a workspace object id for ${itemId}`);
  const record = getIndexedDbRecord('sutu-artboards', 'objects', objectId) as
    | { project: ProjectDataV2 }
    | undefined;
  const bytes = record?.project.layers[0]?.layerPngBytes;
  return bytes ? Array.from(bytes as ArrayLike<number>) : null;
}

describe('artboard persistence regressions (plan §3.2)', () => {
  it('#1 keeps Background pixels drawn before switching to another canvas', async () => {
    let app = await bootApp();
    const board = await setupTwoCanvasBoard(app);

    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(1));
    await returnToBoard(app);
    await enterCanvas(app, board.itemB);
    fakeCanvas.draw(board.bgB, px(2));
    await returnToBoard(app);
    await enterCanvas(app, board.itemA);
    expect(fakeCanvas.layers()).toEqual([{ id: board.bgA, bytes: px(1) }]);
    await returnToBoard(app);

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(1) });
    expectCanvasLayers(durable.layers[board.itemB], { [board.bgB]: px(2) });
  });

  it('#2 an internal workspace save keeps the canvas pending for the next .sutu save', async () => {
    fakeTauri.useRuntime('tauri');
    let app = await bootApp();
    fakeTauri.useRuntime('tauri');
    fakeTauri.setSaveDialogPath(SUTU_PATH);
    const board = await setupTwoCanvasBoard(app);
    await explicitSave(app);
    expect(fileLayer(SUTU_PATH, board.itemA, board.bgA)).toEqual(board.initialA);

    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(21));
    await returnToBoard(app);
    await explicitSave(app);

    app = await restartApp();
    expect(fileLayer(SUTU_PATH, board.itemA, board.bgA)).toEqual(px(21));
    expect(fileLayer(SUTU_PATH, board.itemB, board.bgB)).toEqual(board.initialB);
  });

  it('#3 a save finishing late does not revert a canvas captured while it ran', async () => {
    let app = await bootApp();
    const board = await setupTwoCanvasBoard(app);
    fakeIo.delayWorkspaceRepo(app, 3000);

    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(31));
    await returnToBoard(app);
    // The workspace write for A is still in flight while B is edited and captured.
    expect(storedLayer(app, board.itemA)).toEqual(board.initialA);
    await enterCanvas(app, board.itemB);
    fakeCanvas.draw(board.bgB, px(32));
    await returnToBoard(app);
    await settle(15000, 50);

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(31) });
    expectCanvasLayers(durable.layers[board.itemB], { [board.bgB]: px(32) });
  });

  it('#6 entering a canvas after a checkpoint restore shows the checkpoint content', async () => {
    fakeTauri.useRuntime('tauri');
    let app = await bootApp();
    fakeTauri.useRuntime('tauri');
    fakeTauri.setSaveDialogPath(SUTU_PATH);
    const board = await setupTwoCanvasBoard(app);
    await explicitSave(app);
    const savedFile = fakeTauri.file(SUTU_PATH);
    const checkpointA = structuredClone(savedFile.managedSnapshots[board.itemA]);
    const checkpointLayer = checkpointA?.layers[0];
    if (!checkpointA || !checkpointLayer) throw new Error('expected canvas A in the file');
    checkpointLayer.layerPngBytes = px(60);
    fakeTauri.putCheckpoint('checkpoint-1', {
      board: savedFile.board,
      managedSnapshots: { ...savedFile.managedSnapshots, [board.itemA]: checkpointA },
    });

    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(61));
    await returnToBoard(app);
    const restored = await runUntilSettled(
      app.store.getState().restoreCurrentBoardCheckpoint('checkpoint-1')
    );
    expect(restored).toBe(true);
    await settle(600);

    await enterCanvas(app, board.itemA);
    expect(fakeCanvas.layers()).toEqual([{ id: board.bgA, bytes: px(60) }]);
    await returnToBoard(app);

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(60) });
  });

  it('#7 every return to the board captures the canvas, edited or not', async () => {
    let app = await bootApp();
    const board = await setupTwoCanvasBoard(app);

    await enterCanvas(app, board.itemA);
    const capturesBefore = fakeCanvas.captureCount();
    await returnToBoard(app);
    expect(fakeCanvas.captureCount()).toBe(capturesBefore + 1);

    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(71));
    await returnToBoard(app);
    expect(fakeCanvas.captureCount()).toBe(capturesBefore + 2);

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(71) });
  });

  it('#8 a crash right after deleting a canvas leaves a consistent workspace', async () => {
    let app = await bootApp();
    const board = await setupTwoCanvasBoard(app);

    app.store.getState().selectItem(board.itemB);
    const deleted = await runUntilSettled(app.store.getState().deleteSelected());
    expect(deleted).toBe(true);

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    for (const itemId of durable.itemIds) {
      expect(durable.layers[itemId], `board item ${itemId} has no canvas object`).toBeDefined();
    }
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: board.initialA });
  });

  it('#9 opening an unchanged .sutu keeps workspace edits not yet saved to it', async () => {
    fakeTauri.useRuntime('tauri');
    let app = await bootApp();
    fakeTauri.useRuntime('tauri');
    fakeTauri.setSaveDialogPath(SUTU_PATH);
    const board = await setupTwoCanvasBoard(app);
    await explicitSave(app);

    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(91));
    await returnToBoard(app);

    app = await restartApp();
    const opened = await runUntilSettled(app.store.getState().openBoardFromPath(SUTU_PATH));
    expect(opened).toBe(true);
    await settle(600);

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(91) });
  });

  it('#10 closing the app from inside a canvas keeps the last strokes', async () => {
    let app = await bootApp();
    const board = await setupTwoCanvasBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(101));
    // Real captures read back the GPU and encode PNGs, so they take a few frames.
    fakeCanvas.setCaptureDelay(10);

    await runUntilSettled(
      app.flushArtboardForExit({
        hasBoard: true,
        flushBoard: app.store.getState().flushBoardForExit,
        runAutoSaveTick: async () => {
          throw new Error('canvas-only autosave must not run for an artboard');
        },
      })
    );
    // Exit does not leave the canvas; the window is destroyed instead.
    expect(app.store.getState().appMode).toBe('artboard-inline-edit');

    // The window is destroyed right after the flush resolves.
    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(101) });
  });

  it('#11 leaving a canvas before its layers loaded keeps the saved content', async () => {
    let app = await bootApp();
    const board = await setupTwoCanvasBoard(app);
    fakeCanvas.blockHydration();

    await enterCanvas(app, board.itemA);
    expect(app.store.getState().canvasEntryState).not.toBe('ready');
    expect(fakeCanvas.layers()).toEqual([{ id: board.bgA, bytes: null }]);
    await returnToBoard(app);

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: board.initialA });
    expect(durable.layers[board.itemA]?.[board.bgA]).not.toEqual(BLANK_LAYER_PNG);
  });

  knownBug(
    '#12 [step 6] a crash while editing loses at most the last 30 s of strokes',
    async () => {
      let app = await bootApp();
      const board = await setupTwoCanvasBoard(app);
      await enterCanvas(app, board.itemA);
      fakeCanvas.draw(board.bgA, px(121));
      // Step 6 must also signal the end of the stroke here once idle capture exists.
      await settle(61_000, 500);

      app = await restartApp();
      const durable = await readWorkspaceCanvases(app, board.boardId);
      expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(121) });
    }
  );

  it('#13 an internal workspace save keeps the .sutu session', async () => {
    fakeTauri.useRuntime('tauri');
    const app = await bootApp();
    fakeTauri.useRuntime('tauri');
    fakeTauri.setSaveDialogPath(SUTU_PATH);
    const board = await setupTwoCanvasBoard(app);
    await explicitSave(app);
    const session = app.store.getState().sutuSession;
    expect(session?.activeCommitId).toBe(fakeTauri.file(SUTU_PATH).commitId);

    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(131));
    await returnToBoard(app);

    expect(app.store.getState().sutuSession).toEqual(session);
  });

  it('#14 the workspace stores layer PNGs as Uint8Array', async () => {
    const app = await bootApp();
    const board = await setupTwoCanvasBoard(app);
    const objectId = app.store
      .getState()
      .currentBoard?.items.find((item) => item.id === board.itemA)?.source.webObjectId;
    if (!objectId) throw new Error('expected a workspace object id');

    const record = getIndexedDbRecord('sutu-artboards', 'objects', objectId) as
      | { project: ProjectDataV2 }
      | undefined;
    // The IndexedDB mock clones through another realm, so check the tag, not the prototype.
    expect(Object.prototype.toString.call(record?.project.layers[0]?.layerPngBytes)).toBe(
      '[object Uint8Array]'
    );
  });

  it('#15 a failed autosave is visible on the canvas', async () => {
    const app = await bootApp();
    const board = await setupTwoCanvasBoard(app);
    await runUntilSettled(app.store.getState().createCanvasFromBoard());
    const newItemId = app.store.getState().selectedItemId;
    if (!newItemId || newItemId === board.itemA || newItemId === board.itemB) {
      throw new Error('expected a new canvas');
    }

    failNextIndexedDbTransaction();
    await settle(600);

    expect(app.store.getState().itemSyncStatuses[newItemId]?.state).toBe('unsynced');
  });
});

describe('artboard persistence across loads and restarts', () => {
  it('keeps edits made after a startup restore (second generation)', async () => {
    let app = await bootApp();
    const board = await setupTwoCanvasBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(41));
    await returnToBoard(app);

    app = await restartApp();
    expect(await runUntilSettled(app.store.getState().restoreOnStartup())).toBe(true);
    await enterCanvas(app, board.itemA);
    expect(fakeCanvas.layers()).toEqual([{ id: board.bgA, bytes: px(41) }]);
    fakeCanvas.draw(board.bgA, px(42));
    await returnToBoard(app);
    await enterCanvas(app, board.itemB);
    fakeCanvas.draw(board.bgB, px(43));
    await returnToBoard(app);

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(42) });
    expectCanvasLayers(durable.layers[board.itemB], { [board.bgB]: px(43) });
  });

  it('keeps edits made after opening a .sutu file', async () => {
    fakeTauri.useRuntime('tauri');
    let app = await bootApp();
    fakeTauri.useRuntime('tauri');
    fakeTauri.setSaveDialogPath(SUTU_PATH);
    const board = await setupTwoCanvasBoard(app);
    await explicitSave(app);

    app = await restartApp();
    expect(await runUntilSettled(app.store.getState().openBoardFromPath(SUTU_PATH))).toBe(true);
    await settle(600);
    await enterCanvas(app, board.itemA);
    expect(fakeCanvas.layers()).toEqual([{ id: board.bgA, bytes: board.initialA }]);
    fakeCanvas.draw(board.bgA, px(44));
    await returnToBoard(app);

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(44) });
    expectCanvasLayers(durable.layers[board.itemB], { [board.bgB]: board.initialB });
  });

  it('keeps the first board and the edits of a board created after it', async () => {
    let app = await bootApp();
    const first = await setupTwoCanvasBoard(app);
    await enterCanvas(app, first.itemA);
    fakeCanvas.draw(first.bgA, px(45));
    await returnToBoard(app);

    const second = await setupTwoCanvasBoard(app);
    await enterCanvas(app, second.itemA);
    fakeCanvas.draw(second.bgA, px(46));
    await returnToBoard(app);

    app = await restartApp();
    const durableFirst = await readWorkspaceCanvases(app, first.boardId);
    const durableSecond = await readWorkspaceCanvases(app, second.boardId);
    expectCanvasLayers(durableFirst.layers[first.itemA], { [first.bgA]: px(45) });
    expectCanvasLayers(durableSecond.layers[second.itemA], { [second.bgA]: px(46) });
  });

  it('keeps edits made after a checkpoint restore', async () => {
    fakeTauri.useRuntime('tauri');
    let app = await bootApp();
    fakeTauri.useRuntime('tauri');
    fakeTauri.setSaveDialogPath(SUTU_PATH);
    const board = await setupTwoCanvasBoard(app);
    await explicitSave(app);
    const savedFile = fakeTauri.file(SUTU_PATH);
    fakeTauri.putCheckpoint('checkpoint-2', {
      board: savedFile.board,
      managedSnapshots: savedFile.managedSnapshots,
    });

    expect(
      await runUntilSettled(app.store.getState().restoreCurrentBoardCheckpoint('checkpoint-2'))
    ).toBe(true);
    await enterCanvas(app, board.itemB);
    fakeCanvas.draw(board.bgB, px(47));
    await returnToBoard(app);

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: board.initialA });
    expectCanvasLayers(durable.layers[board.itemB], { [board.bgB]: px(47) });
  });

  it('retries a failed workspace save and keeps the canvas dirty until it succeeds', async () => {
    let app = await bootApp();
    const board = await setupTwoCanvasBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.draw(board.bgA, px(48));
    failNextIndexedDbTransaction();
    await returnToBoard(app);

    expect(app.store.getState().itemSyncStatuses[board.itemA]?.state).toBe('unsynced');
    expect(app.registry.isDirty('workspace')).toBe(true);
    await settle(1500, 50);
    expect(app.store.getState().itemSyncStatuses[board.itemA]).toBeUndefined();
    expect(app.registry.isDirty('workspace')).toBe(false);

    app = await restartApp();
    const durable = await readWorkspaceCanvases(app, board.boardId);
    expectCanvasLayers(durable.layers[board.itemA], { [board.bgA]: px(48) });
  });
});
