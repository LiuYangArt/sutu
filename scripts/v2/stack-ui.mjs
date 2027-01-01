import { useDocumentStore as doc } from '/src/stores/document.ts';
import { useHistoryStore as history } from '/src/stores/history.ts';
import { documentTarget, documentWriteActive } from '/src/document/transactions.ts';
import { waitForDesktopPersistIdle } from '/src/stores/desktopPersistenceQueue.ts';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const find = (name) => {
  const node = document.querySelector('[data-testid="' + name + '"]');
  if (!node || node.disabled) throw Error('MISSING_' + name);
  return node;
};
export async function exerciseStack() {
  const ids = () => doc.getState().layers.map((l) => l.id);
  const items = () => [...document.querySelectorAll('[data-testid=layer-item]')];
  const trace = [];
  const record = async (label, trigger, depth) => {
    const version = documentTarget().expectedRevision;
    await trigger();
    for (
      let i = 0;
      i < 80 && (version === documentTarget().expectedRevision || documentWriteActive());
      i++
    )
      await wait(50);
    await wait(100);
    await waitForDesktopPersistIdle();
    const h = history.getState(),
      revision = documentTarget().expectedRevision;
    const result = {
      label,
      ids: ids(),
      depth: h.undoStack.length,
      active: doc.getState().activeLayerId,
      revision,
    };
    if (revision !== version + 1 || result.depth !== depth)
      throw Error('STACK_' + JSON.stringify(result));
    trace.push(result);
  };
  await record(
    'duplicate',
    async () => {
      items()[0].dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 })
      );
      await wait(100);
      find('stack-duplicate').click();
    },
    2
  );
  await record('add', () => find('stack-add').click(), 3);
  await record(
    'reorder',
    async () => {
      const [first, second] = items();
      first
        .querySelector('.drag-handle')
        .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      const dataTransfer = new DataTransfer();
      const drag = (node, name) =>
        node.dispatchEvent(new DragEvent(name, { bubbles: true, cancelable: true, dataTransfer }));
      drag(first, 'dragstart');
      await wait(100);
      drag(second, 'dragover');
      await wait(80);
      drag(second, 'drop');
      drag(first, 'dragend');
    },
    4
  );
  await record('delete', () => find('stack-delete').click(), 5);
  for (let n = 4; n >= 1; n--) await record('undo', () => find('undo-btn').click(), n);
  for (let n = 2; n <= 5; n++) await record('redo', () => find('redo-btn').click(), n);
  return trace;
}

export async function exerciseImport(merge) {
  const version = documentTarget().expectedRevision;
  if (merge) {
    document
      .querySelector('[data-testid=layer-item]')
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }));
    await wait(100);
    find('stack-merge-all').click();
  } else {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ec3724';
    ctx.fillRect(0, 0, 128, 128);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([blob], 'fixture.png', { type: 'image/png' }));
    window.dispatchEvent(
      new DragEvent('drop', {
        clientX: -1,
        clientY: -1,
        bubbles: true,
        cancelable: true,
        dataTransfer,
      })
    );
  }
  for (let i = 0; i < 80 && documentTarget().expectedRevision === version; i++) await wait(50);
  if (documentTarget().expectedRevision !== version + 1) throw Error('IMPORT_OR_MERGE_REJECTED');
  const entries = history.getState().undoStack;
  const entry = entries[entries.length - 1];
  return { version: version + 1, type: entry.type, bytes: entry.changed?.[0]?.pixels?.data.length };
}
