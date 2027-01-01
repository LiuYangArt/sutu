import { expect, it } from 'vitest';
import { observeRendererDevice, rendererDeviceLost } from './rendererDeviceLifetime';

it('freezes all users of a lost device while allowing a rebuilt renderer', async () => {
  let invalidate!: () => void;
  const lost = new Promise<void>((resolve) => {
    invalidate = resolve;
  });
  const device = { lost } as unknown as GPUDevice;
  const a = {},
    b = {};
  observeRendererDevice(a, device);
  observeRendererDevice(b, device);
  expect(rendererDeviceLost(a)).toBe(false);
  invalidate();
  await lost;
  expect(rendererDeviceLost(a)).toBe(true);
  expect(rendererDeviceLost(b)).toBe(true);
  observeRendererDevice(a, { lost: new Promise(() => {}) } as GPUDevice);
  expect(rendererDeviceLost(a)).toBe(false);
  expect(rendererDeviceLost(b)).toBe(true);
});
