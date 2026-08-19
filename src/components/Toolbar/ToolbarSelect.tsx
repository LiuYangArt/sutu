import { ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useStableScrollbarDrag } from '@/hooks/useStableScrollbarDrag';

export interface ToolbarSelectOption<T extends string> {
  value: T;
  label: string;
}

interface ToolbarSelectProps<T extends string> {
  ariaLabel: string;
  value: T;
  options: readonly ToolbarSelectOption<T>[];
  onChange: (value: T) => void;
  className?: string;
}

export function ToolbarSelect<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  className = '',
}: ToolbarSelectProps<T>): JSX.Element {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const dropdownScroll = useStableScrollbarDrag<HTMLDivElement>();
  const selectedOption = options.find((option) => option.value === value);

  useEffect(() => {
    if (!open) return;

    function closeOnOutsidePointer(event: MouseEvent): void {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }

    function closeOnEscape(event: KeyboardEvent): void {
      if (event.key === 'Escape') setOpen(false);
    }

    window.addEventListener('mousedown', closeOnOutsidePointer);
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('mousedown', closeOnOutsidePointer);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  if (!selectedOption) {
    throw new Error(`[ToolbarSelect] Missing option for value: ${value}`);
  }

  return (
    <div className={`toolbar-select ${className}`.trim()} ref={rootRef}>
      <button
        type="button"
        className="toolbar-select-trigger"
        onClick={() => setOpen((current) => !current)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={ariaLabel}
      >
        <span className="toolbar-select-trigger-label">{selectedOption.label}</span>
        <ChevronDown className="toolbar-select-trigger-chevron" size={14} aria-hidden />
      </button>

      {open && (
        <div
          className="toolbar-select-dropdown"
          role="listbox"
          aria-label={ariaLabel}
          ref={dropdownScroll.containerRef}
          {...dropdownScroll.events}
        >
          {options.map((option) => {
            const active = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={active}
                className={`toolbar-select-option ${active ? 'active' : ''}`}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
