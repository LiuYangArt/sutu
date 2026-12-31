import type { CommandDefinition } from './types';
import { useToolStore } from '@/stores/tool';
import { isToneTool, oppositeToneTool } from '@/utils/toneStroke';

const base = { category: 'tool', contexts: ['tool'], visibility: 'user' } as const;
const active = () => isToneTool(useToolStore.getState().currentTool);
const bindings = (key: string) => ({ windows: [key], mac: [key] });
let previousDigit: { at: number; digit: number } | undefined;

function enterExposure(digit: number): void {
  const now = performance.now();
  const pair = previousDigit && now - previousDigit.at < 700 ? previousDigit : undefined;
  const value = pair ? pair.digit * 10 + digit : digit * 10;
  useToolStore.getState().setToneSettings({ exposure: value || 100 });
  previousDigit = pair ? undefined : { at: now, digit };
}

export const toneCommands = [
  {
    ...base,
    id: 'tool.tone',
    titleKey: 'toolbar.tone.group',
    defaultBindings: bindings('O'),
    run: () => {
      const state = useToolStore.getState();
      state.setTool(state.lastToneTool);
    },
  },
  {
    ...base,
    id: 'tool.cycleTone',
    titleKey: 'toolbar.tone.cycle',
    defaultBindings: bindings('Shift+O'),
    run: () => {
      const state = useToolStore.getState();
      state.setTool(oppositeToneTool(state.lastToneTool));
    },
  },
  ...(['shadows', 'midtones', 'highlights'] as const).map((range) => ({
    ...base,
    id: `tone.${range}` as const,
    titleKey: `toolbar.tone.${range}`,
    defaultBindings: bindings(`Alt+Shift+${range[0]!.toUpperCase()}`),
    when: active,
    run: () => useToolStore.getState().setToneSettings({ range }),
  })),
  ...Array.from({ length: 10 }, (_, digit) => ({
    ...base,
    id: `tone.digit${digit}` as const,
    titleKey: `toolbar.tone.digit${digit}`,
    defaultBindings: bindings(String(digit)),
    when: active,
    run: () => enterExposure(digit),
  })),
] as const satisfies readonly CommandDefinition[];
