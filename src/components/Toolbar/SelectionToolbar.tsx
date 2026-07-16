import { CircleDashed, PaintBucket, SquareDashed } from 'lucide-react';
import { useSettingsStore } from '@/stores/settings';
import { useToolStore } from '@/stores/tool';
import { useSelectionStore } from '@/stores/selection';
import { useI18n } from '@/i18n';
import { useStableRangeInput } from '@/hooks/useStableRangeInput';
import { EditableNumericValue } from './EditableNumericValue';

const SHAPE_ICON_PROPS = { size: 20, strokeWidth: 1.75 } as const;
const ACTION_ICON_PROPS = { size: 19, strokeWidth: 1.6 } as const;
const UNIT_PERCENT_MIN = 0;
const UNIT_PERCENT_MAX = 100;
const FEATHER_MIN = 0;
const FEATHER_SLIDER_MAX = 100;
const FEATHER_INPUT_MAX = 1000;
const SELECTION_VALUE_WIDTH = '42px';

export function SelectionToolbar() {
  const { t } = useI18n();
  const selectionOpacityLabel = t('toolbar.selection.opacity');
  const selectionFeatherLabel = t('toolbar.selection.feather');
  const currentTool = useToolStore((s) => s.currentTool);
  const selectionShape = useSelectionStore((s) => s.selectionShape);
  const setSelectionShape = useSelectionStore((s) => s.setSelectionShape);
  const autoFillEnabled = useSettingsStore((s) => s.general.selectionAutoFillEnabled);
  const autoFillOpacity = useSettingsStore((s) => s.general.selectionAutoFillOpacity);
  const setAutoFillEnabled = useSettingsStore((s) => s.setSelectionAutoFillEnabled);
  const setSelectionAutoFillOpacity = useSettingsStore((s) => s.setSelectionAutoFillOpacity);
  const featherRadiusPx = useSettingsStore((s) => s.general.selectionFeatherRadiusPx);
  const setSelectionFeatherRadiusPx = useSettingsStore((s) => s.setSelectionFeatherRadiusPx);
  const opacityRangeInput = useStableRangeInput({
    min: 0,
    max: 1,
    step: 0.01,
    disabled: !autoFillEnabled,
    onValueChange: setSelectionAutoFillOpacity,
  });
  const featherRangeInput = useStableRangeInput({
    min: FEATHER_MIN,
    max: FEATHER_SLIDER_MAX,
    step: 1,
    onValueChange: setSelectionFeatherRadiusPx,
  });
  const autoFillOpacityPercent = Math.round(autoFillOpacity * 100);
  const opacitySettingClassName = autoFillEnabled
    ? 'setting selection-fill-opacity-setting'
    : 'setting selection-fill-opacity-setting is-disabled';

  function handleToggleAutoFill(): void {
    setAutoFillEnabled(!autoFillEnabled);
  }

  return (
    <div className="selection-toolbar">
      {currentTool === 'select' && (
        <div
          className="selection-shape-toggle"
          role="group"
          aria-label={t('toolbar.selection.shapeGroup')}
        >
          <button
            type="button"
            className={`tool-option-btn selection-shape-btn ${selectionShape === 'rect' ? 'active' : ''}`}
            onClick={() => setSelectionShape('rect')}
            title={t('toolbar.selection.shapeRect')}
            aria-label={t('toolbar.selection.shapeRect')}
            aria-pressed={selectionShape === 'rect'}
          >
            <SquareDashed {...SHAPE_ICON_PROPS} />
          </button>
          <button
            type="button"
            className={`tool-option-btn selection-shape-btn ${selectionShape === 'circle' ? 'active' : ''}`}
            onClick={() => setSelectionShape('circle')}
            title={t('toolbar.selection.shapeCircle')}
            aria-label={t('toolbar.selection.shapeCircle')}
            aria-pressed={selectionShape === 'circle'}
          >
            <CircleDashed {...SHAPE_ICON_PROPS} />
          </button>
        </div>
      )}
      <div className="setting selection-feather-setting">
        <span className="setting-label">{selectionFeatherLabel}</span>
        <input
          ref={featherRangeInput.inputRef}
          type="range"
          min={FEATHER_MIN}
          max={FEATHER_SLIDER_MAX}
          step={1}
          value={Math.min(featherRadiusPx, FEATHER_SLIDER_MAX)}
          onChange={(event) => setSelectionFeatherRadiusPx(Number(event.target.value))}
          aria-label={selectionFeatherLabel}
          {...featherRangeInput.events}
        />
        <EditableNumericValue
          value={featherRadiusPx}
          displayValue={`${featherRadiusPx}px`}
          min={FEATHER_MIN}
          max={FEATHER_INPUT_MAX}
          editTitle={t('common.clickToEditValue')}
          inputAriaLabel={selectionFeatherLabel}
          width={SELECTION_VALUE_WIDTH}
          onCommit={setSelectionFeatherRadiusPx}
        />
      </div>
      <button
        type="button"
        className={`tool-option-btn selection-auto-fill-btn ${autoFillEnabled ? 'active' : ''}`}
        onClick={handleToggleAutoFill}
        title={t('toolbar.selection.autoFillSelection')}
        aria-label={t('toolbar.selection.autoFillSelection')}
        aria-pressed={autoFillEnabled}
      >
        <PaintBucket {...ACTION_ICON_PROPS} />
      </button>
      <div className={opacitySettingClassName}>
        <span className="setting-label">{selectionOpacityLabel}</span>
        <input
          ref={opacityRangeInput.inputRef}
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={autoFillOpacity}
          onChange={(event) => setSelectionAutoFillOpacity(Number(event.target.value))}
          aria-label={selectionOpacityLabel}
          disabled={!autoFillEnabled}
          {...opacityRangeInput.events}
        />
        <EditableNumericValue
          value={autoFillOpacityPercent}
          displayValue={`${autoFillOpacityPercent}%`}
          min={UNIT_PERCENT_MIN}
          max={UNIT_PERCENT_MAX}
          editTitle={t('common.clickToEditValue')}
          inputAriaLabel={selectionOpacityLabel}
          disabled={!autoFillEnabled}
          width={SELECTION_VALUE_WIDTH}
          onCommit={(nextValue) => setSelectionAutoFillOpacity(Math.round(nextValue) / 100)}
        />
      </div>
    </div>
  );
}
