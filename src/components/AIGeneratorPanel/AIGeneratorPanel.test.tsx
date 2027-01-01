let releaseSurface: (() => void) | undefined;
import { surfaceActions } from '@/document/surfaceActions';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AIGeneratorPanel } from './AIGeneratorPanel';
import { useDocumentStore } from '@/stores/document';
import { useI18nStore } from '@/stores/i18n';
import { useSelectionStore } from '@/stores/selection';
import { useSettingsStore } from '@/stores/settings';
import { useToastStore } from '@/stores/toast';
import {
  AI_PROVIDER_TEMPLATE_MAP,
  DEFAULT_AI_GENERATION_SETTINGS,
  type AiGenerationSettings,
} from '@/types/ai';

type TestWindow = Window & {
  __loadLayerImages?: (layersData: unknown[]) => Promise<void>;
  __getFlattenedImage?: unknown;
};

const aiClientMocks = vi.hoisted(() => ({
  generate: vi.fn(),
  testConnection: vi.fn(),
}));

const ONE_PIXEL_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO3ZxGQAAAAASUVORK5CYII=';

const OriginalImage = globalThis.Image;

class MockImage {
  onload: ((this: GlobalEventHandlers, ev: Event) => unknown) | null = null;
  onerror: ((this: GlobalEventHandlers, ev: Event | string) => unknown) | null = null;
  naturalWidth = 0;
  naturalHeight = 0;

  set src(value: string) {
    queueMicrotask(() => {
      if (typeof value === 'string' && value.startsWith('data:image/')) {
        this.naturalWidth = 1;
        this.naturalHeight = 1;
        this.onload?.call(this as unknown as GlobalEventHandlers, new Event('load'));
      } else {
        this.onerror?.call(this as unknown as GlobalEventHandlers, new Event('error'));
      }
    });
  }
}

(globalThis as unknown as { Image: typeof Image }).Image = MockImage as unknown as typeof Image;

afterAll(() => {
  (globalThis as unknown as { Image: typeof Image }).Image = OriginalImage;
});

vi.mock('@/ai/aiImageClient', () => ({
  aiImageClient: {
    generate: aiClientMocks.generate,
    testConnection: aiClientMocks.testConnection,
  },
  AiImageClientError: class AiImageClientError extends Error {
    code = 'E_RESPONSE_NO_IMAGE';
  },
}));

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function attachLoadLayerImagesMock() {
  const loadLayerImages = vi.fn().mockResolvedValue(undefined);
  (window as TestWindow).__loadLayerImages = loadLayerImages as TestWindow['__loadLayerImages'];
  return loadLayerImages;
}

function buildAiSettings(): AiGenerationSettings {
  return {
    ...DEFAULT_AI_GENERATION_SETTINGS,
    activeProviderKind: 'gemini',
    providerConfigs: {
      gemini: {
        apiKey: 'test-key',
        baseUrl: 'https://example.com',
        model: 'test-model',
      },
      openrouter: {
        apiKey: '',
        baseUrl: 'https://openrouter.ai',
        model: AI_PROVIDER_TEMPLATE_MAP.openrouter.model,
      },
      yunwu: {
        apiKey: '',
        baseUrl: 'https://yunwu.ai',
        model: AI_PROVIDER_TEMPLATE_MAP.yunwu.model,
      },
      gptgod: {
        apiKey: '',
        baseUrl: 'https://api.gptgod.online',
        model: 'gpt-image-1',
      },
    },
    presets: [],
    lastPrompt: 'test prompt',
    lastMode: 'text2img',
    resolution: '1K',
  };
}

