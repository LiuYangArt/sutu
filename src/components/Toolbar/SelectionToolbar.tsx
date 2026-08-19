import { CircleDashed, PaintBucket, SquareDashed } from 'lucide-react';
import { useSettingsStore } from '@/stores/settings';
import { useToolStore } from '@/stores/tool';
import { useSelectionStore } from '@/stores/selection';
import { useI18n } from '@/i18n';
import { useStableRangeInput } from '@/hooks/useStableRangeInput';
import { EditableNumericValue } from './EditableNumericValue';
import { ToolTexturePicker } from './ToolTexturePicker';
import { ToolbarSelect, type ToolbarSelectOption } from './ToolbarSelect';

const SHAPE_ICON_PROPS = { size: 20, strokeWidth: 1.75 } as const;
const ACTION_ICON_PROPS = { size: 19, strokeWidth: 1.6 } as const;
const FEATHER_SLIDER_MAX = 100;
const FEATHER_INPUT_MAX = 1000;
const SELECTION_VALUE_WIDTH = '42px';

interface LassoRangeSettingProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  onChange: (value: number) => void;
}

function LassoRangeSetting({
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange,
}: LassoRangeSettingProps): JSX.Element {
  const rangeInput = useStableRangeInput({ min, max, step, onValueChange: onChange });
  return (
    <div className="setting selection-lasso-setting">
      <span className="setting-label">{label}</span>
      <input
        ref={rangeInput.inputRef}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label={label}
        {...rangeInput.events}
      />
      <EditableNumericValue
        value={value}
        displayValue={`${value}${unit}`}
        min={min}
        max={max}
        editTitle={label}
        inputAriaLabel={label}
        width={SELECTION_VALUE_WIDTH}
        onCommit={onChange}
      />
    </div>
  );
}

export function SelectionToolbar() {
  const { t } = useI18n();
  const currentTool = useToolStore((s) => s.currentTool);
  const selectionShape = useSelectionStore((s) => s.selectionShape);
  const setSelectionShape = useSelectionStore((s) => s.setSelectionShape);
  const settings = useSettingsStore((s) => s.general);
  const setAutoFillEnabled = useSettingsStore((s) => s.setSelectionAutoFillEnabled);
  const setSolidOpacity = useSettingsStore((s) => s.setSelectionAutoFillOpacity);
  const setFeather = useSettingsStore((s) => s.setSelectionFeatherRadiusPx);
  const setLassoResultMode = useSettingsStore((s) => s.setLassoResultMode);
  const setLassoTextureId = useSettingsStore((s) => s.setLassoTextureId);
  const setLassoTextureSize = useSettingsStore((s) => s.setLassoTextureSize);
  const setLassoTextureJitter = useSettingsStore((s) => s.setLassoTextureJitter);
  const setLassoTextureColorStroke = useSettingsStore((s) => s.setLassoTextureColorStroke);
  const setLassoTextureOpacity = useSettingsStore((s) => s.setLassoTextureOpacity);
  const isLasso = currentTool === 'lasso';
  const lassoResultOptions: readonly ToolbarSelectOption<'selection' | 'solid' | 'texture'>[] = [
    { value: 'selection', label: t('toolbar.selection.lassoResult.selection') },
    { value: 'solid', label: t('toolbar.selection.lassoResult.solid') },
    { value: 'texture', label: t('toolbar.selection.lassoResult.texture') },
  ];

  const selectOpacityInput = useStableRangeInput({
    min: 0,
    max: 1,
    step: 0.01,
    disabled: !settings.selectionAutoFillEnabled,
    onValueChange: setSolidOpacity,
  });
  const featherInput = useStableRangeInput({
    min: 0,
    max: FEATHER_SLIDER_MAX,
    step: 1,
    onValueChange: setFeather,
  });

  return (
    <div className="selection-toolbar">
      {!isLasso && (
        <>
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
          <FeatherSetting
            label={t('toolbar.selection.feather')}
            value={settings.selectionFeatherRadiusPx}
            onChange={setFeather}
            rangeInput={featherInput}
            editTitle={t('common.clickToEditValue')}
          />
          <button
            type="button"
            className={`tool-option-btn selection-auto-fill-btn ${settings.selectionAutoFillEnabled ? 'active' : ''}`}
            onClick={() => setAutoFillEnabled(!settings.selectionAutoFillEnabled)}
            title={t('toolbar.selection.autoFillSelection')}
            aria-label={t('toolbar.selection.autoFillSelection')}
            aria-pressed={settings.selectionAutoFillEnabled}
          >
            <PaintBucket {...ACTION_ICON_PROPS} />
          </button>
          <OpacitySetting
            value={settings.selectionAutoFillOpacity}
            disabled={!settings.selectionAutoFillEnabled}
            onChange={setSolidOpacity}
            rangeInput={selectOpacityInput}
            label={t('toolbar.selection.opacity')}
            editTitle={t('common.clickToEditValue')}
          />
        </>
      )}

      {isLasso && (
        <>
          <div className="selection-lasso-mode-select">
            <span className="setting-label">{t('toolbar.selection.lassoResultMode')}</span>
            <ToolbarSelect
              ariaLabel={t('toolbar.selection.lassoResultMode')}
              value={settings.lassoResultMode}
              options={lassoResultOptions}
              onChange={setLassoResultMode}
            />
          </div>
          {settings.lassoResultMode === 'selection' && (
            <FeatherSetting
              label={t('toolbar.selection.feather')}
              value={settings.selectionFeatherRadiusPx}
              onChange={setFeather}
              rangeInput={featherInput}
              editTitle={t('common.clickToEditValue')}
            />
          )}
          {settings.lassoResultMode === 'solid' && (
            <LassoRangeSetting
              label={t('toolbar.selection.opacity')}
              value={Math.round(settings.selectionAutoFillOpacity * 100)}
              min={0}
              max={100}
              step={1}
              unit="%"
              onChange={(value) => setSolidOpacity(value / 100)}
            />
          )}
          {settings.lassoResultMode === 'texture' && (
            <>
              <ToolTexturePicker
                selectedId={settings.lassoTextureId}
                onSelect={setLassoTextureId}
              />
              <LassoRangeSetting
                label={t('toolbar.selection.textureSize')}
                value={settings.lassoTextureSize}
                min={1}
                max={1000}
                step={1}
                unit="px"
                onChange={setLassoTextureSize}
              />
              <LassoRangeSetting
                label={t('toolbar.selection.jitter')}
                value={Math.round(settings.lassoTextureJitter * 100)}
                min={0}
                max={100}
                step={1}
                unit="%"
                onChange={(value) => setLassoTextureJitter(value / 100)}
              />
              <LassoRangeSetting
                label={t('toolbar.selection.colorStroke')}
                value={Math.round(settings.lassoTextureColorStroke * 100)}
                min={0}
                max={100}
                step={1}
                unit="%"
                onChange={(value) => setLassoTextureColorStroke(value / 100)}
              />
              <LassoRangeSetting
                label={t('toolbar.selection.opacity')}
                value={Math.round(settings.lassoTextureOpacity * 100)}
                min={0}
                max={100}
                step={1}
                unit="%"
                onChange={(value) => setLassoTextureOpacity(value / 100)}
              />
            </>
          )}
        </>
      )}
    </div>
  );
}

