import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useI18n } from '@/i18n';
import {
  FAN_BRUSH_TEXTURE_IDS,
  FAN_BRUSH_TEXTURES,
  type FanBrushTextureId,
} from '@/stores/fanBrushTextures';

function TexturePreview({ textureId }: { textureId: FanBrushTextureId }): JSX.Element {
  const texture = FAN_BRUSH_TEXTURES[textureId];
  return (
    <span
      className={`fan-brush-texture-preview ${texture.cursorFadeStrength > 0 ? 'fan-brush-texture-preview--cursor-fade' : ''}`}
      style={{
        backgroundImage: `url(${texture.bristleUrl})`,
        backgroundPosition: `center ${Math.round(texture.centerV * 100)}%`,
      }}
      aria-hidden
    />
  );
}

export function FanBrushTexturePicker({
  selectedId,
  onSelect,
}: {
  selectedId: FanBrushTextureId;
  onSelect: (id: FanBrushTextureId) => void;
}): JSX.Element {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);
  return (
    <div className="fan-brush-texture-select" ref={rootRef}>
      <button
        type="button"
        className="fan-brush-texture-trigger"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={t('toolbar.fanBrush.texture')}
      >
        <TexturePreview textureId={selectedId} />
        <ChevronDown size={13} />
      </button>
      {open && (
        <div
          className="fan-brush-texture-dropdown"
          role="listbox"
          aria-label={t('toolbar.fanBrush.texture')}
        >
          <div className="fan-brush-texture-grid">
            {FAN_BRUSH_TEXTURE_IDS.map((textureId) => (
              <button
                type="button"
                key={textureId}
                role="option"
                aria-selected={textureId === selectedId}
                className={`fan-brush-texture-option ${textureId === selectedId ? 'active' : ''}`}
                title={t(`toolbar.fanBrush.texture.${textureId}`)}
                onClick={() => {
                  onSelect(textureId);
                  setOpen(false);
                }}
              >
                <TexturePreview textureId={textureId} />
                <span>{t(`toolbar.fanBrush.texture.${textureId}`)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
