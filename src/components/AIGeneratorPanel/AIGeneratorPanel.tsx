import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, RefreshCw, Save, Sparkles, Trash2 } from 'lucide-react';
import { useI18n } from '@/i18n';
import {
  aiImageClient,
  AiImageClientError,
  type AiClientDebugEvent,
  type AiClientDebugHooks,
} from '@/ai/aiImageClient';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';
import { useSettingsStore } from '@/stores/settings';
import { useToastStore } from '@/stores/toast';
import { InlinePromptModal } from '@/components/UI/InlinePromptModal';
import {
  AI_IMG2IMG_MAX_SIZE_RANGE,
  AI_IMG2IMG_QUALITY_RANGE,
  AI_PROVIDER_KINDS,
  AI_RESOLUTIONS,
  createAiPresetId,
  type AiProviderConfig,
  type AiSelectionRegion,
  type ProviderKind,
} from '@/types/ai';
import { preprocessImg2ImgInput } from '@/utils/ai/imgInputPreprocess';
import { useStableScrollbarDrag } from '@/hooks/useStableScrollbarDrag';
import { computePsGenerationRegion, computePsImportPlacement } from '@/utils/ai/psImportPlacement';
import { computeGenerationRatio } from '@/utils/ai/ratio';
import { computeSmartCanvasResizePlan } from '@/utils/ai/smartCanvasRatio';
import {
  createAiDebugRunId,
  getAiDebugDirectoryHint,
  openAiDebugDirectory,
  persistAiDebugEvent,
} from '@/utils/ai/debugLogs';
import './AIGeneratorPanel.css';

type AIGeneratorPanelWindow = Window & {
  __getFlattenedImage?: () => Promise<string | undefined>;
  __loadLayerImages?: (
    layersData: Array<{
      id: string;
      imageData?: string;
      pngBytes?: Uint8Array | number[] | ArrayBuffer;
      offsetX?: number;
      offsetY?: number;
      drawWidth?: number;
      drawHeight?: number;
      skipThumbnail?: boolean;
      traceBridgePerf?: boolean;
    }>
  ) => Promise<void>;
};

type PanelTab = 'generate' | 'settings';
type ConnectionStatus = 'idle' | 'testing' | 'success' | 'error';
type ImageSize = { width: number; height: number };
type PresetPromptState =
  | { kind: 'add'; initialValue: string }
  | { kind: 'rename'; id: string; initialValue: string }
  | null;
const MAX_CONCURRENT_GENERATIONS = 10;
const GENERATE_SHORTCUT_KEY = 'Enter';

