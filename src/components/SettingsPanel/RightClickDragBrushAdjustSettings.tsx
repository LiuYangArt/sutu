import { useI18n } from '@/i18n';
import { useSettingsStore } from '@/stores/settings';

export function RightClickDragBrushAdjustSettings(): JSX.Element {
  const { t } = useI18n();
  const sizeEnabled = useSettingsStore(
    (state) => state.general.rightClickDragAdjustBrushSizeEnabled
  );
  const opacityEnabled = useSettingsStore(
    (state) => state.general.rightClickDragAdjustBrushOpacityEnabled
  );
  const setSizeEnabled = useSettingsStore((state) => state.setRightClickDragAdjustBrushSizeEnabled);
  const setOpacityEnabled = useSettingsStore(
    (state) => state.setRightClickDragAdjustBrushOpacityEnabled
  );

  return (
    <div className="settings-section shortcut-keys-pointer-section">
      <div className="settings-row">
        <span className="settings-description">{t('shortcutKeys.rightClickDragAdjustSize')}</span>
        <label className="toggle-switch">
          <input
            type="checkbox"
            aria-label={t('shortcutKeys.rightClickDragAdjustSize')}
            checked={sizeEnabled}
            onChange={(event) => setSizeEnabled(event.target.checked)}
          />
          <span className="toggle-slider" />
        </label>
      </div>
      <span className="settings-description">{t('shortcutKeys.rightClickDragAdjustSizeDesc')}</span>
      <div className="settings-row">
        <span className="settings-description">
          {t('shortcutKeys.rightClickDragAdjustOpacity')}
        </span>
        <label className="toggle-switch">
          <input
            type="checkbox"
            aria-label={t('shortcutKeys.rightClickDragAdjustOpacity')}
            checked={opacityEnabled}
            onChange={(event) => setOpacityEnabled(event.target.checked)}
          />
          <span className="toggle-slider" />
        </label>
      </div>
      <span className="settings-description">
        {t('shortcutKeys.rightClickDragAdjustOpacityDesc')}
      </span>
    </div>
  );
}
