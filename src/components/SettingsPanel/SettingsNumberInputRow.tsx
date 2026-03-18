interface SettingsNumberInputRowProps {
  ariaLabel?: string;
  description: string;
  max?: number;
  min: number;
  onCommit: () => void;
  onValueChange: (value: string) => void;
  value: string;
}

export function SettingsNumberInputRow(props: SettingsNumberInputRowProps): JSX.Element {
  const { ariaLabel, description, max, min, onCommit, onValueChange, value } = props;

  return (
    <div className="settings-row">
      <span className="settings-description">{description}</span>
      <input
        type="number"
        min={min}
        max={max}
        step={1}
        className="settings-number-input"
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
        onBlur={onCommit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            onCommit();
          }
        }}
        aria-label={ariaLabel}
      />
    </div>
  );
}
