import { useEffect, useRef, useState } from 'react';
import { useStableScrollbarDrag } from '@/hooks/useStableScrollbarDrag';
import { EYEDROPPER_SAMPLE_SIZES, type EyedropperSampleSize, useToolStore } from '@/stores/tool';
import { useI18n } from '@/i18n';

function getSampleSizeLabelKey(size: EyedropperSampleSize): string {
  return size === 1
    ? 'toolbar.eyedropper.sampleSize.point'
    : `toolbar.eyedropper.sampleSize.${size}`;
}

export function EyedropperToolbar(): JSX.Element {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const dropdownScroll = useStableScrollbarDrag<HTMLDivElement>();
  const eyedropperSampleSize = useToolStore((s) => s.eyedropperSampleSize);
  const setEyedropperSampleSize = useToolStore((s) => s.setEyedropperSampleSize);
  const sampleSizeLabel = t(getSampleSizeLabelKey(eyedropperSampleSize));

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    window.addEventListener('mousedown', handlePointerDown);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
    };
  }, [menuOpen]);

  function selectSampleSize(size: EyedropperSampleSize): void {
    setEyedropperSampleSize(size);
    setMenuOpen(false);
  }

  return (
    <div className="toolbar-section gradient-settings">
      <div className="setting gradient-setting compact">
        <span className="setting-label">{t('toolbar.eyedropper.sampleSize')}</span>
        <div className="blend-mode-select gradient-blend-mode-select" ref={menuRef}>
          <button
            type="button"
            className="blend-mode-trigger"
            onClick={() => setMenuOpen((open) => !open)}
            aria-haspopup="listbox"
            aria-expanded={menuOpen}
            title={t('toolbar.eyedropper.sampleSize')}
          >
            <span className="blend-mode-trigger-label">{sampleSizeLabel}</span>
            <span className="blend-mode-trigger-chevron" aria-hidden>
              ▾
            </span>
          </button>
          {menuOpen && (
            <div
              className="gradient-blend-mode-dropdown"
              role="listbox"
              aria-label={t('toolbar.eyedropper.sampleSize')}
              ref={dropdownScroll.containerRef}
              {...dropdownScroll.events}
            >
              {EYEDROPPER_SAMPLE_SIZES.map((size) => {
                const isActive = size === eyedropperSampleSize;
                return (
                  <button
                    key={size}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    className={`blend-mode-option ${isActive ? 'active' : ''}`}
                    onClick={() => selectSampleSize(size)}
                  >
                    {t(getSampleSizeLabelKey(size))}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
