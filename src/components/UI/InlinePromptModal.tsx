import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useModalDialog } from '@/hooks/useModalDialog';
import './InlinePromptModal.css';

export interface InlinePromptSecondaryField {
  label: string;
  initialValue: string;
  placeholder?: string;
  suggestions?: string[];
  required?: boolean;
}

export interface InlinePromptModalProps {
  isOpen: boolean;
  title: string;
  label: string;
  initialValue: string;
  placeholder?: string;
  confirmLabel?: string;
  suggestions?: string[];
  secondaryField?: InlinePromptSecondaryField;
  onConfirm: (value: string, secondaryValue?: string) => void | Promise<void>;
  onCancel: () => void;
}

export function InlinePromptModal({
  isOpen,
  title,
  label,
  initialValue,
  placeholder,
  confirmLabel,
  suggestions,
  secondaryField,
  onConfirm,
  onCancel,
}: InlinePromptModalProps): JSX.Element | null {
  const { t } = useI18n();
  const titleId = useId();
  const primaryInputId = useId();
  const secondaryInputId = useId();
  const primaryListId = useId();
  const secondaryListId = useId();

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const primaryInputRef = useRef<HTMLInputElement | null>(null);

  const [value, setValue] = useState(initialValue);
  const [secondaryValue, setSecondaryValue] = useState(secondaryField?.initialValue ?? '');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setValue(initialValue);
    setSecondaryValue(secondaryField?.initialValue ?? '');
    setSubmitting(false);
    const frame = window.requestAnimationFrame(() => {
      primaryInputRef.current?.focus();
      primaryInputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [initialValue, isOpen, secondaryField?.initialValue]);

  const trimmedPrimary = value.trim();
  const trimmedSecondary = secondaryValue.trim();
  const canSubmit =
    !submitting &&
    trimmedPrimary.length > 0 &&
    (!secondaryField?.required || trimmedSecondary.length > 0);

  const handleSubmit = async (): Promise<void> => {
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      await onConfirm(trimmedPrimary, secondaryField ? trimmedSecondary : undefined);
    } finally {
      setSubmitting(false);
    }
  };

  const { backdropProps, dialogProps } = useModalDialog({
    isOpen,
    onClose: onCancel,
    disabled: submitting,
    onSubmit: canSubmit ? () => void handleSubmit() : undefined,
    initialFocusRef: primaryInputRef,
    dialogRef,
  });

  if (!isOpen) return null;

  return createPortal(
    <div className="inline-prompt-overlay" role="presentation" {...backdropProps}>
      <div
        ref={dialogRef}
        className="inline-prompt-panel mica-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        {...dialogProps}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mica-panel-header inline-prompt-header">
          <h2 id={titleId}>{title}</h2>
          <button
            type="button"
            className="inline-prompt-close-btn"
            onClick={onCancel}
            disabled={submitting}
            title={t('common.close')}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </button>
        </div>

        <div className="inline-prompt-body">
          <div className="inline-prompt-field">
            <label htmlFor={primaryInputId}>{label}</label>
            <input
              id={primaryInputId}
              ref={primaryInputRef}
              className="inline-prompt-input"
              type="text"
              value={value}
              placeholder={placeholder}
              list={suggestions && suggestions.length > 0 ? primaryListId : undefined}
              onChange={(event) => setValue(event.target.value)}
            />
            {suggestions && suggestions.length > 0 && (
              <datalist id={primaryListId}>
                {suggestions.map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
            )}
          </div>

          {secondaryField && (
            <div className="inline-prompt-field">
              <label htmlFor={secondaryInputId}>{secondaryField.label}</label>
              <input
                id={secondaryInputId}
                className="inline-prompt-input"
                type="text"
                value={secondaryValue}
                placeholder={secondaryField.placeholder}
                list={
                  secondaryField.suggestions && secondaryField.suggestions.length > 0
                    ? secondaryListId
                    : undefined
                }
                onChange={(event) => setSecondaryValue(event.target.value)}
              />
              {secondaryField.suggestions && secondaryField.suggestions.length > 0 && (
                <datalist id={secondaryListId}>
                  {secondaryField.suggestions.map((item) => (
                    <option key={item} value={item} />
                  ))}
                </datalist>
              )}
            </div>
          )}

          <div className="inline-prompt-actions">
            <button
              type="button"
              className="inline-prompt-btn"
              onClick={onCancel}
              disabled={submitting}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="inline-prompt-btn primary"
              onClick={() => void handleSubmit()}
              disabled={!canSubmit}
            >
              {confirmLabel ?? t('common.ok')}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
