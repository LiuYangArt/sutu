import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QuickExportPanel, writeQuickExportFile } from './QuickExportPanel';
import { useDocumentStore } from '@/stores/document';
import { DEFAULT_QUICK_EXPORT_SETTINGS, useSettingsStore } from '@/stores/settings';

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  writeFile: vi.fn(),
  invoke: vi.fn(),
  getRuntimeAdapterKind: vi.fn(() => 'tauri'),
}));

vi.mock('@/platform/adapter', () => ({
  save: mocks.save,
  writeFile: mocks.writeFile,
  invoke: mocks.invoke,
  getRuntimeAdapterKind: mocks.getRuntimeAdapterKind,
}));

describe('QuickExportPanel', () => {
  beforeEach(() => {
    mocks.save.mockReset();
    mocks.writeFile.mockReset();
    mocks.invoke.mockReset();
    mocks.getRuntimeAdapterKind.mockReset();
    mocks.getRuntimeAdapterKind.mockReturnValue('tauri');

    useDocumentStore.setState({
      width: 400,
      height: 200,
      filePath: 'D:\\Artwork\\sample.psd',
    });
    useSettingsStore.setState((state) => ({
      ...state,
      quickExport: {
        ...DEFAULT_QUICK_EXPORT_SETTINGS,
        lastPath: '',
        lastFormat: 'png',
        maxSize: 400,
        transparentBackground: true,
        backgroundPreset: 'current-bg',
      },
    }));
  });

  it('opts into P3 for one desktop PNG export dialog only', () => {
    const renderPanel = (isOpen: boolean) => <QuickExportPanel isOpen={isOpen} onClose={vi.fn()} />;
    const { rerender } = render(renderPanel(true));
    const option = () => screen.getByLabelText(/Display P3/);
    expect(option()).not.toBeChecked();
    fireEvent.click(option());
    expect(option()).toBeChecked();
    rerender(renderPanel(false));
    rerender(renderPanel(true));
    expect(option()).not.toBeChecked();
    mocks.getRuntimeAdapterKind.mockReturnValue('web');
    rerender(renderPanel(true));
    expect(screen.queryByLabelText(/Display P3/)).toBeNull();
  });

  it('prefills export path from current document path when quick export path is empty', () => {
    render(<QuickExportPanel isOpen onClose={vi.fn()} />);
    expect(screen.getByLabelText('Export Path')).toHaveValue('D:\\Artwork\\sample.png');
  });

  it('updates current output resolution by max size', () => {
    render(<QuickExportPanel isOpen onClose={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('Export Max Size'), {
      target: { value: '100' },
    });

    expect(screen.getByText('100 × 50 px')).toBeInTheDocument();
  });

  it('forces alpha off for JPG and updates path extension', () => {
    render(<QuickExportPanel isOpen onClose={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('Export Format'), {
      target: { value: 'jpg' },
    });

    expect(screen.getByLabelText('Transparent Background')).toBeDisabled();
    expect(screen.getByLabelText('Transparent Background')).not.toBeChecked();
    expect(screen.getByLabelText('Export Path')).toHaveValue('D:\\Artwork\\sample.jpg');
  });

  it('disables Export when no valid path is configured', () => {
    useDocumentStore.setState({ filePath: null });
    useSettingsStore.setState((state) => ({
      ...state,
      quickExport: {
        ...state.quickExport,
        lastPath: '',
      },
    }));

    render(<QuickExportPanel isOpen onClose={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Export' })).toBeDisabled();
  });

  it('writes Tauri exports through the backend command to avoid fs scope limits', async () => {
    const bytes = Uint8Array.from([1, 2, 3]);
    const outputPath = 'C:\\Users\\LiuYang\\Desktop\\sample.png';

    await writeQuickExportFile(outputPath, bytes, false);

    expect(mocks.invoke).toHaveBeenCalledWith('write_binary_file', { path: outputPath, bytes });
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('keeps browser exports on the file adapter', async () => {
    const bytes = Uint8Array.from([1, 2, 3]);

    await writeQuickExportFile('sample.png', bytes, true);

    expect(mocks.writeFile).toHaveBeenCalledWith('sample.png', bytes);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});
