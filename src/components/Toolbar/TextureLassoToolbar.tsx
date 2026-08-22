import { SquareDashed } from 'lucide-react';
import { useStableRangeInput } from '@/hooks/useStableRangeInput';
import { useI18n } from '@/i18n';
import { useSettingsStore } from '@/stores/settings';
import { EditableNumericValue } from './EditableNumericValue';
import { ToolTexturePicker } from './ToolTexturePicker';

const VALUE_WIDTH = '42px';

function RangeSetting({
  label,
  value,
  min,
  max,
  unit,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  unit: string;
  onChange: (value: number) => void;
}): JSX.Element {
  const rangeInput = useStableRangeInput({ min, max, step: 1, onValueChange: onChange });
  return (
    <div className="setting selection-lasso-setting">
      <span className="setting-label">{label}</span>
      <input
        ref={rangeInput.inputRef}
        type="range"
        min={min}
        max={max}
        step={1}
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
        width={VALUE_WIDTH}
        onCommit={onChange}
      />
    </div>
  );
}

export function TextureLassoToolbar(): JSX.Element {
  const { t } = useI18n();
  const settings = useSettingsStore((state) => state.general);
  const setTexture = useSettingsStore((state) => state.setTextureLassoTextureId);
  const setSize = useSettingsStore((state) => state.setTextureLassoSize);
  const setJitter = useSettingsStore((state) => state.setTextureLassoJitter);
  const setColorStroke = useSettingsStore((state) => state.setTextureLassoColorStroke);
  const setOpacity = useSettingsStore((state) => state.setTextureLassoOpacity);
  const setConstrainToLasso = useSettingsStore((state) => state.setTextureLassoConstrainToLasso);

  return (
    <div className="selection-toolbar">
      <ToolTexturePicker selectedId={settings.textureLassoTextureId} onSelect={setTexture} />
      <button
        type="button"
        className={`tool-option-btn ${settings.textureLassoConstrainToLasso ? 'active' : ''}`}
        onClick={() => setConstrainToLasso(!settings.textureLassoConstrainToLasso)}
        title={t('toolbar.textureLasso.constrainToLasso')}
        aria-label={t('toolbar.textureLasso.constrainToLasso')}
        aria-pressed={settings.textureLassoConstrainToLasso}
      >
        <SquareDashed size={18} strokeWidth={1.5} />
      </button>
      <RangeSetting
        label={t('toolbar.textureLasso.size')}
        value={settings.textureLassoSize}
        min={1}
        max={1000}
        unit="px"
        onChange={setSize}
      />
      <RangeSetting
        label={t('toolbar.textureLasso.jitter')}
        value={Math.round(settings.textureLassoJitter * 100)}
        min={0}
        max={100}
        unit="%"
        onChange={(value) => setJitter(value / 100)}
      />
      <RangeSetting
        label={t('toolbar.textureLasso.colorStroke')}
        value={Math.round(settings.textureLassoColorStroke * 100)}
        min={0}
        max={100}
        unit="%"
        onChange={(value) => setColorStroke(value / 100)}
      />
      <RangeSetting
        label={t('toolbar.textureLasso.opacity')}
        value={Math.round(settings.textureLassoOpacity * 100)}
        min={0}
        max={100}
        unit="%"
        onChange={(value) => setOpacity(value / 100)}
      />
    </div>
  );
}
