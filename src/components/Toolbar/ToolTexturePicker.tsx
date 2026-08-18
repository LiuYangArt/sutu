import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useI18n } from '@/i18n';
import { TOOL_TEXTURE_IDS, TOOL_TEXTURES, type ToolTextureId } from '@/stores/toolTextures';

function TexturePreview({ textureId }: { textureId: ToolTextureId }): JSX.Element {
  return (
    <span
      className="fan-brush-texture-preview"
      style={{ backgroundImage: `url(${TOOL_TEXTURES[textureId].maskUrl})` }}
      aria-hidden
    />
  );
}

export function ToolTexturePicker({
  selectedId,
  onSelect,
}: {
  selectedId: ToolTextureId;
  onSelect: (id: ToolTextureId) => void;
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
        title={t('toolbar.toolTexture')}
      >
        <TexturePreview textureId={selectedId} />
        <ChevronDown size={13} />
      </button>
      {open && (
        <div
          className="fan-brush-texture-dropdown"
          role="listbox"
          aria-label={t('toolbar.toolTexture')}
        >
          <div className="fan-brush-texture-grid">
            {TOOL_TEXTURE_IDS.map((textureId) => (
              <button
                type="button"
                key={textureId}
                role="option"
                aria-selected={textureId === selectedId}
                className={`fan-brush-texture-option ${textureId === selectedId ? 'active' : ''}`}
                title={t(`toolbar.toolTexture.${textureId}`)}
                onClick={() => {
                  onSelect(textureId);
                  setOpen(false);
                }}
              >
                <TexturePreview textureId={textureId} />
                <span>{t(`toolbar.toolTexture.${textureId}`)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
