import { isToneTool } from '@/utils/toneStroke';
import { ToneOptions } from './ToneOptions';
import { Eye, Paintbrush, PenTool, Ruler, SlidersHorizontal, Waves } from 'lucide-react';
import { useNonLinearSlider } from '@/hooks/useNonLinearSlider';
import { useStableRangeInput } from '@/hooks/useStableRangeInput';
import { useDocumentStore } from '@/stores/document';
import { useToolStore } from '@/stores/tool';
import { useTabletStore } from '@/stores/tablet';
import { usePanelStore } from '@/stores/panel';
import { useToastStore } from '@/stores/toast';
import { useShortcutLabel } from '@/shortcuts/store';
import { BRUSH_SIZE_SLIDER_CONFIG, MAX_BRUSH_SIZE, MIN_BRUSH_SIZE } from '@/utils/sliderScales';
import { useI18n } from '@/i18n';
import { EditableNumericValue } from './EditableNumericValue';

const ICON_PROPS = { size: 18, strokeWidth: 1.5 } as const;
const BRUSH_SIZE_MIN = MIN_BRUSH_SIZE;
const BRUSH_SIZE_MAX = MAX_BRUSH_SIZE;
const UNIT_PERCENT_MIN = 1;
const UNIT_PERCENT_MAX = 100;
const UNIT_VALUE_MIN = 0.01;
const UNIT_VALUE_MAX = 1;
const UNIT_VALUE_STEP = 0.01;

function percentToUnit(value: number): number {
  return Math.round(value) / 100;
}

function resolveTilingPreviewTitle(params: {
  tilingEnabled: boolean;
  tilingPreviewBlocked: boolean;
  maxCanvasDimension: number | null;
  tilingPreviewLabel: string;
  t: (key: string, params?: Record<string, string | number>) => string;
}): string {
  const { tilingEnabled, tilingPreviewBlocked, maxCanvasDimension, tilingPreviewLabel, t } = params;
  if (!tilingEnabled) {
    return t('toolbar.brush.tilingPreviewDisabledHint');
  }
  if (tilingPreviewBlocked) {
    return t('toolbar.brush.tilingPreviewUnsupportedHint', {
      max: maxCanvasDimension ?? '?',
    });
  }
  return tilingPreviewLabel;
}

/** Pressure toggle button component */
function PressureToggle({
  enabled,
  onToggle,
  title,
}: {
  enabled: boolean;
  onToggle: () => void;
  title: string;
}) {
  return (
    <button
      type="button"
      className={`pressure-toggle ${enabled ? 'active' : ''}`}
      onClick={onToggle}
      title={title}
      aria-label={title}
      aria-pressed={enabled}
    >
      <PenTool size={11} strokeWidth={2} />
    </button>
  );
}

