import type { BrushPreset } from '@/components/BrushPanel/types';

export interface BrushTipResource extends BrushPreset {
  source: string;
  contentHash: string;
}

export interface BrushLibraryPreset extends BrushPreset {
  tipId: string | null;
  group: string | null;
  source: string;
  contentHash: string;
}

export interface BrushLibraryGroup {
  name: string;
  presetIds: string[];
}

export interface BrushLibrarySnapshot {
  presets: BrushLibraryPreset[];
  tips: BrushTipResource[];
  groups: BrushLibraryGroup[];
}