function seedI18n(): void {
  useI18nStore.setState((state) => ({
    ...state,
    catalogs: {
      'en-US': {
        meta: { code: 'en-US', displayName: 'English', nativeName: 'English' },
        source: 'builtin',
        messages: {
          'aiGenerator.tab.generate': 'Generate',
          'aiGenerator.tab.settings': 'Settings',
          'aiGenerator.mode.text2img': 'Text to Image',
          'aiGenerator.mode.img2img': 'Image to Image',
          'aiGenerator.prompt': 'Prompt',
          'aiGenerator.promptPlaceholder': 'Describe',
          'aiGenerator.resolution': 'Resolution',
          'aiGenerator.smartRatio': 'Smart Ratio',
          'aiGenerator.selectionMode': 'Use Selection Region',
          'aiGenerator.debug.enable': 'Enable Debug Logging',
          'aiGenerator.debug.logPath': 'Debug Log Path',
          'aiGenerator.debug.openFolder': 'Open Debug Folder',
          'aiGenerator.maxSize': 'Input Max Size',
          'aiGenerator.quality': 'Input Quality',
          'aiGenerator.action.generate': 'Generate',
          'aiGenerator.action.generating': 'Generating...',
          'aiGenerator.action.generatingCount': 'Generating {{count}} images',
          'aiGenerator.preset.title': 'Prompt Presets',
          'aiGenerator.preset.selectPlaceholder': 'Select a preset',
          'aiGenerator.preset.add': 'Add',
          'aiGenerator.preset.save': 'Save',
          'aiGenerator.preset.rename': 'Rename',
          'aiGenerator.preset.delete': 'Delete',
          'aiGenerator.preset.promptName': 'Preset name',
          'aiGenerator.preset.promptRename': 'Rename preset',
          'aiGenerator.preset.defaultName': 'New Preset',
          'aiGenerator.provider.title': 'API Providers',
          'aiGenerator.provider.kind.gemini': 'Gemini',
          'aiGenerator.provider.kind.openrouter': 'OpenRouter',
          'aiGenerator.provider.kind.yunwu': 'Yunwu',
          'aiGenerator.provider.kind.gptgod': 'GPTGod',
          'aiGenerator.provider.type': 'Type',
          'aiGenerator.provider.baseUrl': 'Base URL',
          'aiGenerator.provider.model': 'Model',
          'aiGenerator.provider.apiKey': 'API Key',
          'aiGenerator.provider.apiKeyPlaceholder': 'Enter API key',
          'aiGenerator.provider.showApiKey': 'Show API key',
          'aiGenerator.provider.testConnection': 'Test Connection',
          'aiGenerator.provider.testing': 'Testing...',
          'aiGenerator.provider.connectionStatus.success': 'Connection success.',
          'aiGenerator.provider.connectionStatus.error': 'Connection failed: {{message}}',
          'aiGenerator.layerName': 'AI Generated {{time}}',
          'aiGenerator.confirm.deletePreset': 'Delete preset "{{name}}"?',
          'aiGenerator.toast.providerTestSuccess': 'Provider test success',
          'aiGenerator.toast.providerTestFailed': 'Provider test failed: {{message}}',
          'aiGenerator.toast.settingsSaved': 'Settings saved.',
          'aiGenerator.toast.emptyPrompt': 'Prompt cannot be empty.',
          'aiGenerator.toast.presetAdded': 'Preset added',
          'aiGenerator.toast.presetMissing': 'Preset missing',
          'aiGenerator.toast.presetApplied': 'Preset applied',
          'aiGenerator.toast.presetSaved': 'Preset saved',
          'aiGenerator.toast.presetRenamed': 'Preset renamed',
          'aiGenerator.toast.presetDeleted': 'Preset deleted',
          'aiGenerator.toast.generateSuccess': 'Generate success',
          'aiGenerator.toast.generateFailed': 'Generate failed: {{message}}',
          'aiGenerator.toast.smartRatioAlreadyMatched': 'Already matched {{ratio}}',
          'aiGenerator.toast.smartRatioResized': 'Resized {{from}} to {{to}} at {{ratio}}',
          'aiGenerator.toast.smartRatioFailed': 'Smart ratio failed: {{message}}',
          'aiGenerator.toast.concurrentLimitReached':
            'Cannot generate more than {{max}} images at once.',
          'aiGenerator.error.missingFlattenApi': 'Missing flatten',
          'aiGenerator.error.flattenedImageUnavailable': 'Flattened unavailable',
          'aiGenerator.error.missingLoadLayerApi': 'Missing load api',
          'aiGenerator.error.noTargetLayer': 'No target layer',
          'common.save': 'Save',
        },
      },
    },
    availableLocales: [{ code: 'en-US', displayName: 'English', nativeName: 'English' }],
    currentLocale: 'en-US',
    initialized: true,
  }));
}

