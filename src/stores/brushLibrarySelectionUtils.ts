import { useToolStore } from '@/stores/tool';
import {
  useSettingsStore,
  type BrushPresetSelectionByTool,
  type BrushPresetSelectionTool,
} from '@/stores/settings';
import type { BrushLibraryPreset } from './brushLibraryShared';

export function findPresetById<T extends { id: string }>(
  items: T[],
  id: string | null
): T | undefined {
  if (!id) {
    return undefined;
  }
  return items.find((item) => item.id === id);
}

export function resolveSelectionTool(tool: string): BrushPresetSelectionTool {
  return tool === 'eraser' ? 'eraser' : 'brush';
}

export function getSelectionToolFromToolStore(): BrushPresetSelectionTool {
  return resolveSelectionTool(useToolStore.getState().currentTool);
}

export function getSelectedPresetIdForTool(
  selectedPresetByTool: BrushPresetSelectionByTool,
  tool: BrushPresetSelectionTool
): string | null {
  return selectedPresetByTool[tool] ?? null;
}

export function setSelectedPresetIdForTool(
  selectedPresetByTool: BrushPresetSelectionByTool,
  tool: BrushPresetSelectionTool,
  id: string | null
): BrushPresetSelectionByTool {
  return {
    ...selectedPresetByTool,
    [tool]: id,
  };
}

export function sanitizeSelectionByTool(
  presets: BrushLibraryPreset[],
  selectedPresetByTool: BrushPresetSelectionByTool
): BrushPresetSelectionByTool {
  const hasPreset = (id: string | null): boolean => !!findPresetById(presets, id);
  return {
    brush: hasPreset(selectedPresetByTool.brush) ? selectedPresetByTool.brush : null,
    eraser: hasPreset(selectedPresetByTool.eraser) ? selectedPresetByTool.eraser : null,
  };
}

export function normalizePresetId(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

export function readSelectionFromSettings(): BrushPresetSelectionByTool {
  const selection = useSettingsStore.getState().brushLibrary.selectedPresetByTool;
  return {
    brush: normalizePresetId(selection?.brush),
    eraser: normalizePresetId(selection?.eraser),
  };
}

export function isSameSelection(
  left: BrushPresetSelectionByTool,
  right: BrushPresetSelectionByTool
): boolean {
  return left.brush === right.brush && left.eraser === right.eraser;
}
