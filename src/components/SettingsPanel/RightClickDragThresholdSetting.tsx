import { EditableNumericValue } from '@/components/Toolbar/EditableNumericValue';
import { useStableRangeInput } from '@/hooks/useStableRangeInput';
import { useI18n } from '@/i18n';
import { RIGHT_CLICK_DRAG_THRESHOLD_RANGE, useSettingsStore } from '@/stores/settings';

export function RightClickDragThresholdSetting(): JSX.Element {
  const { t } = useI18n();
  const rightClickDragThresholdPx = useSettingsStore(
    (state) => state.general.rightClickDragThresholdPx
  );
  const setRightClickDragThresholdPx = useSettingsStore(
    (state) => state.setRightClickDragThresholdPx
  );
  const rangeInput = useStableRangeInput({
    min: RIGHT_CLICK_DRAG_THRESHOLD_RANGE.min,
    max: RIGHT_CLICK_DRAG_THRESHOLD_RANGE.max,
    step: 1,
    onValueChange: setRightClickDragThresholdPx,
  });

  return (
    <div className="settings-section shortcut-keys-pointer-section">
      <label className="settings-label" htmlFor="right-click-drag-threshold">
        {t('shortcutKeys.rightClickDragThreshold')}
      </label>
      <div className="shortcut-keys-pointer-row">
        <input
          id="right-click-drag-threshold"
          ref={rangeInput.inputRef}
          className="settings-slider-control shortcut-keys-pointer-slider"
          type="range"
          min={RIGHT_CLICK_DRAG_THRESHOLD_RANGE.min}
          max={RIGHT_CLICK_DRAG_THRESHOLD_RANGE.max}
          step={1}
          value={rightClickDragThresholdPx}
          onChange={(event) => setRightClickDragThresholdPx(Number(event.target.value))}
          {...rangeInput.events}
        />
        <EditableNumericValue
          value={rightClickDragThresholdPx}
          displayValue={`${rightClickDragThresholdPx}px`}
          min={RIGHT_CLICK_DRAG_THRESHOLD_RANGE.min}
          max={RIGHT_CLICK_DRAG_THRESHOLD_RANGE.max}
          editTitle={t('common.clickToEditValue')}
          inputAriaLabel={t('shortcutKeys.rightClickDragThreshold')}
          width="54px"
          onCommit={setRightClickDragThresholdPx}
        />
      </div>
      <span className="settings-description">{t('shortcutKeys.rightClickDragThresholdDesc')}</span>
    </div>
  );
}