interface FeatherSettingProps {
  label: string;
  value: number;
  onChange: (value: number) => void;
  rangeInput: ReturnType<typeof useStableRangeInput>;
  editTitle: string;
}

function FeatherSetting({
  label,
  value,
  onChange,
  rangeInput,
  editTitle,
}: FeatherSettingProps): JSX.Element {
  return (
    <div className="setting selection-feather-setting">
      <span className="setting-label">{label}</span>
      <input
        ref={rangeInput.inputRef}
        type="range"
        min={0}
        max={FEATHER_SLIDER_MAX}
        step={1}
        value={Math.min(value, FEATHER_SLIDER_MAX)}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label={label}
        {...rangeInput.events}
      />
      <EditableNumericValue
        value={value}
        displayValue={`${value}px`}
        min={0}
        max={FEATHER_INPUT_MAX}
        editTitle={editTitle}
        inputAriaLabel={label}
        width={SELECTION_VALUE_WIDTH}
        onCommit={onChange}
      />
    </div>
  );
}

interface OpacitySettingProps {
  label: string;
  value: number;
  disabled: boolean;
  onChange: (value: number) => void;
  rangeInput: ReturnType<typeof useStableRangeInput>;
  editTitle: string;
}

function OpacitySetting({
  label,
  value,
  disabled,
  onChange,
  rangeInput,
  editTitle,
}: OpacitySettingProps): JSX.Element {
  const percent = Math.round(value * 100);
  return (
    <div className={`setting selection-fill-opacity-setting ${disabled ? 'is-disabled' : ''}`}>
      <span className="setting-label">{label}</span>
      <input
        ref={rangeInput.inputRef}
        type="range"
        min={0}
        max={1}
        step={0.01}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label={label}
        disabled={disabled}
        {...rangeInput.events}
      />
      <EditableNumericValue
        value={percent}
        displayValue={`${percent}%`}
        min={0}
        max={100}
        editTitle={editTitle}
        inputAriaLabel={label}
        disabled={disabled}
        width={SELECTION_VALUE_WIDTH}
        onCommit={(nextValue) => onChange(Math.round(nextValue) / 100)}
      />
    </div>
  );
}