describe('AIGeneratorPanel', () => {
  beforeEach(() => {
    const testWindow = window as TestWindow;
    aiClientMocks.generate.mockReset();
    aiClientMocks.testConnection.mockReset();
    seedI18n();
    useSettingsStore.setState((state) => ({
      ...state,
      aiGeneration: buildAiSettings(),
    }));
    useDocumentStore.setState((state) => ({
      ...state,
      width: 2000,
      height: 1000,
      layers: [],
      activeLayerId: null,
      selectedLayerIds: [],
      layerSelectionAnchorId: null,
    }));
    useSelectionStore.setState((state) => ({
      ...state,
      hasSelection: false,
      bounds: null,
    }));
    useToastStore.setState((state) => ({
      ...state,
      toasts: [],
    }));
    testWindow.__loadLayerImages = undefined;
    testWindow.__getFlattenedImage = undefined;
    releaseSurface?.();
  });

  it('calls canvas resize when Smart Ratio is clicked', () => {
    const resizeSpy = vi.fn();
    releaseSurface = surfaceActions.register({ resize: resizeSpy, clear: vi.fn() });

    render(<AIGeneratorPanel />);

    const smartRatioButtons = screen.getAllByRole('button', { name: /Smart Ratio/i });
    const smartRatioButton = smartRatioButtons[0];
    expect(smartRatioButton).toBeTruthy();
    if (!smartRatioButton) {
      throw new Error('Smart Ratio button not found');
    }
    fireEvent.click(smartRatioButton);

    expect(resizeSpy).toHaveBeenCalledTimes(1);
    expect(resizeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        anchor: 'center',
        width: 2000,
        height: 1125,
      })
    );
  });

  it('does not overwrite prompt on initial preset selection, but applies prompt on user change', () => {
    useSettingsStore.setState((state) => ({
      ...state,
      aiGeneration: {
        ...state.aiGeneration,
        lastPrompt: 'manual prompt',
        presets: [
          {
            id: 'preset_1',
            name: 'Preset One',
            prompt: 'preset one prompt',
            updatedAt: '2026-03-04T00:00:00.000Z',
          },
          {
            id: 'preset_2',
            name: 'Preset Two',
            prompt: 'preset two prompt',
            updatedAt: '2026-03-04T00:00:00.000Z',
          },
        ],
      },
    }));

    render(<AIGeneratorPanel />);

    const promptInput = screen.getByRole('textbox');
    expect(promptInput).toHaveValue('manual prompt');

    const presetSelect = screen.getAllByRole('combobox')[0];
    expect(presetSelect).toBeTruthy();
    if (!presetSelect) {
      throw new Error('Preset select not found');
    }
    fireEvent.change(presetSelect, { target: { value: 'preset_2' } });

    expect(promptInput).toHaveValue('preset two prompt');
  });

  it('generates text2img with auto ratio from canvas', async () => {
    aiClientMocks.generate.mockResolvedValue(ONE_PIXEL_PNG_DATA_URL);
    const loadLayerImages = attachLoadLayerImagesMock();

    render(<AIGeneratorPanel />);

    fireEvent.click(screen.getByTestId('ai-generate-action'));

    await waitFor(() => expect(aiClientMocks.generate).toHaveBeenCalledTimes(1));
    expect(aiClientMocks.generate).toHaveBeenCalledWith(
      expect.objectContaining({
        providerKind: 'gemini',
        ratio: '16:9',
      })
    );
    await waitFor(() => expect(loadLayerImages).toHaveBeenCalledTimes(1));
  });

  it('triggers generate with Ctrl+Enter in prompt textarea', async () => {
    aiClientMocks.generate.mockResolvedValue(ONE_PIXEL_PNG_DATA_URL);
    const loadLayerImages = attachLoadLayerImagesMock();

    render(<AIGeneratorPanel />);

    fireEvent.keyDown(screen.getByRole('textbox'), {
      key: 'Enter',
      code: 'Enter',
      ctrlKey: true,
    });

    await waitFor(() => expect(aiClientMocks.generate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(loadLayerImages).toHaveBeenCalledTimes(1));
  });

  it('applies PS-style selection region placement for text2img import', async () => {
    aiClientMocks.generate.mockResolvedValue(ONE_PIXEL_PNG_DATA_URL);
    const loadLayerImages = attachLoadLayerImagesMock();

    useSelectionStore.setState((state) => ({
      ...state,
      hasSelection: true,
      bounds: {
        x: 100,
        y: 100,
        width: 500,
        height: 300,
      },
    }));

    render(<AIGeneratorPanel />);

    fireEvent.click(screen.getByTestId('ai-generate-action'));

    await waitFor(() => expect(loadLayerImages).toHaveBeenCalledTimes(1));
    const [payload] = loadLayerImages.mock.calls[0] ?? [];
    const firstLayer = payload?.[0];
    expect(firstLayer).toBeTruthy();
    if (!firstLayer) {
      throw new Error('Layer payload missing');
    }
    expect(firstLayer.offsetX).toBeCloseTo(200.5, 3);
    expect(firstLayer.offsetY).toBeCloseTo(100, 3);
    expect(firstLayer.drawWidth).toBeCloseTo(300, 3);
    expect(firstLayer.drawHeight).toBeCloseTo(300, 3);
  });

  it('tests provider connection with current draft without saving', async () => {
    aiClientMocks.testConnection.mockResolvedValue(undefined);

    render(<AIGeneratorPanel />);

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const apiKeyInput = screen.getByLabelText('API Key');
    fireEvent.change(apiKeyInput, { target: { value: 'draft-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));

    await waitFor(() =>
      expect(aiClientMocks.testConnection).toHaveBeenCalledWith(
        expect.objectContaining({
          providerKind: 'gemini',
          providerConfig: expect.objectContaining({
            apiKey: 'draft-key',
          }),
          timeoutMs: 30_000,
        })
      )
    );
    await waitFor(() => expect(screen.getByText('Connection success.')).toBeInTheDocument());
  });

  it('supports concurrent generation, keeps button enabled, and imports by completion order', async () => {
    const firstTask = createDeferred<string>();
    const secondTask = createDeferred<string>();
    aiClientMocks.generate
      .mockImplementationOnce(() => firstTask.promise)
      .mockImplementationOnce(() => secondTask.promise);
    const loadLayerImages = attachLoadLayerImagesMock();

    render(<AIGeneratorPanel />);

    const generateButton = screen.getByTestId('ai-generate-action');
    fireEvent.click(generateButton);
    fireEvent.click(generateButton);

    expect(generateButton).not.toBeDisabled();
    expect(generateButton).toHaveClass('ai-generator-btn--generate');
    expect(generateButton).toHaveClass('ai-generator-btn--busy');
    await waitFor(() => expect(screen.getByText('Generating 2 images')).toBeInTheDocument());

    secondTask.resolve(ONE_PIXEL_PNG_DATA_URL);
    await waitFor(() => expect(loadLayerImages).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('Generating 1 images')).toBeInTheDocument());

    firstTask.resolve(ONE_PIXEL_PNG_DATA_URL);
    await waitFor(() => expect(loadLayerImages).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByTestId('ai-generate-action')).toHaveTextContent('Generate')
    );
    expect(screen.getByTestId('ai-generate-action')).not.toHaveClass('ai-generator-btn--busy');

    const firstImportedLayerId = (loadLayerImages.mock.calls[0]?.[0]?.[0]?.id ?? '') as string;
    const secondImportedLayerId = (loadLayerImages.mock.calls[1]?.[0]?.[0]?.id ?? '') as string;
    const layers = useDocumentStore.getState().layers;
    expect(layers).toHaveLength(2);
    expect(layers[0]?.id).toBe(firstImportedLayerId);
    expect(layers[1]?.id).toBe(secondImportedLayerId);
  });

  it('blocks creation when concurrent generation tasks exceed 10', async () => {
    const pendingTasks = Array.from({ length: 10 }, () => createDeferred<string>());
    let callIndex = 0;
    aiClientMocks.generate.mockImplementation(() => pendingTasks[callIndex++]!.promise);
    const loadLayerImages = attachLoadLayerImagesMock();

    render(<AIGeneratorPanel />);
    const generateButton = screen.getByTestId('ai-generate-action');

    for (let i = 0; i < 11; i += 1) {
      fireEvent.click(generateButton);
    }

    await waitFor(() => expect(aiClientMocks.generate).toHaveBeenCalledTimes(10));
    expect(generateButton).not.toBeDisabled();
    await waitFor(() => expect(screen.getByText('Generating 10 images')).toBeInTheDocument());

    const hasLimitToast = useToastStore
      .getState()
      .toasts.some((toast) =>
        toast.message.includes('Cannot generate more than 10 images at once.')
      );
    expect(hasLimitToast).toBe(true);

    pendingTasks.forEach((task) => task.resolve(ONE_PIXEL_PNG_DATA_URL));
    await waitFor(() => expect(loadLayerImages).toHaveBeenCalledTimes(10));
    await waitFor(() =>
      expect(screen.getByTestId('ai-generate-action')).toHaveTextContent('Generate')
    );
  });
});
