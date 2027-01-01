import { storeDraft, listDrafts, deleteDraft, readDraft } from '/src/stores/switchDrafts.ts';
import { useSelectionStore } from '/src/stores/selection.ts';
import { useHistoryStore } from '/src/stores/history.ts';
import { useFileStore } from '/src/stores/file.ts';
import { documentTarget } from '/src/document/transactions.ts';
import { dispatchDocumentAction } from '/src/document/actions.ts';
import { waitForDesktopPersistIdle } from '/src/stores/desktopPersistenceQueue.ts';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export async function exerciseDrafts({ doc, files, second, read }) {
  const prior = new Set((await listDrafts()).map((r) => r.id));
  const current = async () => (await listDrafts()).filter((r) => !prior.has(r.id));
  const rev = documentTarget().expectedRevision;
  const thumb = document.querySelector('[data-testid=layer-thumbnail]');
  thumb.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }));
  await wait(500);
  if (!useSelectionStore.getState().hasSelection || documentTarget().expectedRevision !== rev + 1)
    throw Error('ALPHA_FAILED');
  for (const dir of ['undo', 'redo']) {
    document.querySelector('[data-testid=' + dir + '-btn]').click();
    await wait(400);
    if (useSelectionStore.getState().hasSelection !== (dir === 'redo')) throw Error('ALPHA_' + dir);
  }
  if (!(await dispatchDocumentAction({ type: 'layer.fill', color: '#117733' })))
    throw Error('DIRTY_EDIT');
  await waitForDesktopPersistIdle();
  const first = await read();
  if (first[0] !== 17 || !doc.getState().isDirty) throw Error('NOT_DIRTY_' + first[0]);
  for (const [dir, mask, red] of [
    ['undo', true, 20],
    ['undo', false, 20],
    ['redo', true, 20],
    ['redo', true, 17],
  ]) {
    document.querySelector('[data-testid=' + dir + '-btn]').click();
    await wait(400);
    await waitForDesktopPersistIdle();
    const pixels = await read();
    if (useSelectionStore.getState().hasSelection !== mask || pixels[0] !== red)
      throw Error('MIXED_HISTORY_' + dir + '_' + red + '_' + pixels[0]);
  }
  const open = () =>
    files.openPath(second, {
      trackRecent: false,
      rememberAsLastSaved: false,
      clearUnsavedTemp: false,
    });
  const unsub = useFileStore.subscribe((state) => {
    if (state.loadingPhase === 'preparing')
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          code: 'Escape',
          bubbles: true,
          cancelable: true,
        })
      );
  });
  const cancelled = await open();
  unsub();
  await wait(400);
  if (cancelled || !doc.getState().isDirty || (await read()).some((v, i) => v !== first[i]))
    throw Error('CANCEL_FAILED');
  if (!(await open())) throw Error('OPEN_SECOND_' + useFileStore.getState().error);
  await wait(400);
  if (!(await dispatchDocumentAction({ type: 'layer.fill', color: '#3377cc' })))
    throw Error('DIRTY_B');
  await waitForDesktopPersistIdle();
  const rows = await current();
  if (rows.length !== 2) throw Error('DRAFT_COUNT_' + rows.length);
  document.querySelector('.app-menu .menu-btn').click();
  await wait(300);
  const btn = Array.from(document.querySelectorAll('[data-testid=open-switch-draft]')).find(
    (el) => el.dataset.id === rows[0].id
  );
  if (!btn) throw Error('NO_DRAFT_BUTTON');
  btn.click();
  await wait(900);
  await waitForDesktopPersistIdle();
  if (
    doc.getState().filePath ||
    !doc.getState().isDirty ||
    useHistoryStore.getState().undoStack.length ||
    (await read()).some((v, i) => v !== first[i])
  )
    throw Error('BAD_DRAFT');
  const all = await current();
  if (all.length !== 3 || !(await readDraft(all[0].id)).path.endsWith('second.ora'))
    throw Error('LOST_B');
  if (!(await files.openSwitchDraft(all[0].id))) throw Error('RESUME_B');
  await wait(400);
  const secondPixels = await read();
  if (secondPixels[0] !== 51 || secondPixels[1] !== 119 || secondPixels[2] !== 204)
    throw Error('B_PIXEL');
  const saved = await current();
  const fixture = await readDraft(saved[0].id);
  for (let n = saved.length; n < 8; n++) await storeDraft('fixture', fixture);
  const owner = documentTarget().docId;
  if (
    (await open()) ||
    documentTarget().docId !== owner ||
    !doc.getState().isDirty ||
    !useFileStore.getState().error ||
    (await read()).some((v, i) => v !== secondPixels[i])
  )
    throw Error('DRAFT_LIMIT_OVERWRITE');
  if ((await current()).length !== 8) throw Error('DRAFT_EVICTION');
  for (const item of await current()) await deleteDraft(item.id);
  return {
    limit: true,
    saved: saved.length,
    red: [first[0], secondPixels[0]],
    cancel: true,
    alpha: true,
  };
}

export async function checkInterruptedDraft(saved) {
  if (!saved) {
    const { capturePrevious } = await import('/src/stores/parkedDocument.ts');
    const previous = await capturePrevious(() => true);
    if (!previous?.dirty) throw Error('NO_DIRTY_DRAFT');
    const prior = new Set((await listDrafts()).map((row) => row.id));
    await storeDraft(documentTarget().docId, previous);
    const row = (await listDrafts()).find((r) => !prior.has(r.id));
    const bytes = previous.project.layers[0].layerPngBytes;
    return { id: row.id, bytes: Array.from(bytes) };
  }
  const snapshot = await readDraft(saved.id);
  const bytes = snapshot?.project.layers[0].layerPngBytes;
  if (
    !bytes ||
    bytes.length !== saved.bytes.length ||
    bytes.some((value, i) => value !== saved.bytes[i])
  )
    throw Error('DRAFT_REOPEN_FAILED');
  await deleteDraft(saved.id);
  return bytes.length;
}
