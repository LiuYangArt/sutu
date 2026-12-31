// Device loss outlives individual renderers. Never retain the renderer in a lost promise.
const devices = new WeakMap<object, GPUDevice>();
const watched = new WeakSet<GPUDevice>();
const lost = new WeakSet<GPUDevice>();

export function observeRendererDevice(renderer: object, device: GPUDevice) {
  devices.set(renderer, device);
  if (watched.has(device)) return;
  watched.add(device);
  void device.lost?.then(() => lost.add(device));
}

export function rendererDeviceLost(renderer: object | null) {
  const device = renderer && devices.get(renderer);
  return !!device && lost.has(device);
}
