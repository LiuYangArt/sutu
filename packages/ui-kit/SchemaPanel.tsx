import { useState } from 'react';
import { NumberInput } from './NumberInput';
import { ScrubSlider } from './ScrubSlider';
import './tokens.css';

type Field = {
  id: string;
  label: string;
  min: number;
  max: number;
  step: number;
  initial: number;
  enabledBy?: string;
};
type Values = Record<string, number>;
export function SchemaPanel({
  fields,
  busy,
  error,
  submit,
  cancel,
  applyLabel,
  cancelLabel,
}: {
  fields: readonly Field[];
  busy: boolean;
  error?: string;
  submit: (values: Values) => void;
  cancel: () => void;
  applyLabel: string;
  cancelLabel: string;
}) {
  const [values, set] = useState<Values>(() =>
    Object.fromEntries(fields.map((f) => [f.id, f.initial]))
  );
  const invalid = fields.some(
    ({ min, max, step, id }) =>
      ![min, max, step, values[id]].every(Number.isFinite) ||
      min > max ||
      step <= 0 ||
      values[id]! < min ||
      values[id]! > max
  );
  return (
    <form
      className="sutu-parameters"
      aria-busy={busy}
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && !invalid) submit({ ...values });
      }}
    >
      {fields.map((f) => {
        const disabled = busy || !!(f.enabledBy && !values[f.enabledBy]);
        const update = (v: number) => {
          if (!disabled && Number.isFinite(v)) set((prev) => ({ ...prev, [f.id]: v }));
        };
        const value = values[f.id]!;
        return (
          <div key={f.id}>
            <span>{f.label}</span>
            <ScrubSlider
              label={f.label}
              value={value}
              disabled={disabled}
              min={f.min}
              max={f.max}
              step={f.step}
              onValueChange={update}
            />
            <NumberInput
              value={value}
              displayValue={String(value)}
              disabled={disabled}
              min={f.min}
              max={f.max}
              editTitle={f.label}
              inputAriaLabel={f.label}
              onCommit={update}
            />
          </div>
        );
      })}
      {error && <div role="alert">{error}</div>}
      <button disabled={busy || invalid} type="submit">
        {applyLabel}
      </button>
      <button type="button" onClick={cancel}>
        {cancelLabel}
      </button>
    </form>
  );
}
