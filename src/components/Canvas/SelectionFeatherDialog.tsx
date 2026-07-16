import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useUiInteractionStore } from '@/stores/uiInteraction';
import './SelectionFeatherDialog.css';

interface SelectionFeatherDialogProps {
  isOpen: boolean;
  initialValue: number;
  onClose: () => void;
  onConfirm: (radiusPx: number) => void;
}

const MIN_RADIUS = 0;
const MAX_RADIUS = 1000;

function clampRadius(value: number): number {
  if (!Number.isFinite(value)) return MIN_RADIUS;
  return Math.min(MAX_RADIUS, Math.max(MIN_RADIUS, Math.round(value)));
}

export function SelectionFeatherDialog({
  isOpen,
  initialValue,
  onClose,
  onConfirm,
}: SelectionFeatherDialogProps): JSX.Element | null {
  const { t } = useI18n();
  const [draft, setDraft] = useState(() => clampRadius(initialValue));
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setDraft(clampRadius(initialValue));
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const { acquireCanvasInputLock, releaseCanvasInputLock } = useUiInteractionStore.getState();
    acquireCanvasInputLock();
    const focusTimer = window.setTimeout(() => inputRef.current?.focus(), 0);
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', handleKeyDown);
      releaseCanvasInputLock();
      if (previousFocus?.isConnected) {
        previousFocus.focus();
      } else {
        document.querySelector<HTMLElement>('.canvas-container')?.focus();
      }
    };
  }, [initialValue, isOpen, onClose]);

  if (!isOpen) return null;

  const confirm = (): void => {
    const radius = clampRadius(draft);
    onClose();
    onConfirm(radius);
  };

  return createPortal(
    <div
      className="selection-feather-overlay"
      data-testid="selection-feather-overlay"
      onMouseDown={onClose}
    >
      <div
        className="selection-feather-panel mica-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="selection-feather-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="mica-panel-header selection-feather-header">
          <h2 id="selection-feather-title">{t('selection.featherDialog.title')}</h2>
          <button
            type="button"
            className="selection-feather-close"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
        <div className="selection-feather-body">
          <label htmlFor="selection-feather-radius">{t('selection.featherDialog.radius')}</label>
          <div className="selection-feather-input-row">
            <input
              id="selection-feather-radius"
              ref={inputRef}
              type="number"
              min={MIN_RADIUS}
              max={MAX_RADIUS}
              step={1}
              value={draft}
              onChange={(event) => setDraft(clampRadius(Number(event.target.value)))}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  confirm();
                }
              }}
            />
            <span>{t('common.unit.px')}</span>
          </div>
          <div className="selection-feather-actions">
            <button type="button" className="selection-feather-btn" onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button type="button" className="selection-feather-btn primary" onClick={confirm}>
              {t('common.ok')}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
