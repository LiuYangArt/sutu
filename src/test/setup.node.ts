import { installBrowserStorageMocks, resetBrowserStorageMocks } from '@/test/browserStorageMocks';

if (typeof globalThis.navigator === 'undefined') {
  Object.defineProperty(globalThis, 'navigator', {
    value: {},
    writable: true,
    configurable: true,
  });
}

if (typeof globalThis.ImageData === 'undefined') {
  class NodeImageData {
    readonly data: Uint8ClampedArray;
    readonly width: number;
    readonly height: number;

    constructor(dataOrWidth: Uint8ClampedArray | number, widthOrHeight: number, height?: number) {
      if (typeof dataOrWidth === 'number') {
        this.width = dataOrWidth;
        this.height = widthOrHeight;
        this.data = new Uint8ClampedArray(this.width * this.height * 4);
        return;
      }
      if (height === undefined || dataOrWidth.length !== widthOrHeight * height * 4) {
        throw new Error('Invalid ImageData dimensions');
      }
      this.data = dataOrWidth;
      this.width = widthOrHeight;
      this.height = height;
    }
  }

  globalThis.ImageData = NodeImageData as typeof ImageData;
}

vi.mock('@tauri-apps/api', () => ({
  invoke: vi.fn(),
  event: {
    listen: vi.fn(() => Promise.resolve(() => {})),
    emit: vi.fn(),
  },
}));

installBrowserStorageMocks();
beforeEach(() => {
  resetBrowserStorageMocks();
});
