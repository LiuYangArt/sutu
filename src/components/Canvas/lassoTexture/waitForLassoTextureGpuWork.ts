import { GPUContext } from '@/gpu';

export async function waitForLassoTextureGpuWork(): Promise<void> {
  const device = GPUContext.getInstance().device;
  if (!device) throw new Error('Lasso Texture GPU work is unavailable');
  await device.queue.onSubmittedWorkDone();
}