function parsePositiveInt(value: string): number | null {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function isGenerateShortcutPressed(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
  if (event.nativeEvent.isComposing) return false;
  if (event.key !== GENERATE_SHORTCUT_KEY) return false;
  return event.ctrlKey || event.metaKey;
}

function getGenerateButtonClassName(isGenerating: boolean): string {
  if (!isGenerating) {
    return 'ai-generator-btn ai-generator-btn--generate';
  }
  return 'ai-generator-btn ai-generator-btn--generate primary ai-generator-btn--busy';
}

function nowTimeToken(): string {
  const now = new Date();
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function maskApiKey(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '*'.repeat(trimmed.length);
  return `${trimmed.slice(0, 4)}${'*'.repeat(Math.max(trimmed.length - 8, 4))}${trimmed.slice(-4)}`;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof AiImageClientError) {
    return `[${error.code}] ${error.message}`;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

function cloneProviderConfig(config: AiProviderConfig): AiProviderConfig {
  return {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
  };
}

function resolveNewlyAddedLayerId(previousLayerIds: ReadonlySet<string>): string | null {
  const { layers, activeLayerId } = useDocumentStore.getState();
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const layer = layers[index];
    if (layer && !previousLayerIds.has(layer.id)) {
      return layer.id;
    }
  }
  return activeLayerId;
}

async function ensureImageDataUrlDecodable(dataUrl: string): Promise<ImageSize> {
  if (!dataUrl.startsWith('data:image/')) {
    throw new Error('Generated payload is not an image data URL.');
  }
  return new Promise<ImageSize>((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        reject(new Error('Generated image dimensions are invalid.'));
        return;
      }
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => reject(new Error('Generated image decode failed.'));
    img.src = dataUrl;
  });
}

async function waitForNextAnimationFrame(frames = 1): Promise<void> {
  for (let i = 0; i < frames; i += 1) {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  }
}

function createAiDebugHooks(params: {
  debugRunId: string | null;
  providerKind: ProviderKind;
  onWriteError: (error: unknown) => void;
}): AiClientDebugHooks | undefined {
  const runId = params.debugRunId;
  if (runId === null) return undefined;
  return {
    onEvent: async (event: AiClientDebugEvent): Promise<void> => {
      try {
        await persistAiDebugEvent({
          runId,
          providerKind: params.providerKind,
          event,
        });
      } catch (error) {
        params.onWriteError(error);
      }
    },
  };
}

export function AIGeneratorPanel(): JSX.Element {
  const { t } = useI18n();
  const panelScroll = useStableScrollbarDrag<HTMLDivElement>();
  const pushToast = useToastStore((state) => state.pushToast);
  const aiGeneration = useSettingsStore((state) => state.aiGeneration);
  const setAiActiveProviderKind = useSettingsStore((state) => state.setAiActiveProviderKind);
  const setAiProviderConfig = useSettingsStore((state) => state.setAiProviderConfig);
  const setAiPresets = useSettingsStore((state) => state.setAiPresets);
  const setAiMode = useSettingsStore((state) => state.setAiMode);
  const setAiResolution = useSettingsStore((state) => state.setAiResolution);
  const setAiSelectionMode = useSettingsStore((state) => state.setAiSelectionMode);
  const setAiLastPrompt = useSettingsStore((state) => state.setAiLastPrompt);
  const setAiImg2ImgExport = useSettingsStore((state) => state.setAiImg2ImgExport);
  const setAiDebugEnabled = useSettingsStore((state) => state.setAiDebugEnabled);
  const docWidth = useDocumentStore((state) => state.width);
  const docHeight = useDocumentStore((state) => state.height);
  const docBackgroundFillColor = useDocumentStore((state) => state.backgroundFillColor);
  const selectionBounds = useSelectionStore((state) => state.bounds);
  const hasSelection = useSelectionStore((state) => state.hasSelection);

  const [activeTab, setActiveTab] = useState<PanelTab>('generate');
  const [presetPromptState, setPresetPromptState] = useState<PresetPromptState>(null);
  const [activeGenerationCount, setActiveGenerationCount] = useState(0);
  const activeGenerationCountRef = useRef(0);
  const [isTestingProvider, setIsTestingProvider] = useState(false);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(
    aiGeneration.presets[0]?.id ?? null
  );
  const [showApiKeyPlain, setShowApiKeyPlain] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('idle');
  const [connectionMessage, setConnectionMessage] = useState('');
  const aiDebugPathHint = useMemo(() => getAiDebugDirectoryHint(), []);

  const activeProviderKind = aiGeneration.activeProviderKind;
  const activeProviderConfig = aiGeneration.providerConfigs[activeProviderKind];
  const [providerDraft, setProviderDraft] = useState<AiProviderConfig>(
    cloneProviderConfig(activeProviderConfig)
  );

  useEffect(() => {
    setProviderDraft({
      apiKey: activeProviderConfig.apiKey,
      baseUrl: activeProviderConfig.baseUrl,
      model: activeProviderConfig.model,
    });
    setConnectionStatus('idle');
    setConnectionMessage('');
  }, [
    activeProviderKind,
    activeProviderConfig.apiKey,
    activeProviderConfig.baseUrl,
    activeProviderConfig.model,
  ]);

  useEffect(() => {
    if (selectedPresetId && aiGeneration.presets.some((preset) => preset.id === selectedPresetId)) {
      return;
    }
    setSelectedPresetId(aiGeneration.presets[0]?.id ?? null);
  }, [aiGeneration.presets, selectedPresetId]);

  const selectedPreset = useMemo(
    () => aiGeneration.presets.find((preset) => preset.id === selectedPresetId) ?? null,
    [aiGeneration.presets, selectedPresetId]
  );

  const smartRatioPlan = useMemo(
    () => computeSmartCanvasResizePlan(docWidth, docHeight),
    [docHeight, docWidth]
  );

  const activeProviderMaskedKey = useMemo(
    () => maskApiKey(providerDraft.apiKey || activeProviderConfig.apiKey),
    [activeProviderConfig.apiKey, providerDraft.apiKey]
  );
  const isGenerating = activeGenerationCount > 0;
  const generateButtonClassName = getGenerateButtonClassName(isGenerating);
  const generateButtonLabel = isGenerating
    ? t('aiGenerator.action.generatingCount', { count: activeGenerationCount })
    : t('aiGenerator.action.generate');

  const applyProviderDraftPatch = (patch: Partial<AiProviderConfig>) => {
    setProviderDraft((prev) => ({
      apiKey: patch.apiKey ?? prev.apiKey,
      baseUrl: patch.baseUrl ?? prev.baseUrl,
      model: patch.model ?? prev.model,
    }));
  };

  const tryAcquireGenerationSlot = (): boolean => {
    if (activeGenerationCountRef.current >= MAX_CONCURRENT_GENERATIONS) {
      return false;
    }
    const next = activeGenerationCountRef.current + 1;
    activeGenerationCountRef.current = next;
    setActiveGenerationCount(next);
    return true;
  };

  const releaseGenerationSlot = (): void => {
    const next = Math.max(0, activeGenerationCountRef.current - 1);
    activeGenerationCountRef.current = next;
    setActiveGenerationCount(next);
  };

  const pushDebugCapturedToast = (runId: string | null): void => {
    if (!runId) return;
    pushToast(
      t('aiGenerator.toast.debugCaptured', {
        runId,
        path: aiDebugPathHint,
      }),
      { variant: 'info' }
    );
  };

  const resolveSelectionRegion = (): AiSelectionRegion | null => {
    if (!aiGeneration.selectionMode || !hasSelection) return null;
    return computePsGenerationRegion(selectionBounds, docWidth, docHeight);
  };

  const updateImg2ImgNumberSetting = (
    rawValue: string,
    min: number,
    max: number,
    key: 'maxSize' | 'quality'
  ): void => {
    const parsed = parsePositiveInt(rawValue);
    if (!parsed) return;
    setAiImg2ImgExport({
      [key]: clamp(parsed, min, max),
    });
  };

  const handleSaveProviderSettings = () => {
    setAiProviderConfig(activeProviderKind, providerDraft);
    pushToast(t('aiGenerator.toast.settingsSaved'), { variant: 'success' });
  };

  const handleTestConnection = async () => {
    setIsTestingProvider(true);
    setConnectionStatus('testing');
    setConnectionMessage(t('aiGenerator.provider.testing'));
    try {
      await aiImageClient.testConnection({
        providerKind: activeProviderKind,
        providerConfig: providerDraft,
        timeoutMs: 30_000,
      });
      setConnectionStatus('success');
      setConnectionMessage(t('aiGenerator.provider.connectionStatus.success'));
      pushToast(t('aiGenerator.toast.providerTestSuccess'), { variant: 'success' });
    } catch (error) {
      const message = getErrorMessage(error);
      setConnectionStatus('error');
      setConnectionMessage(t('aiGenerator.provider.connectionStatus.error', { message }));
      pushToast(t('aiGenerator.toast.providerTestFailed', { message }), { variant: 'error' });
    } finally {
      setIsTestingProvider(false);
    }
  };

  const handleOpenDebugFolder = async () => {
    try {
      const openedPath = await openAiDebugDirectory();
      pushToast(t('aiGenerator.toast.debugFolderOpened', { path: openedPath }), {
        variant: 'success',
      });
    } catch (error) {
      pushToast(
        t('aiGenerator.toast.debugFolderOpenFailed', {
          message: getErrorMessage(error),
        }),
        { variant: 'error' }
      );
    }
  };

  const handleAddPreset = () => {
    const promptText = aiGeneration.lastPrompt.trim();
    if (!promptText) {
      pushToast(t('aiGenerator.toast.emptyPrompt'), { variant: 'error' });
      return;
    }
    setPresetPromptState({
      kind: 'add',
      initialValue: t('aiGenerator.preset.defaultName'),
    });
  };

  const handlePresetChange = (nextPresetId: string | null) => {
    setSelectedPresetId(nextPresetId);
    if (!nextPresetId) return;
    const preset = aiGeneration.presets.find((item) => item.id === nextPresetId);
    if (!preset) return;
    setAiLastPrompt(preset.prompt);
    pushToast(t('aiGenerator.toast.presetApplied', { name: preset.name }), { variant: 'success' });
  };

  const handleSavePreset = () => {
    if (!selectedPreset) {
      pushToast(t('aiGenerator.toast.presetMissing'), { variant: 'error' });
      return;
    }
    const nextPresets = aiGeneration.presets.map((preset) =>
      preset.id === selectedPreset.id
        ? {
            ...preset,
            prompt: aiGeneration.lastPrompt,
            updatedAt: new Date().toISOString(),
          }
        : preset
    );
    setAiPresets(nextPresets);
    pushToast(t('aiGenerator.toast.presetSaved', { name: selectedPreset.name }), {
      variant: 'success',
    });
  };

  const handleRenamePreset = () => {
    if (!selectedPreset) {
      pushToast(t('aiGenerator.toast.presetMissing'), { variant: 'error' });
      return;
    }
    setPresetPromptState({
      kind: 'rename',
      id: selectedPreset.id,
      initialValue: selectedPreset.name,
    });
  };

  const handleConfirmPresetPrompt = (name: string) => {
    if (!presetPromptState) return;
    if (presetPromptState.kind === 'add') {
      const preset = {
        id: createAiPresetId(),
        name,
        prompt: aiGeneration.lastPrompt,
        updatedAt: new Date().toISOString(),
      };
      setAiPresets([...aiGeneration.presets, preset]);
      setSelectedPresetId(preset.id);
      pushToast(t('aiGenerator.toast.presetAdded', { name }), { variant: 'success' });
    } else {
      const nextPresets = aiGeneration.presets.map((preset) =>
        preset.id === presetPromptState.id
          ? {
              ...preset,
              name,
              updatedAt: new Date().toISOString(),
            }
          : preset
      );
      setAiPresets(nextPresets);
      pushToast(t('aiGenerator.toast.presetRenamed', { name }), { variant: 'success' });
    }
    setPresetPromptState(null);
  };

  const handleDeletePreset = () => {
    if (!selectedPreset) {
      pushToast(t('aiGenerator.toast.presetMissing'), { variant: 'error' });
      return;
    }
    const deletedPreset = { ...selectedPreset };
    const originalIndex = aiGeneration.presets.findIndex(
      (preset) => preset.id === deletedPreset.id
    );
    const nextPresets = aiGeneration.presets.filter((preset) => preset.id !== deletedPreset.id);
    setAiPresets(nextPresets);
    setSelectedPresetId(nextPresets[0]?.id ?? null);
    pushToast(t('aiGenerator.toast.presetDeleted'), {
      variant: 'info',
      action: {
        label: t('common.undo'),
        onClick: () => {
          const current = useSettingsStore.getState().aiGeneration.presets;
          if (current.some((item) => item.id === deletedPreset.id)) return;
          const restored = [...current];
          const insertAt =
            originalIndex >= 0 ? Math.min(originalIndex, restored.length) : restored.length;
          restored.splice(insertAt, 0, deletedPreset);
          setAiPresets(restored);
          setSelectedPresetId(deletedPreset.id);
        },
      },
    });
  };

  const handleSmartRatio = async () => {
    if (!smartRatioPlan.changed) {
      pushToast(
        t('aiGenerator.toast.smartRatioAlreadyMatched', {
          ratio: smartRatioPlan.targetRatio,
        }),
        { variant: 'info' }
      );
      return;
    }
    try {
      const resized = await useDocumentStore.getState().resizeCanvas({
        width: smartRatioPlan.targetWidth,
        height: smartRatioPlan.targetHeight,
        anchor: 'center',
        scaleContent: false,
        extensionColor: docBackgroundFillColor,
        resampleMode: 'bilinear',
      });
      if (!resized) throw Error('Resize rejected');
      pushToast(
        t('aiGenerator.toast.smartRatioResized', {
          from: `${docWidth}×${docHeight}`,
          to: `${smartRatioPlan.targetWidth}×${smartRatioPlan.targetHeight}`,
          ratio: smartRatioPlan.targetRatio,
        }),
        { variant: 'success' }
      );
    } catch (error) {
      pushToast(t('aiGenerator.toast.smartRatioFailed', { message: getErrorMessage(error) }), {
        variant: 'error',
      });
    }
  };

  const resolveInputImageForImg2Img = async (
    selectionRegion: AiSelectionRegion | null
  ): Promise<string> => {
    const win = window as AIGeneratorPanelWindow;
    if (typeof win.__getFlattenedImage !== 'function') {
      throw new Error(t('aiGenerator.error.missingFlattenApi'));
    }
    const flattened = await win.__getFlattenedImage();
    if (!flattened) {
      throw new Error(t('aiGenerator.error.flattenedImageUnavailable'));
    }

    const preprocessed = await preprocessImg2ImgInput(flattened, {
      maxSize: aiGeneration.img2imgExport.maxSize,
      quality: aiGeneration.img2imgExport.quality,
      payloadSoftLimitBytes: aiGeneration.img2imgExport.payloadSoftLimitBytes,
      selectionRegion,
    });

    return preprocessed.webpDataUrl;
  };

  const importGeneratedImage = async (
    imageDataUrl: string,
    selectionRegion: AiSelectionRegion | null,
    generatedImageSize: ImageSize
  ): Promise<void> => {
    const win = window as AIGeneratorPanelWindow;
    if (typeof win.__loadLayerImages !== 'function') {
      throw new Error(t('aiGenerator.error.missingLoadLayerApi'));
    }

    const layerIdsBeforeAdd = new Set(useDocumentStore.getState().layers.map((layer) => layer.id));
    useDocumentStore.getState().addLayer({
      name: t('aiGenerator.layerName', { time: nowTimeToken() }),
      type: 'raster',
      placement: 'top',
    });
    const targetLayerId = resolveNewlyAddedLayerId(layerIdsBeforeAdd);
    if (!targetLayerId) {
      throw new Error(t('aiGenerator.error.noTargetLayer'));
    }
    // Layer renderer syncs document layers in a later effect; wait briefly before import.
    await waitForNextAnimationFrame(2);

    const placement = computePsImportPlacement({
      imageWidth: generatedImageSize.width,
      imageHeight: generatedImageSize.height,
      canvasWidth: docWidth,
      canvasHeight: docHeight,
      region: selectionRegion,
    });

    await win.__loadLayerImages([
      {
        id: targetLayerId,
        imageData: imageDataUrl,
        offsetX: placement.offsetX,
        offsetY: placement.offsetY,
        drawWidth: placement.drawWidth,
        drawHeight: placement.drawHeight,
      },
    ]);
  };

  const handleGenerate = async () => {
    const prompt = aiGeneration.lastPrompt.trim();
    if (!prompt) {
      pushToast(t('aiGenerator.toast.emptyPrompt'), { variant: 'error' });
      return;
    }
    if (!tryAcquireGenerationSlot()) {
      pushToast(
        t('aiGenerator.toast.concurrentLimitReached', { max: MAX_CONCURRENT_GENERATIONS }),
        { variant: 'info' }
      );
      return;
    }

    const ratio = computeGenerationRatio({
      canvasWidth: docWidth,
      canvasHeight: docHeight,
      selectionEnabled: aiGeneration.selectionMode,
      hasSelection,
      selectionBounds,
    });
    const selectionRegion = resolveSelectionRegion();
    const debugRunId = aiGeneration.debug.enabled ? createAiDebugRunId() : null;
    const debugWriteErrors: string[] = [];
    const debugHooks = createAiDebugHooks({
      debugRunId,
      providerKind: activeProviderKind,
      onWriteError: (error) => {
        if (debugWriteErrors.length === 0) {
          debugWriteErrors.push(getErrorMessage(error));
        }
      },
    });

    try {
      let inputImageDataUrl: string | undefined;

      if (aiGeneration.lastMode === 'img2img') {
        inputImageDataUrl = await resolveInputImageForImg2Img(selectionRegion);
      }

      const generatedDataUrl = await aiImageClient.generate({
        providerKind: activeProviderKind,
        providerConfig: activeProviderConfig,
        prompt,
        mode: aiGeneration.lastMode,
        resolution: aiGeneration.resolution,
        ratio,
        inputImageDataUrl,
        debugHooks,
      });

      const generatedImageSize = await ensureImageDataUrlDecodable(generatedDataUrl);
      await importGeneratedImage(generatedDataUrl, selectionRegion, generatedImageSize);
      pushToast(t('aiGenerator.toast.generateSuccess'), { variant: 'success' });
      pushDebugCapturedToast(debugRunId);
    } catch (error) {
      pushToast(t('aiGenerator.toast.generateFailed', { message: getErrorMessage(error) }), {
        variant: 'error',
      });
      pushDebugCapturedToast(debugRunId);
    } finally {
      if (debugWriteErrors.length > 0) {
        pushToast(t('aiGenerator.toast.debugWriteFailed', { message: debugWriteErrors[0] ?? '' }), {
          variant: 'error',
        });
      }
      releaseGenerationSlot();
    }
  };

  const handlePromptKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!isGenerateShortcutPressed(event)) return;
    event.preventDefault();
    void handleGenerate();
  };

  return (
    <div className="ai-generator-panel" ref={panelScroll.containerRef} {...panelScroll.events}>
      <div className="ai-generator-tabs">
        <button
          type="button"
          className={`ai-generator-tab-btn${activeTab === 'generate' ? ' active' : ''}`}
          onClick={() => setActiveTab('generate')}
        >
          {t('aiGenerator.tab.generate')}
        </button>
        <button
          type="button"
          className={`ai-generator-tab-btn${activeTab === 'settings' ? ' active' : ''}`}
          onClick={() => setActiveTab('settings')}
        >
          {t('aiGenerator.tab.settings')}
        </button>
      </div>

      {activeTab === 'generate' && (
        <>
          <section className="ai-generator-section">
            <div className="ai-generator-mode">
              <button
                type="button"
                className={`ai-generator-mode-btn${aiGeneration.lastMode === 'text2img' ? ' active' : ''}`}
                onClick={() => setAiMode('text2img')}
              >
                {t('aiGenerator.mode.text2img')}
              </button>
              <button
                type="button"
                className={`ai-generator-mode-btn${aiGeneration.lastMode === 'img2img' ? ' active' : ''}`}
                onClick={() => setAiMode('img2img')}
              >
                {t('aiGenerator.mode.img2img')}
              </button>
            </div>
          </section>

          <section className="ai-generator-section">
            <div className="ai-generator-preset-row">
              <select
                className="ai-generator-preset-select"
                aria-label={t('aiGenerator.preset.title')}
                value={selectedPresetId ?? ''}
                onChange={(event) => handlePresetChange(event.target.value || null)}
              >
                <option value="">{t('aiGenerator.preset.selectPlaceholder')}</option>
                {aiGeneration.presets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.name}
                  </option>
                ))}
              </select>
              <details className="ai-generator-presets-disclosure">
                <summary className="ai-generator-presets-summary">
                  <span>{t('aiGenerator.preset.title')}</span>
                  {selectedPreset && (
                    <span className="ai-generator-meta">{selectedPreset.name}</span>
                  )}
                </summary>
                <div className="ai-generator-actions ai-generator-actions--preset">
                  <button
                    type="button"
                    className="ai-generator-btn ghost"
                    onClick={handleAddPreset}
                  >
                    <Plus size={14} />
                    <span>{t('aiGenerator.preset.add')}</span>
                  </button>
                  <button
                    type="button"
                    className="ai-generator-btn ghost"
                    onClick={handleSavePreset}
                  >
                    <Save size={14} />
                    <span>{t('aiGenerator.preset.save')}</span>
                  </button>
                  <button
                    type="button"
                    className="ai-generator-btn ghost"
                    onClick={handleRenamePreset}
                  >
                    <RefreshCw size={14} />
                    <span>{t('aiGenerator.preset.rename')}</span>
                  </button>
                  <button
                    type="button"
                    className="ai-generator-btn ghost danger"
                    onClick={handleDeletePreset}
                  >
                    <Trash2 size={14} />
                    <span>{t('aiGenerator.preset.delete')}</span>
                  </button>
                </div>
              </details>
            </div>
          </section>

          <section className="ai-generator-section">
            <label className="ai-generator-field">
              <span>{t('aiGenerator.prompt')}</span>
              <textarea
                value={aiGeneration.lastPrompt}
                onChange={(event) => setAiLastPrompt(event.target.value)}
                onKeyDown={handlePromptKeyDown}
                placeholder={t('aiGenerator.promptPlaceholder')}
                rows={5}
              />
            </label>
          </section>

          <section className="ai-generator-section">
            <div className="ai-generator-grid">
              <label className="ai-generator-field">
                <span>{t('aiGenerator.resolution')}</span>
                <select
                  value={aiGeneration.resolution}
                  onChange={(event) =>
                    setAiResolution(event.target.value as (typeof AI_RESOLUTIONS)[number])
                  }
                >
                  {AI_RESOLUTIONS.map((resolution) => (
                    <option key={resolution} value={resolution}>
                      {resolution}
                    </option>
                  ))}
                </select>
              </label>
              <div className="ai-generator-field">
                <span>{t('aiGenerator.smartRatio')}</span>
                <button type="button" className="ai-generator-btn ghost" onClick={handleSmartRatio}>
                  <span>{t('aiGenerator.smartRatio')}</span>
                  <span className="ai-generator-meta">{smartRatioPlan.targetRatio}</span>
                </button>
              </div>
            </div>
            <button
              type="button"
              data-testid="ai-generate-action"
              className={generateButtonClassName}
              onClick={() => void handleGenerate()}
            >
              <Sparkles size={14} />
              <span>{generateButtonLabel}</span>
            </button>
          </section>
        </>
      )}

      {activeTab === 'settings' && (
        <section className="ai-generator-section">
          <div className="ai-generator-section-title">{t('aiGenerator.provider.title')}</div>

          <label className="ai-generator-field">
            <span>{t('aiGenerator.provider.type')}</span>
            <select
              value={activeProviderKind}
              onChange={(event) => setAiActiveProviderKind(event.target.value as ProviderKind)}
            >
              {AI_PROVIDER_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {t(`aiGenerator.provider.kind.${kind}`)}
                </option>
              ))}
            </select>
          </label>

          <div className="ai-generator-actions">
            <button
              type="button"
              className="ai-generator-btn ghost"
              onClick={handleSaveProviderSettings}
            >
              <Save size={14} />
              <span>{t('common.save')}</span>
            </button>
            <button
              type="button"
              className="ai-generator-btn ghost"
              onClick={() => void handleTestConnection()}
              disabled={isTestingProvider}
            >
              <RefreshCw size={14} />
              <span>
                {isTestingProvider
                  ? t('aiGenerator.provider.testing')
                  : t('aiGenerator.provider.testConnection')}
              </span>
            </button>
          </div>

          {connectionStatus !== 'idle' && (
            <div className={`ai-generator-connection ai-generator-connection--${connectionStatus}`}>
              {connectionMessage}
            </div>
          )}

          <label className="ai-generator-field">
            <span>{t('aiGenerator.provider.apiKey')}</span>
            <input
              type={showApiKeyPlain ? 'text' : 'password'}
              value={providerDraft.apiKey}
              onChange={(event) => applyProviderDraftPatch({ apiKey: event.target.value })}
              placeholder={activeProviderMaskedKey || t('aiGenerator.provider.apiKeyPlaceholder')}
            />
          </label>
          <label className="ai-generator-field">
            <span>{t('aiGenerator.provider.baseUrl')}</span>
            <input
              value={providerDraft.baseUrl}
              onChange={(event) => applyProviderDraftPatch({ baseUrl: event.target.value })}
            />
          </label>
          <label className="ai-generator-field">
            <span>{t('aiGenerator.provider.model')}</span>
            <input
              value={providerDraft.model}
              onChange={(event) => applyProviderDraftPatch({ model: event.target.value })}
            />
          </label>

          <label className="ai-generator-switch">
            <input
              type="checkbox"
              checked={showApiKeyPlain}
              onChange={(event) => setShowApiKeyPlain(event.target.checked)}
            />
            <span>{t('aiGenerator.provider.showApiKey')}</span>
          </label>

          <label className="ai-generator-switch">
            <input
              type="checkbox"
              checked={aiGeneration.selectionMode}
              onChange={(event) => setAiSelectionMode(event.target.checked)}
            />
            <span>{t('aiGenerator.selectionMode')}</span>
          </label>

          <label className="ai-generator-switch">
            <input
              type="checkbox"
              checked={aiGeneration.debug.enabled}
              onChange={(event) => setAiDebugEnabled(event.target.checked)}
            />
            <span>{t('aiGenerator.debug.enable')}</span>
          </label>

          <label className="ai-generator-field">
            <span>{t('aiGenerator.debug.logPath')}</span>
            <div className="ai-generator-debug-row">
              <button
                type="button"
                className="ai-generator-btn ghost"
                onClick={() => void handleOpenDebugFolder()}
              >
                <span>{t('aiGenerator.debug.openFolder')}</span>
              </button>
              <code className="ai-generator-debug-path">{aiDebugPathHint}</code>
            </div>
          </label>

          <div className="ai-generator-grid">
            <label className="ai-generator-field">
              <span>{t('aiGenerator.maxSize')}</span>
              <input
                value={String(aiGeneration.img2imgExport.maxSize)}
                onChange={(event) =>
                  updateImg2ImgNumberSetting(
                    event.target.value,
                    AI_IMG2IMG_MAX_SIZE_RANGE.min,
                    AI_IMG2IMG_MAX_SIZE_RANGE.max,
                    'maxSize'
                  )
                }
              />
            </label>

            <label className="ai-generator-field">
              <span>{t('aiGenerator.quality')}</span>
              <input
                value={String(aiGeneration.img2imgExport.quality)}
                onChange={(event) =>
                  updateImg2ImgNumberSetting(
                    event.target.value,
                    AI_IMG2IMG_QUALITY_RANGE.min,
                    AI_IMG2IMG_QUALITY_RANGE.max,
                    'quality'
                  )
                }
              />
            </label>
          </div>
        </section>
      )}
      <InlinePromptModal
        isOpen={presetPromptState !== null}
        title={
          presetPromptState?.kind === 'rename'
            ? t('aiGenerator.preset.rename')
            : t('aiGenerator.preset.add')
        }
        label={
          presetPromptState?.kind === 'rename'
            ? t('aiGenerator.preset.promptRename')
            : t('aiGenerator.preset.promptName')
        }
        initialValue={presetPromptState?.initialValue ?? ''}
        onConfirm={handleConfirmPresetPrompt}
        onCancel={() => setPresetPromptState(null)}
      />
    </div>
  );
}
