import { installBrowserStorageMocks, resetBrowserStorageMocks } from '@/test/browserStorageMocks';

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
