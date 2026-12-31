import { useEffect, useRef, useState } from 'react';
import { Sun, Moon } from 'lucide-react';
import { useToolStore } from '@/stores/tool';
import { useI18n } from '@/i18n';
import { useShortcutLabel } from '@/shortcuts/store';
import { isToneTool, oppositeToneTool } from '@/utils/toneStroke';

const icons = { dodge: Sun, burn: Moon };

export function ToneToolButton(): JSX.Element {
  const { t } = useI18n();
  const { currentTool, lastToneTool, toneInverted, setTool } = useToolStore();
  const shortcut = useShortcutLabel('tool.tone');
  const cycle = useShortcutLabel('tool.cycleTone');
  const [open, setOpen] = useState(false);
  const timer = useRef<number>();
  const root = useRef<HTMLDivElement>(null);
  const active = isToneTool(currentTool);
  const shown = toneInverted ? oppositeToneTool(lastToneTool) : lastToneTool;
  const Icon = icons[shown];
  const cancelHold = () => window.clearTimeout(timer.current);

  useEffect(() => {
    if (!open) return cancelHold;
    const closeOutside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    root.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    window.addEventListener('pointerdown', closeOutside);
    return () => {
      window.removeEventListener('pointerdown', closeOutside);
    };
  }, [open]);

  return (
    <div
      ref={root}
      className="tone-group"
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          e.stopPropagation();
          setOpen(false);
          root.current?.querySelector('button')?.focus();
        }
      }}
    >
      <button
        type="button"
        className={`tool-grid-btn ${active ? 'active' : ''}`}
        title={`${t('leftToolbar.tool.' + shown)} (${shortcut}) · ${t('toolbar.tone.cycle')} (${cycle})`}
        aria-label={t('leftToolbar.tool.' + shown)}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (!open) setTool(lastToneTool);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setOpen(true);
        }}
        onPointerDown={(e) => {
          if (e.button === 0) timer.current = window.setTimeout(() => setOpen(true), 320);
        }}
        onPointerCancel={cancelHold}
        onPointerLeave={cancelHold}
        onPointerUp={cancelHold}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight') setOpen(true);
        }}
      >
        <Icon size={24} strokeWidth={1.5} />
      </button>
      {open && (
        <div role="menu" aria-label={t('toolbar.tone.group')} className="tone-menu">
          {(['dodge', 'burn'] as const).map((tool) => {
            const ToolIcon = icons[tool];
            return (
              <button
                key={tool}
                type="button"
                role="menuitemradio"
                aria-checked={lastToneTool === tool}
                onClick={() => {
                  setTool(tool);
                  setOpen(false);
                }}
              >
                <ToolIcon size={18} strokeWidth={1.5} />
                {t('leftToolbar.tool.' + tool)}
                <span>{shortcut}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