export function BrushToolbar(): JSX.Element {
  const { t } = useI18n();
  const pushToast = useToastStore((s) => s.pushToast);
  const brushLibraryShortcut = useShortcutLabel('panel.brushLibrary.toggle');
  const {
    currentTool,
    brushSize,
    eraserSize,
    setCurrentSize,
    commitBrushConfigRevision,
    brushFlow,
    setBrushFlow,
    brushOpacity,
    setBrushOpacity,
    pressureSizeEnabled,
    togglePressureSize,
    toolSmoothingMode,
    toggleToolSmoothingMode,
    pressureFlowEnabled,
    togglePressureFlow,
    pressureOpacityEnabled,
    togglePressureOpacity,
    lineMode,
    toggleLineMode,
    tilingEnabled,
    tilingPreviewEnabled,
    gpuTilingPreviewSupported,
    gpuTilingPreviewMaxCanvasDimension,
    toggleTiling,
    toggleTilingPreview,
    eraserBackgroundMode,
    toggleEraserBackgroundMode,
  } = useToolStore();
  const { width: canvasWidth, height: canvasHeight } = useDocumentStore();
  const tabletStatus = useTabletStore((s) => s.status);
  const tabletStreaming = useTabletStore((s) => s.isStreaming);
  const isTabletPressureReady = tabletStatus === 'Connected' || tabletStreaming;
  const resolvePressureTitle = (enabled: boolean, baseLabel: string): string =>
    enabled && !isTabletPressureReady
      ? t('toolbar.brush.pressureNoTabletHint', { label: baseLabel })
      : baseLabel;

  // Brush panel toggle
  const brushPanelOpen = usePanelStore((s) => s.panels['brush-panel']?.isOpen);
  const openPanel = usePanelStore((s) => s.openPanel);
  const closePanel = usePanelStore((s) => s.closePanel);

  function toggleBrushPanel(): void {
    if (brushPanelOpen) {
      closePanel('brush-panel');
    } else {
      openPanel('brush-panel');
    }
  }

  function openBrushLibrary(): void {
    const win = window as Window & { __openBrushLibrary?: () => void };
    win.__openBrushLibrary?.();
  }

  // Get current tool size (brush or eraser)
  const currentSize = currentTool === 'eraser' ? eraserSize : brushSize;

  const {
    sliderPosition: sizeSliderPosition,
    internalMax: sizeSliderMax,
    calculateValue: calculateSizeValue,
  } = useNonLinearSlider({
    value: currentSize,
    min: BRUSH_SIZE_MIN,
    max: BRUSH_SIZE_MAX,
    nonLinearConfig: BRUSH_SIZE_SLIDER_CONFIG,
  });

  const sizeRangeInput = useStableRangeInput({
    min: 0,
    max: sizeSliderMax,
    step: 1,
    onValueChange: (nextValue) => setCurrentSize(calculateSizeValue(nextValue)),
    onValueCommit: () => commitBrushConfigRevision(),
  });
  const flowRangeInput = useStableRangeInput({
    min: UNIT_VALUE_MIN,
    max: UNIT_VALUE_MAX,
    step: UNIT_VALUE_STEP,
    onValueChange: setBrushFlow,
    onValueCommit: () => commitBrushConfigRevision(),
  });
  const opacityRangeInput = useStableRangeInput({
    min: UNIT_VALUE_MIN,
    max: UNIT_VALUE_MAX,
    step: UNIT_VALUE_STEP,
    onValueChange: setBrushOpacity,
    onValueCommit: () => commitBrushConfigRevision(),
  });

  const roundedCurrentSize = Math.round(currentSize);
  const flowPercent = Math.round(brushFlow * 100);
  const opacityPercent = Math.round(brushOpacity * 100);
  const documentKind = useDocumentStore((s) => s.metadata.documentKind);
  const isSkysphereDocument = documentKind === 'skysphere';
  const effectiveTilingEnabled = isSkysphereDocument || tilingEnabled;
  const tilingLabel = t(
    isSkysphereDocument ? 'toolbar.brush.skysphereTiling' : 'toolbar.brush.tiling'
  );
  const tilingPreviewLabel = t(
    isSkysphereDocument ? 'toolbar.brush.skysphereTilingPreview' : 'toolbar.brush.tilingPreview'
  );
  const tilingButtonTitle = isSkysphereDocument
    ? t('toolbar.brush.skysphereTilingForced')
    : tilingLabel;
  const tilingPreviewBlocked = effectiveTilingEnabled && !gpuTilingPreviewSupported;
  const tilingPreviewTitle = resolveTilingPreviewTitle({
    tilingEnabled: effectiveTilingEnabled,
    tilingPreviewBlocked,
    maxCanvasDimension: gpuTilingPreviewMaxCanvasDimension,
    tilingPreviewLabel,
    t,
  });

  function handleToggleTilingPreview(): void {
    if (!effectiveTilingEnabled) return;
    if (tilingPreviewBlocked) {
      pushToast(
        t('toolbar.brush.tilingPreviewUnsupportedToast', {
          width: canvasWidth,
          height: canvasHeight,
        }),
        {
          variant: 'error',
          durationMs: 3600,
        }
      );
      return;
    }
    toggleTilingPreview(isSkysphereDocument);
  }

  return (
    <div
      className={`toolbar-section brush-settings${isToneTool(currentTool) ? ' tone-settings' : ''}`}
    >
      <div className="setting">
        <span className="setting-label">{t('toolbar.brush.size')}</span>
        <PressureToggle
          enabled={pressureSizeEnabled}
          onToggle={togglePressureSize}
          title={resolvePressureTitle(pressureSizeEnabled, t('toolbar.brush.pressureAffectsSize'))}
        />
        <input
          ref={sizeRangeInput.inputRef}
          type="range"
          min={0}
          max={sizeSliderMax}
          step={1}
          value={sizeSliderPosition}
          onChange={(e) => setCurrentSize(calculateSizeValue(Number(e.target.value)))}
          {...sizeRangeInput.events}
        />
        <EditableNumericValue
          value={roundedCurrentSize}
          displayValue={`${roundedCurrentSize}px`}
          min={BRUSH_SIZE_MIN}
          max={BRUSH_SIZE_MAX}
          editTitle={t('common.clickToEditValue')}
          inputAriaLabel={t('toolbar.brush.size')}
          onCommit={(nextValue) => {
            setCurrentSize(Math.round(nextValue));
            commitBrushConfigRevision();
          }}
        />
      </div>

      {isToneTool(currentTool) ? (
        <ToneOptions />
      ) : (
        <>
          <div className="setting">
            <span className="setting-label">{t('toolbar.brush.flow')}</span>
            <PressureToggle
              enabled={pressureFlowEnabled}
              onToggle={togglePressureFlow}
              title={resolvePressureTitle(
                pressureFlowEnabled,
                t('toolbar.brush.pressureAffectsFlow')
              )}
            />
            <input
              ref={flowRangeInput.inputRef}
              type="range"
              min={UNIT_VALUE_MIN}
              max={UNIT_VALUE_MAX}
              step={UNIT_VALUE_STEP}
              value={brushFlow}
              onChange={(e) => setBrushFlow(Number(e.target.value))}
              {...flowRangeInput.events}
            />
            <EditableNumericValue
              value={flowPercent}
              displayValue={`${flowPercent}%`}
              min={UNIT_PERCENT_MIN}
              max={UNIT_PERCENT_MAX}
              editTitle={t('common.clickToEditValue')}
              inputAriaLabel={t('toolbar.brush.flow')}
              onCommit={(nextValue) => {
                setBrushFlow(percentToUnit(nextValue));
                commitBrushConfigRevision();
              }}
            />
          </div>

          <div className="setting">
            <span className="setting-label">{t('toolbar.brush.opacity')}</span>
            <PressureToggle
              enabled={pressureOpacityEnabled}
              onToggle={togglePressureOpacity}
              title={resolvePressureTitle(
                pressureOpacityEnabled,
                t('toolbar.brush.pressureAffectsOpacity')
              )}
            />
            <input
              ref={opacityRangeInput.inputRef}
              type="range"
              min={UNIT_VALUE_MIN}
              max={UNIT_VALUE_MAX}
              step={UNIT_VALUE_STEP}
              value={brushOpacity}
              onChange={(e) => setBrushOpacity(Number(e.target.value))}
              {...opacityRangeInput.events}
            />
            <EditableNumericValue
              value={opacityPercent}
              displayValue={`${opacityPercent}%`}
              min={UNIT_PERCENT_MIN}
              max={UNIT_PERCENT_MAX}
              editTitle={t('common.clickToEditValue')}
              inputAriaLabel={t('toolbar.brush.opacity')}
              onCommit={(nextValue) => {
                setBrushOpacity(percentToUnit(nextValue));
                commitBrushConfigRevision();
              }}
            />
          </div>
        </>
      )}
      {currentTool === 'eraser' && (
        <button
          className="tool-option-btn"
          onClick={toggleEraserBackgroundMode}
          title={t('toolbar.brush.eraserBackgroundMode')}
        >
          {eraserBackgroundMode === 'background-color'
            ? t('toolbar.brush.eraseToBgColor')
            : t('toolbar.brush.eraseToTransparent')}
        </button>
      )}

      <button
        className={`tool-btn ${lineMode === 'ruler' ? 'active' : ''}`}
        onClick={toggleLineMode}
        title={t('toolbar.brush.lineMode.ruler')}
        aria-label={t('toolbar.brush.lineMode.ruler')}
        aria-pressed={lineMode === 'ruler'}
      >
        <Ruler {...ICON_PROPS} />
      </button>

      <button
        className={`tool-btn ${toolSmoothingMode === 'basic' ? 'active' : ''}`}
        onClick={toggleToolSmoothingMode}
        title={t('toolbar.brush.basicSmoothing')}
        aria-label={t('toolbar.brush.basicSmoothing')}
        aria-pressed={toolSmoothingMode === 'basic'}
      >
        <Waves {...ICON_PROPS} />
      </button>

      <div className="tiling-controls">
        <button
          className={`tool-option-btn ${effectiveTilingEnabled ? 'active' : ''}`}
          onClick={isSkysphereDocument ? undefined : toggleTiling}
          disabled={isSkysphereDocument}
          title={tilingButtonTitle}
          aria-pressed={effectiveTilingEnabled}
        >
          {t('toolbar.brush.tiling')}
        </button>

        <button
          className={`tool-option-btn tiling-preview-btn ${tilingPreviewEnabled ? 'active' : ''}`}
          onClick={handleToggleTilingPreview}
          disabled={!effectiveTilingEnabled}
          title={tilingPreviewTitle}
          aria-label={tilingPreviewLabel}
        >
          <Eye {...ICON_PROPS} />
        </button>
      </div>

      <button
        className="tool-btn"
        onClick={openBrushLibrary}
        title={t('toolbar.brush.openBrushLibrary', { shortcut: brushLibraryShortcut })}
      >
        <Paintbrush {...ICON_PROPS} />
      </button>

      <button
        className={`tool-btn ${brushPanelOpen ? 'active' : ''}`}
        onClick={toggleBrushPanel}
        title={t('toolbar.brush.openBrushSettings')}
      >
        <SlidersHorizontal {...ICON_PROPS} />
      </button>
    </div>
  );
}
