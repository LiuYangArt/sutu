import { exerciseImport } from './stack-ui.mjs';
import { useDocumentStore as doc } from '/src/stores/document.ts';
import { useHistoryStore as history } from '/src/stores/history.ts';
import { useSelectionStore as selection } from '/src/stores/selection.ts';
import { dispatchDocumentAction } from '/src/document/actions.ts';
import { getCanvasLayerPng } from '/src/stores/fileCanvasExport.ts';
import { waitForPersistIdle } from '/src/appExitSaveWait.ts';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function exerciseBands() {
  await waitForPersistIdle();
  selection.getState().deselectAll();
  doc
    .getState()
    .initDocument({
      width: 1025,
      height: 1025,
      dpi: 72,
      background: { preset: 'transparent' },
      metadata: { documentKind: 'canvas' },
    });
  history.getState().clear();
  await wait(450);
  if (!(await dispatchDocumentAction({ type: 'layer.fill', color: '#1464c8' })))
    throw Error('FILL_FAILED');
  await wait(350);
  await exerciseImport(false);
  async function pixels() {
    await waitForPersistIdle();
    const live = [];
    for (const layer of doc.getState().layers) {
      const { bytes } = await getCanvasLayerPng(layer.id, 'recovery');
      const bmp = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
      if (bmp.width !== 1025 || bmp.height !== 1025) throw Error('SIZE');
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1025;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      live.push(ctx.getImageData(0, 0, 1025, 1025).data);
    }
    return live;
  }
  const before = await pixels(),
    depth = history.getState().undoStack.length;
  if (before.length !== 2) throw Error('IMPORT');
  const merged = await exerciseImport(true);
  if (merged.type !== 'mergeBands') throw Error('NOT_BANDED');
  const after = await pixels();
  if (after.length !== 1) throw Error('MERGE');
  let red = 0;
  for (let i = 0; i < after[0].length; i += 4) {
    const source = before[1][i + 3] ? before[1] : before[0];
    if (source === before[1]) red++;
    for (let c = 0; c < 4; c++) if (source[i + c] !== after[0][i + c]) throw Error('PIXEL_' + i);
  }
  if (red !== 128 * 128) throw Error('DROP_SIZE_' + red);
  for (const [direction, expected, count] of [
    ['undo', before, depth],
    ['redo', after, depth + 1],
  ]) {
    document.querySelector('[data-testid=' + direction + '-btn]').click();
    await wait(450);
    const actual = await pixels();
    if (
      history.getState().undoStack.length !== count ||
      actual.length !== expected.length ||
      actual.some((data, i) => data.some((v, j) => v !== expected[i][j]))
    )
      throw Error('DRIFT_' + direction);
  }
  return { width: 1025, red, checked: 4 * after[0].length };
}
