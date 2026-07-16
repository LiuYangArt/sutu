import { useI18nStore } from '@/stores/i18n';

const mocks = vi.hoisted(() => ({ save: vi.fn() }));

vi.mock('@/platform/adapter', () => ({ save: mocks.save }));

import { promptForWorkspaceSavePath } from '@/artboard/workspaceSaveDialog';

describe('promptForWorkspaceSavePath', () => {
  it('uses localized Sutu workspace labels', async () => {
    useI18nStore.getState().setLocale('zh-CN');
    mocks.save.mockResolvedValue('C:/artboards/board.sutu');

    await expect(promptForWorkspaceSavePath(null)).resolves.toBe('C:/artboards/board.sutu');
    expect(mocks.save).toHaveBeenCalledWith({
      title: 'Sutu 工作区',
      filters: [{ name: 'Sutu 工作区', extensions: ['sutu'] }],
      defaultPath: 'untitled-artboard.sutu',
    });
  });
});
