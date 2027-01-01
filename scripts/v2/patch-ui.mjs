import { approvalEvents } from '/src/document/patchApproval.ts';
import { useHistoryStore as history } from '/src/stores/history.ts';
import { useSelectionStore as selection } from '/src/stores/selection.ts';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function find(query) {
  for (let i = 0; i < 60; i++) {
    const node = document.querySelector(query);
    if (node && !node.disabled) return node;
    const alert = document.querySelector('[data-testid=patch-dialog] [role=alert]');
    if (alert) throw Error('UI ' + alert.textContent + ' ' + JSON.stringify(approvalEvents()));
    await wait(50);
  }
  throw Error('Missing ' + query + ' ' + document.querySelectorAll('.layer-toolbar').length);
}
const click = async (id) => (await find('[data-testid=patch-' + id + ']')).click();
export async function exerciseUi(newLayer = false, opacity) {
  const depth = () => history.getState().undoStack.length;
  let profile;
  const initial = depth();
  await click('open');
  await click('cancel');
  await wait(80);
  await click('open');
  await click('composite');
  const ref = await find('[data-testid=patch-dialog] canvas');
  await wait(100);
  const job = ref.closest('dialog').dataset;
  if (
    job.jobPhase !== 'preview' ||
    !approvalEvents().some(
      (row) =>
        row.jobId === job.jobId &&
        row.generation === Number(job.generation) &&
        row.event === 'composite-ready'
    )
  )
    throw Error('JOB_AUDIT_MISMATCH');
  const rgba = [...ref.getContext('2d').getImageData(1, 1, 1, 1).data];
  if (
    ref.width !== 64 ||
    ref.height !== 32 ||
    rgba.join() !== '20,100,200,255' ||
    document.querySelector('[data-testid=patch-apply]')
  )
    throw Error('BAD_REFERENCE ' + rgba);
  await click('cancel');
  await wait(80);
  if (depth() !== initial) throw Error('REFERENCE_MUTATED');
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 32;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(0, 0, 64, 32);
  const png = await new Promise((resolve) => canvas.toBlob(resolve));
  const choose = async (blob) => {
    await click('open');
    const input = await find('[data-testid=patch-dialog] input[type=file]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'fixture.png', { type: 'image/png' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    if (newLayer) await click('layer');
    if (newLayer && opacity) {
      const slider = await find('[data-testid=patch-opacity]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(
        slider,
        String(opacity)
      );
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(50);
    }
    await click('preview');
  };
  for (const invalid of [new Blob(['invalid']), new Blob([new Uint8Array(8 * 1024 * 1024 + 1)])]) {
    await choose(invalid);
    await find('[data-testid=patch-dialog] [role=alert]');
    if (depth() !== initial || document.querySelector('[data-testid=patch-apply]'))
      throw Error('Invalid file accepted');
    await click('cancel');
    await wait(80);
  }
  if (!newLayer) {
    const chart = document.createElement('canvas');
    chart.width = 64;
    chart.height = 32;
    const painter = chart.getContext('2d', { colorSpace: 'display-p3' });
    painter.fillStyle = 'color(display-p3 1 0 0)';
    painter.fillRect(0, 0, 64, 32);
    const card = await new Promise((resolve) => chart.toBlob(resolve));
    const { pngColorInfo } = await import('/packages/engine/pngColor.ts');
    const info = pngColorInfo(new Uint8Array(await card.arrayBuffer()));
    await choose(card);
    await find('[data-testid=patch-apply]');
    if (!!document.querySelector('[data-testid=proof-conversion]') !== info.requiresNotice)
      throw Error('PROFILE_NOTICE');
    await click('cancel');
    await wait(80);
    if (depth() !== initial) throw Error('PROFILE_WRITE');
    profile = info;
  }
  const sample = async () => {
    await choose(png);
    await find('[data-testid=patch-apply]');
    await wait(120);
    const frames = [...document.querySelectorAll('[data-testid=patch-dialog] canvas')];
    if (
      !frames.every(
        (f) => f.width === 64 && f.height === 32 && f.getBoundingClientRect().width > 0
      ) ||
      frames.length !== 2
    )
      throw Error('No visible preview');
    if (depth() !== initial) throw Error('Premature publication');
    return frames.map((f) => [...f.getContext('2d').getImageData(0, 0, 3, 1).data]);
  };
  const frames = await sample();
  await click('cancel');
  await wait(80);
  if (depth() !== initial || document.querySelector('[data-testid=patch-dialog]'))
    throw Error('Cancel failed');
  await sample();
  selection.setState((s) => ({ revision: s.revision + 1 }));
  await click('apply');
  await find('[data-testid=patch-dialog] [role=alert]');
  await click('cancel');
  await wait(80);
  if (depth() !== initial) throw Error('Stale write');
  await sample();
  await click('apply');
  await wait(500);
  if (depth() !== initial + 1 || document.querySelector('[data-testid=patch-dialog]'))
    throw Error('Commit failed ' + JSON.stringify(approvalEvents()));
  return { profile, frames, events: approvalEvents() };
}
