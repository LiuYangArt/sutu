import { useStableRangeInput } from '@/hooks/useStableRangeInput';

type Props = Parameters<typeof useStableRangeInput>[0] & { value: number; label: string };
export function OpacityRange({ value, label, ...options }: Props) {
  const range = useStableRangeInput(options);
  return (
    <input
      ref={range.inputRef}
      aria-label={label}
      type="range"
      min={options.min}
      max={options.max}
      step={options.step}
      value={value}
      disabled={options.disabled}
      onChange={(e) => options.onValueChange(Number(e.target.value))}
      {...range.events}
    />
  );
}
