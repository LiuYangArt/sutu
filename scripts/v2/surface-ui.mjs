import { curvesActions, surfaceActions } from '/src/document/surfaceActions.ts';
import { useDocumentStore as doc } from '/src/stores/document.ts';
import { useSelectionStore as selection } from '/src/stores/selection.ts';
import { useHistoryStore as history } from '/src/stores/history.ts';
import { documentTarget } from '/src/document/transactions.ts';
import { getCanvasLayerPng } from '/src/stores/fileCanvasExport.ts';
import { waitForDesktopPersistIdle } from '/src/stores/desktopPersistenceQueue.ts';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function pixels() {
  await waitForDesktopPersistIdle();
  const img = await getCanvasLayerPng(doc.getState().activeLayerId, 'recovery');
  const bmp = await createImageBitmap(new Blob([img.bytes], { type: 'image/png' }));
  const c = document.createElement('canvas');
  c.width = bmp.width;
  c.height = bmp.height;
  const ctx = c.getContext('2d');
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  return ctx.getImageData(0, 0, c.width, c.height).data;
}
export async function exerciseSurface(kind) {
  selection.getState().deselectAll();
  await wait(150);
  const before = await pixels(),
    initial = history.getState().undoStack.length;
  const rev = documentTarget().expectedRevision;
  if (kind === 'clear') document.querySelector('[data-testid=layer-clear]').click();
  else if (kind === 'resize') {
    if (
      !(await surfaceActions
        .get()
        .resize({
          width: 173,
          height: 187,
          scaleContent: false,
          anchor: 'center',
          extensionColor: '#ffffff',
          resampleMode: 'nearest',
        }))
    )
      throw Error('RESIZE_REJECTED');
  } else {
    const api = curvesActions.get(),
      s = api.begin();
    if (!s) throw Error('NO_SESSION');
    const lut = Array.from({ length: 256 }, (_, i) => i);
    const payload = {
      previewEnabled: true,
      rgbLut: lut,
      redLut: lut.map((i) => 255 - i),
      greenLut: lut,
      blueLut: lut,
    };
    const preview = api.preview(s.sessionId, payload);
    if (!preview.ok) throw Error('PREVIEW_FAILED');
    await wait(120);
    const result = await api.commit(s.sessionId, payload, { forceCpu: kind === 'cpu' });
    if (!result.ok) throw Error(JSON.stringify(result));
    kind = result.appliedMode;
  }
  await wait(400);
  const after = await pixels();
  if (
    history.getState().undoStack.length !== initial + 1 ||
    documentTarget().expectedRevision !== rev + 1
  )
    throw Error(
      'HISTORY_MISMATCH_' +
        kind +
        '_' +
        history.getState().undoStack.length +
        '_' +
        initial +
        '_' +
        documentTarget().expectedRevision +
        '_' +
        rev
    );
  if (
    kind === 'resize'
      ? after.length !== 173 * 187 * 4
      : kind === 'clear'
        ? after.every((v, i) => v === before[i])
        : after[0] !== 235
  )
    throw Error('NO_EDIT_' + kind + '_' + after.slice(0, 4));
  for (const [dir, reference, depth] of [
    ['undo', before, initial],
    ['redo', after, initial + 1],
  ]) {
    document.querySelector('[data-testid=' + dir + '-btn]').click();
    await wait(450);
    const live = await pixels();
    if (
      history.getState().undoStack.length !== depth ||
      live.length !== reference.length ||
      live.some((v, i) => v !== reference[i])
    )
      throw Error('DRIFT_' + dir + '_' + kind + '_' + live.slice(0, 4));
  }
  return { kind, bytes: before.length + after.length, pixel: Array.from(after.slice(0, 4)) };
}
