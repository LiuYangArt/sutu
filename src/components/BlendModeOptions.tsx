import { useI18n } from '@/i18n';
import { BLEND_MODE_MENU_ITEMS } from '@/utils/blendModeMenu';
import type { BlendMode } from '@/stores/document';
type Props = {
  active: BlendMode;
  preview?: (mode: BlendMode) => void;
  choose: (mode: BlendMode) => void;
};
export function BlendModeOptions({ active, preview, choose }: Props) {
  const { t } = useI18n();
  return (
    <>
      {BLEND_MODE_MENU_ITEMS.map((item) => {
        if (item.kind === 'separator')
          return <div key={item.key} className="blend-mode-divider" aria-hidden />;
        const selected = item.value === active;
        return (
          <button
            key={item.value}
            type="button"
            role="option"
            aria-selected={selected}
            className={`blend-mode-option ${selected ? 'active' : ''}`}
            onMouseEnter={() => preview?.(item.value)}
            onFocus={() => preview?.(item.value)}
            onClick={() => choose(item.value)}
          >
            {t(item.labelKey)}
          </button>
        );
      })}
    </>
  );
}
