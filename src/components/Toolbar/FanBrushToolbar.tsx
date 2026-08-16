import { useEffect, useRef, useState } from 'react';
import { ChevronDown, RotateCcw } from 'lucide-react';
import { useI18n } from '@/i18n';
import { FAN_BRUSH_STYLES, useFanBrushStore, type FanBrushStyleId } from '@/stores/fanBrush';
import { useStableRangeInput } from '@/hooks/useStableRangeInput';
import { EditableNumericValue } from './EditableNumericValue';
import { FanBrushTexturePicker } from './FanBrushTexturePicker';

const STYLE_IDS = Object.keys(FAN_BRUSH_STYLES) as FanBrushStyleId[];

function FanPreview({ styleId }: { styleId: FanBrushStyleId }): JSX.Element {
  return <span className={`fan-brush-preview fan-brush-preview--${styleId}`} aria-hidden />;
}

interface SettingProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  onChange: (value: number) => void;
}

function FanSetting({
  label,
  value,
  min,
  max,
  step,
  unit = '',
  onChange,
}: SettingProps): JSX.Element {
  const range = useStableRangeInput({ min, max, step, onValueChange: onChange });
  return (
    <div className="setting fan-brush-setting">
      <span className="setting-label">{label}</span>
      <input
        ref={range.inputRef}
        {...range.events}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label={label}
      />
      <EditableNumericValue
        value={value}
        displayValue={`${value}${unit}`}
        min={min}
        max={max}
        editTitle={label}
        inputAriaLabel={label}
        onCommit={onChange}
      />
    </div>
  );
}

export function FanBrushToolbar(): JSX.Element {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const state = useFanBrushStore();
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);
  const styleLabel = t(`toolbar.fanBrush.style.${state.styleId}`);
  return (
    <div className="toolbar-section fan-brush-settings">
      <div className="fan-brush-style-select" ref={menuRef}>
        <button
          className="fan-brush-style-trigger"
          onClick={() => setOpen((value) => !value)}
          aria-haspopup="listbox"
          aria-expanded={open}
          title={t('toolbar.fanBrush.style')}
        >
          <FanPreview styleId={state.styleId} />
          <span>{styleLabel}</span>
          <ChevronDown size={14} />
        </button>
        {open && (
          <div
            className="fan-brush-style-dropdown"
            role="listbox"
            aria-label={t('toolbar.fanBrush.style')}
          >
            {STYLE_IDS.map((styleId) => (
              <button
                key={styleId}
                role="option"
                aria-selected={state.styleId === styleId}
                className={`fan-brush-style-option ${state.styleId === styleId ? 'active' : ''}`}
                onClick={() => {
                  state.setStyle(styleId);
                  setOpen(false);
                }}
              >
                <FanPreview styleId={styleId} />
                <span>{t(`toolbar.fanBrush.style.${styleId}`)}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <FanBrushTexturePicker selectedId={state.textureId} onSelect={state.setTexture} />
      <FanSetting
        label={t('toolbar.fanBrush.opacity')}
        value={Math.round(state.opacity * 100)}
        min={1}
        max={100}
        step={1}
        unit="%"
        onChange={(value) => state.setOpacity(value / 100)}
      />
      <FanSetting
        label={t('toolbar.fanBrush.bristles')}
        value={state.bristleDensity}
        min={1}
        max={100}
        step={1}
        onChange={state.setBristleDensity}
      />
      <FanSetting
        label={t('toolbar.fanBrush.distortion')}
        value={state.distortion}
        min={0}
        max={100}
        step={1}
        unit="%"
        onChange={state.setDistortion}
      />
      <FanSetting
        label={t('toolbar.fanBrush.colorVariation')}
        value={state.colorJitter}
        min={0}
        max={100}
        step={1}
        unit="%"
        onChange={state.setColorJitter}
      />
      <button
        type="button"
        className="tool-option-btn tool-option-btn--with-icon"
        onClick={state.reset}
        title={t('toolbar.fanBrush.reset')}
      >
        <RotateCcw size={14} />
        {t('toolbar.fanBrush.reset')}
      </button>
    </div>
  );
}
