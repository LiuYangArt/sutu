import { getCommandDefinitionById } from '/src/commands/registry.ts';
import { useSelectionStore as sel } from '/src/stores/selection.ts';
import { useHistoryStore as history } from '/src/stores/history.ts';
import { documentTarget } from '/src/document/transactions.ts';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function exerciseSelection() {
  const depth = () => history.getState().undoStack.length;
  const mask = () => sel.getState().selectionMask?.data.slice();
  const run = (id) => getCommandDefinitionById('selection.' + id).run({});
  const start = depth(),
    rev = documentTarget().expectedRevision;
  run('deselectAll');
  run('selectAll');
  if (sel.getState().bounds?.width !== 256) throw Error('SELECT_ALL_FAILED');
  run('invert');
  if (sel.getState().hasSelection) throw Error('INVERT_FAILED');
  const before = sel.getState().createSnapshot();
  const point = (x, y) => ({ x, y, type: 'polygonal' });
  sel.getState().beginSelection(point(64, 64));
  sel.getState().updateCreationRect(point(64, 64), point(192, 192));
  await sel.getState().commitSelection(256, 256, 0, before);
  const rect = mask();
  if (!rect || rect[(96 * 256 + 96) * 4 + 3] !== 255 || rect[3] !== 0) throw Error('SHAPE_FAILED');
  run('feather');
  await wait(200);
  const dialog = document.querySelector('[data-testid=selection-feather-overlay]');
  const input = dialog.querySelector('input');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '5');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await wait(100);
  dialog.querySelector('button.primary').click();
  await wait(800);
  const feathered = mask();
  if (
    !feathered ||
    feathered.every((v, i) => v === rect[i]) ||
    depth() !== start + 5 ||
    documentTarget().expectedRevision !== rev + 5
  )
    throw Error(
      'FEATHER_FAILED_' +
        depth() +
        '_' +
        start +
        '_' +
        documentTarget().expectedRevision +
        '_' +
        rev
    );
  for (const [dir, expected] of [
    ['undo', rect],
    ['redo', feathered],
  ]) {
    document.querySelector('[data-testid=' + dir + '-btn]').click();
    await wait(350);
    const live = mask();
    if (!live || live.length !== expected.length || live.some((v, i) => v !== expected[i]))
      throw Error('MASK_DRIFT_' + dir);
  }
  return { depth: depth() - start, bytes: rect.length + feathered.length };
}
