import { useEffect, useMemo, useState } from 'react';
import { Plus, RefreshCw, Save, Sparkles, Trash2 } from 'lucide-react';
import { useI18n } from '@/i18n';
import { aiImageClient, AiImageClientError, type AiClientDebugEvent } from '@/ai/aiImageClient';
import { useDocumentStore } from '@/stores/document';
import type { SelectionBounds } from '@/stores/selection';
import { useSelectionStore } from '@/stores/selection';
import { useSettingsStore } from '@/stores/settings';
import { useToastStore } from '@/stores/toast';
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

function parsePositiveInt(value: string): number | null {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function normalizeSelectionRegion(
  bounds: SelectionBounds | null,
  docWidth: number,
  docHeight: number
): AiSelectionRegion | null {
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
    return null;
  }
  const x = clamp(Math.floor(bounds.x), 0, Math.max(docWidth - 1, 0));
  const y = clamp(Math.floor(bounds.y), 0, Math.max(docHeight - 1, 0));
  const width = clamp(Math.round(bounds.width), 1, Math.max(docWidth - x, 1));
  const height = clamp(Math.round(bounds.height), 1, Math.max(docHeight - y, 1));
  return { x, y, width, height };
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

async function ensureImageDataUrlDecodable(dataUrl: string): Promise<void> {
  if (!dataUrl.startsWith('data:image/')) {
    throw new Error('Generated payload is not an image data URL.');
  }
  await new Promise<void>((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        reject(new Error('Generated image dimensions are invalid.'));
        return;
      }
      resolve();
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

export function AIGeneratorPanel(): JSX.Element {
  const { t } = useI18n();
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
  const [isGenerating, setIsGenerating] = useState(false);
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
    setProviderDraft(cloneProviderConfig(activeProviderConfig));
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

  const applyProviderDraftPatch = (patch: Partial<AiProviderConfig>) => {
    setProviderDraft((prev) => ({
      apiKey: patch.apiKey ?? prev.apiKey,
      baseUrl: patch.baseUrl ?? prev.baseUrl,
      model: patch.model ?? prev.model,
    }));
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
    const name = window
      .prompt(t('aiGenerator.preset.promptName'), t('aiGenerator.preset.defaultName'))
      ?.trim();
    if (!name) return;
    const preset = {
      id: createAiPresetId(),
      name,
      prompt: aiGeneration.lastPrompt,
      updatedAt: new Date().toISOString(),
    };
    setAiPresets([...aiGeneration.presets, preset]);
    setSelectedPresetId(preset.id);
    pushToast(t('aiGenerator.toast.presetAdded', { name }), { variant: 'success' });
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
    const nextName = window
      .prompt(t('aiGenerator.preset.promptRename'), selectedPreset.name)
      ?.trim();
    if (!nextName) return;
    const nextPresets = aiGeneration.presets.map((preset) =>
      preset.id === selectedPreset.id
        ? {
            ...preset,
            name: nextName,
            updatedAt: new Date().toISOString(),
          }
        : preset
    );
    setAiPresets(nextPresets);
    pushToast(t('aiGenerator.toast.presetRenamed', { name: nextName }), { variant: 'success' });
  };

  const handleDeletePreset = () => {
    if (!selectedPreset) {
      pushToast(t('aiGenerator.toast.presetMissing'), { variant: 'error' });
      return;
    }
    const confirmed = window.confirm(
      t('aiGenerator.confirm.deletePreset', { name: selectedPreset.name })
    );
    if (!confirmed) return;
    const nextPresets = aiGeneration.presets.filter((preset) => preset.id !== selectedPreset.id);
    setAiPresets(nextPresets);
    setSelectedPresetId(nextPresets[0]?.id ?? null);
    pushToast(t('aiGenerator.toast.presetDeleted'), { variant: 'success' });
  };

  const handleSmartRatio = () => {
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
      useDocumentStore.getState().resizeCanvas({
        width: smartRatioPlan.targetWidth,
        height: smartRatioPlan.targetHeight,
        anchor: 'center',
        scaleContent: false,
        extensionColor: docBackgroundFillColor,
        resampleMode: 'bilinear',
      });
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

  const resolveInputImageForImg2Img = async (): Promise<{
    inputImageDataUrl: string;
    selectionRegion: AiSelectionRegion | null;
  }> => {
    const win = window as AIGeneratorPanelWindow;
    if (typeof win.__getFlattenedImage !== 'function') {
      throw new Error(t('aiGenerator.error.missingFlattenApi'));
    }
    const flattened = await win.__getFlattenedImage();
    if (!flattened) {
      throw new Error(t('aiGenerator.error.flattenedImageUnavailable'));
    }

    let selectionRegion: AiSelectionRegion | null = null;
    if (aiGeneration.selectionMode) {
      if (hasSelection) {
        selectionRegion = normalizeSelectionRegion(selectionBounds, docWidth, docHeight);
      } else {
        pushToast(t('aiGenerator.toast.selectionFallbackCanvas'), { variant: 'info' });
      }
    }

    const preprocessed = await preprocessImg2ImgInput(flattened, {
      maxSize: aiGeneration.img2imgExport.maxSize,
      quality: aiGeneration.img2imgExport.quality,
      payloadSoftLimitBytes: aiGeneration.img2imgExport.payloadSoftLimitBytes,
      selectionRegion,
    });

    return {
      inputImageDataUrl: preprocessed.webpDataUrl,
      selectionRegion,
    };
  };

  const importGeneratedImage = async (
    imageDataUrl: string,
    selectionRegion: AiSelectionRegion | null
  ): Promise<void> => {
    const win = window as AIGeneratorPanelWindow;
    if (typeof win.__loadLayerImages !== 'function') {
      throw new Error(t('aiGenerator.error.missingLoadLayerApi'));
    }

    useDocumentStore.getState().addLayer({
      name: t('aiGenerator.layerName', { time: nowTimeToken() }),
      type: 'raster',
    });
    // Layer renderer syncs document layers in a later effect; wait briefly before import.
    await waitForNextAnimationFrame(2);
    const targetLayerId = useDocumentStore.getState().activeLayerId;
    if (!targetLayerId) {
      throw new Error(t('aiGenerator.error.noTargetLayer'));
    }

    await win.__loadLayerImages([
      {
        id: targetLayerId,
        imageData: imageDataUrl,
        offsetX: selectionRegion?.x ?? 0,
        offsetY: selectionRegion?.y ?? 0,
        drawWidth: selectionRegion?.width ?? docWidth,
        drawHeight: selectionRegion?.height ?? docHeight,
      },
    ]);
  };

  const handleGenerate = async () => {
    const prompt = aiGeneration.lastPrompt.trim();
    if (!prompt) {
      pushToast(t('aiGenerator.toast.emptyPrompt'), { variant: 'error' });
      return;
    }

    const ratio = computeGenerationRatio({
      canvasWidth: docWidth,
      canvasHeight: docHeight,
      selectionEnabled: aiGeneration.selectionMode,
      hasSelection,
      selectionBounds,
    });
    const debugRunId = aiGeneration.debug.enabled ? createAiDebugRunId() : null;
    const debugWriteErrors: string[] = [];
    const debugHooks =
      debugRunId === null
        ? undefined
        : {
            onEvent: async (event: AiClientDebugEvent) => {
              try {
                await persistAiDebugEvent({
                  runId: debugRunId,
                  providerKind: activeProviderKind,
                  event,
                });
              } catch (error) {
                if (debugWriteErrors.length === 0) {
                  debugWriteErrors.push(getErrorMessage(error));
                }
              }
            },
          };

    setIsGenerating(true);
    try {
      let inputImageDataUrl: string | undefined;
      let selectionRegion: AiSelectionRegion | null = null;

      if (aiGeneration.lastMode === 'img2img') {
        const resolved = await resolveInputImageForImg2Img();
        inputImageDataUrl = resolved.inputImageDataUrl;
        selectionRegion = resolved.selectionRegion;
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

      await ensureImageDataUrlDecodable(generatedDataUrl);
      await importGeneratedImage(generatedDataUrl, selectionRegion);
      pushToast(t('aiGenerator.toast.generateSuccess'), { variant: 'success' });
      if (debugRunId) {
        pushToast(
          t('aiGenerator.toast.debugCaptured', {
            runId: debugRunId,
            path: aiDebugPathHint,
          }),
          { variant: 'info' }
        );
      }
    } catch (error) {
      pushToast(t('aiGenerator.toast.generateFailed', { message: getErrorMessage(error) }), {
        variant: 'error',
      });
      if (debugRunId) {
        pushToast(
          t('aiGenerator.toast.debugCaptured', {
            runId: debugRunId,
            path: aiDebugPathHint,
          }),
          { variant: 'info' }
        );
      }
    } finally {
      if (debugWriteErrors.length > 0) {
        pushToast(t('aiGenerator.toast.debugWriteFailed', { message: debugWriteErrors[0] ?? '' }), {
          variant: 'error',
        });
      }
      setIsGenerating(false);
    }
  };

  return (
    <div className="ai-generator-panel">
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
            <div className="ai-generator-section-title">{t('aiGenerator.preset.title')}</div>
            <div className="ai-generator-preset-row">
              <select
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
              <div className="ai-generator-actions ai-generator-actions--preset">
                <button type="button" className="ai-generator-btn ghost" onClick={handleAddPreset}>
                  <Plus size={14} />
                  <span>{t('aiGenerator.preset.add')}</span>
                </button>
                <button type="button" className="ai-generator-btn ghost" onClick={handleSavePreset}>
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
            </div>
          </section>

          <section className="ai-generator-section">
            <label className="ai-generator-field">
              <span>{t('aiGenerator.prompt')}</span>
              <textarea
                value={aiGeneration.lastPrompt}
                onChange={(event) => setAiLastPrompt(event.target.value)}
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
              className="ai-generator-btn primary"
              onClick={() => void handleGenerate()}
              disabled={isGenerating}
            >
              <Sparkles size={14} />
              <span>
                {isGenerating
                  ? t('aiGenerator.action.generating')
                  : t('aiGenerator.action.generate')}
              </span>
            </button>
          </section>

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
                onChange={(event) => {
                  const parsed = parsePositiveInt(event.target.value);
                  if (!parsed) return;
                  setAiImg2ImgExport({
                    maxSize: clamp(
                      parsed,
                      AI_IMG2IMG_MAX_SIZE_RANGE.min,
                      AI_IMG2IMG_MAX_SIZE_RANGE.max
                    ),
                  });
                }}
              />
            </label>

            <label className="ai-generator-field">
              <span>{t('aiGenerator.quality')}</span>
              <input
                value={String(aiGeneration.img2imgExport.quality)}
                onChange={(event) => {
                  const parsed = parsePositiveInt(event.target.value);
                  if (!parsed) return;
                  setAiImg2ImgExport({
                    quality: clamp(
                      parsed,
                      AI_IMG2IMG_QUALITY_RANGE.min,
                      AI_IMG2IMG_QUALITY_RANGE.max
                    ),
                  });
                }}
              />
            </label>
          </div>
        </section>
      )}
    </div>
  );
}
