import { luminanceTable } from '/packages/engine/displayLut.ts';
import { displayTarget } from '/src/document/displayActions.ts';
import { documentTarget } from '/src/document/transactions.ts';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function exerciseProof() {
  const { GPUContext } = await import('/src/gpu/context.ts');
  const { createDisplayProof } = await import('/src/gpu/displayProof.ts');
  const device = GPUContext.getInstance().device;
  if (!device) throw Error('NO_GPU');
  const start = documentTarget();
  async function toggle(on) {
    document.querySelector('.app-menu .menu-btn').click();
    await wait(80);
    const button = document.querySelector('[data-testid=proof-gray]');
    if (!button) throw Error('NO_LUT_MENU');
    button.click();
    await wait(180);
    if (displayTarget()?.active() !== on) throw Error('TOGGLE_FAILED');
    if (JSON.stringify(start) !== JSON.stringify(documentTarget())) throw Error('CONTENT_CHANGED');
  }
  await toggle(true);
  const samples = [];
  for (const edge of [17, 33, 65]) {
    device.pushErrorScope('validation');
    const table = luminanceTable(edge);
    const pass = createDisplayProof(device, 'rgba8unorm', table);
    const dst = device.createTexture({
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const buffer = device.createBuffer({
      size: 256,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    try {
      for (const rgba of [
        [1, 0, 0, 1],
        [0, 1, 0, 1],
        [0, 0, 1, 1],
        [0.5, 0, 0, 0.5],
        [0, 0, 0, 0],
      ]) {
        const encoder = device.createCommandEncoder();
        encoder
          .beginRenderPass({
            colorAttachments: [
              { view: pass.begin(1, 1), clearValue: rgba, loadOp: 'clear', storeOp: 'store' },
            ],
          })
          .end();
        pass.encode(encoder, dst.createView());
        encoder.copyTextureToBuffer({ texture: dst }, { buffer, bytesPerRow: 256 }, [1, 1]);
        device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        samples.push({
          edge,
          rgba,
          output: Array.from(new Uint8Array(buffer.getMappedRange(), 0, 4)),
        });
        buffer.unmap();
      }
    } finally {
      pass.dispose();
      dst.destroy();
      buffer.destroy();
    }
    const issue = await device.popErrorScope();
    if (issue) throw Error(issue.message);
  }
  const cube = ['LUT_3D_SIZE 17'];
  for (let i = 0; i < 4913; i++)
    cube.push([(i % 17) / 16, (Math.floor(i / 17) % 17) / 16, Math.floor(i / 289) / 16].join(' '));
  await toggle(false);
  document.querySelector('.app-menu .menu-btn').click();
  await wait(90);
  const input = document.querySelector('[data-testid=proof-file]');
  const files = new DataTransfer();
  files.items.add(new File([cube.join('\n')], 'generated.cube'));
  input.files = files.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  for (let i = 0; i < 60 && !displayTarget()?.active(); i++) await wait(50);
  if (!displayTarget()?.active()) throw Error('FILE_LUT_NOT_ACTIVE');
  await toggle(false);
  await toggle(true);
  return samples;
}

export async function exerciseIcc() {
  const { displayP3Png } = await import('/src/utils/displayP3.ts');
  const canvas = document.createElement('canvas');
  canvas.width = 4;
  canvas.height = 1;
  const ctx = canvas.getContext('2d');
  ctx.putImageData(
    new ImageData(
      new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 0, 0, 0, 74]),
      4,
      1
    ),
    0,
    0
  );
  return [...(await displayP3Png(ctx))];
}

export async function exerciseQuickExport(target) {
  const find = async (selector) => {
    for (let i = 0; i < 100; i++) {
      const el = document.querySelector(selector);
      if (el && !el.disabled) return el;
      await wait(50);
    }
    throw Error('Missing ' + selector);
  };
  (await find('.app-menu .menu-btn')).click();
  (await find('.menu-item .lucide-share')).closest('button').click();
  const input = await find('.quick-export-path-input');
  await wait(100);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, target);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const p3 = await find('.quick-export-field input[type=checkbox]');
  if (p3.checked || !p3.parentElement.textContent.includes('Display P3'))
    throw Error('P3_NOT_OPT_IN');
  p3.click();
  await wait(100);
  const run = await find('.quick-export-run-btn');
  if (!p3.checked || input.value !== target) throw Error('INVALID_EXPORT_TARGET');
  run.click();
  await wait(150);
  await find('.quick-export-run-btn');
  return target;
}
