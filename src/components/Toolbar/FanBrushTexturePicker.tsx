import type { FanBrushTextureId } from '@/stores/fanBrushTextures';
import { ToolTexturePicker } from './ToolTexturePicker';

export function FanBrushTexturePicker({
  selectedId,
  onSelect,
}: {
  selectedId: FanBrushTextureId;
  onSelect: (id: FanBrushTextureId) => void;
}): JSX.Element {
  return <ToolTexturePicker selectedId={selectedId} onSelect={onSelect} />;
}
