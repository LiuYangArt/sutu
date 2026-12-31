import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';

function clampValue(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function parseDraftValue(draft: string, fallback: number, min: number, max: number): number {
  const parsed = Number.parseFloat(draft);
  if (Number.isNaN(parsed)) return fallback;
  return clampValue(parsed, min, max);
}

interface NumberInputProps {
  value: number;
  displayValue: string;
  min: number;
  max: number;
  editTitle: string;
  inputAriaLabel: string;
  disabled?: boolean;
  width?: string;
  onCommit: (value: number) => void;
}

export function NumberInput({
  value,
  displayValue,
  min,
  max,
  editTitle,
  inputAriaLabel,
  disabled = false,
  width = 'var(--toolbar-setting-value-width)',
  onCommit,
}: NumberInputProps): JSX.Element {
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(value.toString());
  const inputRef = useRef<HTMLInputElement>(null);
  const fixedWidthStyle: CSSProperties = {
    width,
    minWidth: width,
    flex: `0 0 ${width}`,
  };

  useEffect(() => {
    if (!isEditing) {
      setDraft(value.toString());
    }
  }, [value, isEditing]);

  useEffect(() => {
    if (disabled && isEditing) {
      setDraft(value.toString());
      setIsEditing(false);
    }
  }, [disabled, isEditing, value]);

  useEffect(() => {
    if (isEditing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [isEditing]);

  function commitEdit(): void {
    if (disabled) {
      setDraft(value.toString());
      setIsEditing(false);
      return;
    }
    const nextValue = parseDraftValue(draft, value, min, max);
    onCommit(nextValue);
    setIsEditing(false);
  }

  function cancelEdit(): void {
    setDraft(value.toString());
    setIsEditing(false);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitEdit();
      return;
    }
    if (event.key === 'Escape') {
      cancelEdit();
    }
  }

  if (isEditing) {
    return (
      <input
        ref={inputRef}
        type="text"
        inputMode="decimal"
        className="setting-value-input"
        style={fixedWidthStyle}
        value={draft}
        aria-label={inputAriaLabel}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commitEdit}
        onKeyDown={handleKeyDown}
      />
    );
  }

  return (
    <span
      className={`setting-value${disabled ? ' disabled' : ' editable'}`}
      style={fixedWidthStyle}
      onMouseDown={(event) => {
        if (!disabled) {
          event.preventDefault();
        }
      }}
      onClick={() => {
        if (!disabled) {
          setIsEditing(true);
        }
      }}
      title={disabled ? undefined : editTitle}
      aria-disabled={disabled}
    >
      {displayValue}
    </span>
  );
}
