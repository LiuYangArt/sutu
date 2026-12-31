/**
 * Left Toolbar - Fixed position, no title bar
 * Contains tool buttons only
 */
import {
  Brush,
  Fan,
  Eraser,
  Pipette,
  Move,
  CircleDashed,
  SquareDashed,
  Lasso,
  Blend,
  ZoomIn as ZoomIcon,
  type LucideProps,
} from 'lucide-react';
import { ToneToolButton } from './ToneToolButton';
import type { ComponentType } from 'react';
import { useToolStore, ToolType } from '@/stores/tool';
import { useSelectionStore, type SelectionShape } from '@/stores/selection';
import { useViewportStore } from '@/stores/viewport';
import { useI18n } from '@/i18n';
import type { CommandId } from '@/commands/registry';
import { useShortcutLabel } from '@/shortcuts/store';
import { GradientToolIcon } from '@/components/common/GradientToolIcon';
import './SidePanel.css';

const ICON_PROPS = { size: 24, strokeWidth: 1.5 } as const;
type ToolItem = { id: ToolType; icon: ComponentType<LucideProps> };

const TOOL_COMMAND_IDS: Record<ToolType, CommandId> = {
  brush: 'tool.brush',
  'fan-brush': 'tool.fanBrush',
  eraser: 'tool.eraser',
  dodge: 'tool.tone',
  burn: 'tool.tone',
  eyedropper: 'tool.eyedropper',
  gradient: 'tool.gradient',
  transform: 'transform.free',
  move: 'tool.move',
  select: 'tool.select',
  lasso: 'tool.lasso',
  'texture-lasso': 'tool.textureLasso',
  zoom: 'tool.zoom',
};

const TOOLS: (ToolItem | 'tone')[] = [
  { id: 'brush', icon: Brush },
  { id: 'fan-brush', icon: Fan },
  { id: 'eraser', icon: Eraser },
  'tone',
  { id: 'eyedropper', icon: Pipette },
  { id: 'gradient', icon: GradientToolIcon },
  { id: 'move', icon: Move },
  { id: 'select', icon: SquareDashed },
  { id: 'lasso', icon: Lasso },
  { id: 'texture-lasso', icon: Blend },
  { id: 'zoom', icon: ZoomIcon },
];

function getToolTooltip(tool: ToolItem, t: (key: string) => string, shortcut: string): string {
  if (tool.id === 'zoom') {
    return `${t(`leftToolbar.tool.${tool.id}`)} (${shortcut}) - ${t('leftToolbar.zoomDoubleClickHint')}`;
  }
  const label = t(`leftToolbar.tool.${tool.id}`);
  if (tool.id === 'fan-brush') {
    return shortcut
      ? `${t('leftToolbar.tool.fan-brush.hint')} (${shortcut})`
      : t('leftToolbar.tool.fan-brush.hint');
  }
  return shortcut ? `${label} (${shortcut})` : label;
}

function getToolIcon(tool: ToolItem, selectionShape: SelectionShape): ComponentType<LucideProps> {
  if (tool.id !== 'select') {
    return tool.icon;
  }
  if (selectionShape === 'circle') {
    return CircleDashed;
  }
  return SquareDashed;
}

function ToolButton({
  tool,
  currentTool,
  selectionShape,
  onSelect,
  onDoubleClick,
}: {
  tool: ToolItem;
  currentTool: ToolType;
  selectionShape: SelectionShape;
  onSelect: (toolId: ToolType) => void;
  onDoubleClick: (toolId: ToolType) => void;
}): JSX.Element {
  const { t } = useI18n();
  const shortcut = useShortcutLabel(TOOL_COMMAND_IDS[tool.id]);
  const IconComponent = getToolIcon(tool, selectionShape);

  return (
    <button
      className={`tool-grid-btn ${currentTool === tool.id ? 'active' : ''}`}
      onClick={() => onSelect(tool.id)}
      onDoubleClick={() => onDoubleClick(tool.id)}
      title={getToolTooltip(tool, t, shortcut)}
    >
      <IconComponent {...ICON_PROPS} />
    </button>
  );
}

export function LeftToolbar(): JSX.Element {
  const { currentTool, setTool } = useToolStore();
  const selectionShape = useSelectionStore((s) => s.selectionShape);
  const setScale = useViewportStore((s) => s.setScale);

  const handleToolDoubleClick = (toolId: ToolType) => {
    if (toolId === 'zoom') {
      setScale(1);
    }
  };

  return (
    <aside className="left-toolbar">
      <div className="toolbar-tools">
        {TOOLS.map((tool) => {
          if (tool === 'tone') return <ToneToolButton key={tool} />;
          return (
            <ToolButton
              key={tool.id}
              tool={tool}
              currentTool={currentTool}
              selectionShape={selectionShape}
              onSelect={setTool}
              onDoubleClick={handleToolDoubleClick}
            />
          );
        })}
      </div>
    </aside>
  );
}
