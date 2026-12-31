import './ToneOptions.css';
import { PenTool, SprayCan } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useToolStore } from '@/stores/tool';
import { useStableRangeInput } from '@/hooks/useStableRangeInput';
import { EditableNumericValue } from './EditableNumericValue';
import { ToolbarSelect } from './ToolbarSelect';

export function ToneOptions(): JSX.Element {
  const { t } = useI18n();
  const {
    toneSettings,
    setToneSettings,
    brushAngle,
    setBrushAngle,
    pressureOpacityEnabled,
    togglePressureOpacity,
    buildupEnabled,
    toggleBuildup,
  } = useToolStore();
  const { range, exposure, protectTones } = toneSettings;
  const setExposure = (value: number) => setToneSettings({ exposure: Math.round(value) });
  const slider = useStableRangeInput({ min: 1, max: 100, step: 1, onValueChange: setExposure });
  return (
    <>
      <div className="setting">
        <span className="setting-label tone-range-label">{t('toolbar.tone.range')}</span>
        <ToolbarSelect
          ariaLabel={t('toolbar.tone.range')}
          value={range}
          options={(['shadows', 'midtones', 'highlights'] as const).map((value) => ({
            value,
            label: t(`toolbar.tone.${value}`),
          }))}
          onChange={(value) => setToneSettings({ range: value })}
        />
      </div>
      <div className="setting">
        <span className="setting-label">{t('toolbar.tone.exposure')}</span>
        <button
          type="button"
          className={`pressure-toggle ${pressureOpacityEnabled ? 'active' : ''}`}
          title={t('toolbar.tone.pressure')}
          aria-label={t('toolbar.tone.pressure')}
          aria-pressed={pressureOpacityEnabled}
          onClick={togglePressureOpacity}
        >
          <PenTool size={11} strokeWidth={2} />
        </button>
        <input
          type="range"
          min={1}
          max={100}
          step={1}
          value={exposure}
          aria-label={t('toolbar.tone.exposure')}
          ref={slider.inputRef}
          onChange={(event) => setExposure(Number(event.target.value))}
          {...slider.events}
        />
        <EditableNumericValue
          value={exposure}
          displayValue={`${exposure}%`}
          min={1}
          max={100}
          editTitle={t('common.clickToEditValue')}
          inputAriaLabel={t('toolbar.tone.exposure')}
          onCommit={setExposure}
        />
      </div>
      <button
        type="button"
        className={`tool-btn ${buildupEnabled ? 'active' : ''}`}
        title={t('toolbar.tone.airbrush')}
        aria-label={t('toolbar.tone.airbrush')}
        aria-pressed={buildupEnabled}
        onClick={toggleBuildup}
      >
        <SprayCan size={18} strokeWidth={1.5} />
      </button>
      <div className="setting">
        <span className="setting-label">{t('toolbar.tone.angle')}</span>
        <EditableNumericValue
          value={brushAngle}
          displayValue={`${Math.round(brushAngle)}°`}
          min={-360}
          max={360}
          editTitle={t('common.clickToEditValue')}
          inputAriaLabel={t('toolbar.tone.angle')}
          onCommit={setBrushAngle}
        />
      </div>
      <label className="setting">
        <input
          type="checkbox"
          checked={protectTones}
          onChange={(event) => setToneSettings({ protectTones: event.target.checked })}
        />
        <span className="setting-label">{t('toolbar.tone.protect')}</span>
      </label>
    </>
  );
}
