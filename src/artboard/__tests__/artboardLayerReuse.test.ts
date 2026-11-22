/**
 * Layer PNG reuse between captures (plan §5.10) on the real store, registry and
 * workspace repo. Captures are triggered with an explicit save, which captures the open
 * canvas in place. Every check ends with "restart and compare every layer", so a wrongly
 * reused PNG shows up as lost pixels (§3.2 #1).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bootApp,
  createBoardWithCanvases,
  enterCanvas,
  expectCanvasLayers,
  fakeCanvas,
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

const OVERLAY = 'overlay-layer';

afterEach(async () => {
  await shutdownHarness();
});

/** Board with canvas A open and holding two layers, both captured once. */
async function setupTwoLayerCanvas(app: ArtboardHarnessApp) {
  const { boardId, itemIds, backgroundLayerIds } = await createBoardWithCanvases(app, 2);
  const [itemA] = itemIds;
  const [bgA] = backgroundLayerIds;
  if (!itemA || !bgA) throw new Error('expected a canvas');
  await enterCanvas(app, itemA);
  fakeCanvas.addLayer(OVERLAY, px(80));
  fakeCanvas.stroke(bgA, px(81));
  await capture(app);
  fakeCanvas.takeLayerReads();
  return { boardId, itemA, bgA };
}

async function capture(app: ArtboardHarnessApp): Promise<void> {
  const saved = await runUntilSettled(
    app.store.getState().saveCurrentBoard(false, 'all', 'explicit')
  );
  expect(saved).toBe(true);
  await settle(100);
}

async function durableA(board: { boardId: string; itemA: string }) {
  const app = await restartApp();
  return (await readWorkspaceCanvases(app, board.boardId)).layers[board.itemA];
}

describe('layer PNG reuse between captures', () => {
  it('reads only the layers written since the last capture', async () => {
    const app = await bootApp();
    const board = await setupTwoLayerCanvas(app);

    fakeCanvas.stroke(board.bgA, px(82));
    await capture(app);

    expect(fakeCanvas.takeLayerReads()).toEqual([board.bgA]);
    expectCanvasLayers(await durableA(board), { [board.bgA]: px(82), [OVERLAY]: px(80) });
  });

  it('reads a reused layer again once it is written', async () => {
    const app = await bootApp();
    const board = await setupTwoLayerCanvas(app);
    fakeCanvas.stroke(board.bgA, px(83));
    await capture(app);
    fakeCanvas.takeLayerReads();

    fakeCanvas.stroke(OVERLAY, px(84));
    await capture(app);

    expect(fakeCanvas.takeLayerReads()).toEqual([OVERLAY]);
    expectCanvasLayers(await durableA(board), { [board.bgA]: px(83), [OVERLAY]: px(84) });
  });

  it('reads every layer when nothing changed but no version is known', async () => {
    const app = await bootApp();
    const board = await setupTwoLayerCanvas(app);

    // Re-entering mounts the canvas again: the previous mount's versions do not apply.
    await returnToBoard(app);
    await enterCanvas(app, board.itemA);
    fakeCanvas.takeLayerReads();
    await capture(app);

    expect(fakeCanvas.takeLayerReads().sort()).toEqual([board.bgA, OVERLAY].sort());
  });

  it('never reuses layers read from the CPU fallback canvas', async () => {
    const app = await bootApp();
    const { boardId, itemIds, backgroundLayerIds } = await createBoardWithCanvases(app, 1);
    const [itemA] = itemIds;
    const [bgA] = backgroundLayerIds;
    if (!itemA || !bgA) throw new Error('expected a canvas');
    fakeCanvas.setLayerPngSource('cpu');
    await enterCanvas(app, itemA);
    fakeCanvas.addLayer(OVERLAY, px(85));
    fakeCanvas.stroke(bgA, px(86));
    await capture(app);
    fakeCanvas.takeLayerReads();

    fakeCanvas.stroke(bgA, px(87));
    await capture(app);

    expect(fakeCanvas.takeLayerReads().sort()).toEqual([bgA, OVERLAY].sort());
    expectCanvasLayers(await durableA({ boardId, itemA }), { [bgA]: px(87), [OVERLAY]: px(85) });
  });

  it('reads every layer while a free transform is open', async () => {
    const app = await bootApp();
    const { useTransformToolbarStore } = await import('@/stores/transformToolbar');
    const board = await setupTwoLayerCanvas(app);

    // Committing the transform is part of the capture; only real reads wait for it.
    useTransformToolbarStore.setState({ isActive: true });
    await capture(app);

    expect(fakeCanvas.takeLayerReads().sort()).toEqual([board.bgA, OVERLAY].sort());
  });

  it('does not reuse after another snapshot replaced the captured one', async () => {
    const app = await bootApp();
    const board = await setupTwoLayerCanvas(app);
    const entry = app.registry.get(board.itemA);
    if (!entry?.snapshot) throw new Error('expected a captured snapshot');
    // Anything else committing a snapshot for the canvas (a load) breaks the chain.
    app.registry.commitSnapshot(board.itemA, entry.snapshot);

    fakeCanvas.stroke(board.bgA, px(88));
    await capture(app);

    expect(fakeCanvas.takeLayerReads().sort()).toEqual([board.bgA, OVERLAY].sort());
  });
});
