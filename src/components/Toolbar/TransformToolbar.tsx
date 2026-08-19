import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '@/i18n';
import type { TransformMode } from '@/types/transform';
import { useTransformToolbarStore } from '@/stores/transformToolbar';
import { ToolbarSelect, type ToolbarSelectOption } from './ToolbarSelect';

const MODE_ORDER: TransformMode[] = ['auto', 'warp'];

type TransformPropertyKey = 'x' | 'y' | 'width' | 'height' | 'angleDeg';

interface TransformPropertyDraft {
  x: string;
  y: string;
  width: string;
  height: string;
  angleDeg: string;
}

function toInputValue(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  return `${Math.round(value * 100) / 100}`;
}

export function TransformToolbar(): JSX.Element | null {
  const { t } = useI18n();
  const isActive = useTransformToolbarStore((s) => s.isActive);
  const modeLock = useTransformToolbarStore((s) => s.modeLock);
  const linkEnabled = useTransformToolbarStore((s) => s.linkEnabled);
  const displayBounds = useTransformToolbarStore((s) => s.displayBounds);
  const displayAngleDeg = useTransformToolbarStore((s) => s.displayAngleDeg);
  const canLocalUndo = useTransformToolbarStore((s) => s.canLocalUndo);
  const canLocalRedo = useTransformToolbarStore((s) => s.canLocalRedo);
  const onUndoLocal = useTransformToolbarStore((s) => s.onUndoLocal);
  const onRedoLocal = useTransformToolbarStore((s) => s.onRedoLocal);
  const onSetModeLock = useTransformToolbarStore((s) => s.onSetModeLock);
  const onSetLinkEnabled = useTransformToolbarStore((s) => s.onSetLinkEnabled);
  const onUpdateProperties = useTransformToolbarStore((s) => s.onUpdateProperties);
  const onCommit = useTransformToolbarStore((s) => s.onCommit);
  const onCancel = useTransformToolbarStore((s) => s.onCancel);

  const [propertyDraft, setPropertyDraft] = useState<TransformPropertyDraft>({
    x: '',
    y: '',
    width: '',
    height: '',
    angleDeg: '',
  });

  useEffect(() => {
    if (!displayBounds) {
      setPropertyDraft({ x: '', y: '', width: '', height: '', angleDeg: '' });
      return;
    }
    setPropertyDraft({
      x: toInputValue(displayBounds.x),
      y: toInputValue(displayBounds.y),
      width: toInputValue(displayBounds.width),
      height: toInputValue(displayBounds.height),
      angleDeg: toInputValue(displayAngleDeg),
    });
  }, [displayAngleDeg, displayBounds]);

  const propertyControls = useMemo(
    (): Array<{ key: TransformPropertyKey; label: string }> => [
      { key: 'x', label: t('transform.property.x') },
      { key: 'y', label: t('transform.property.y') },
      { key: 'width', label: t('transform.property.w') },
      { key: 'height', label: t('transform.property.h') },
      { key: 'angleDeg', label: t('transform.property.angle') },
    ],
    [t]
  );
  const modeOptions: readonly ToolbarSelectOption<TransformMode>[] = MODE_ORDER.map((mode) => ({
    value: mode,
    label: t(`transform.mode.${mode}`),
  }));

  function commitPropertyValue(key: TransformPropertyKey): void {
    const raw = propertyDraft[key].trim();
    if (!raw) return;
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) return;

    switch (key) {
      case 'x':
        onUpdateProperties({ x: parsed });
        return;
      case 'y':
        onUpdateProperties({ y: parsed });
        return;
      case 'width':
        onUpdateProperties({ width: parsed });
        return;
      case 'height':
        onUpdateProperties({ height: parsed });
        return;
      case 'angleDeg':
        onUpdateProperties({ angleDeg: parsed });
        return;
    }
  }

  if (!isActive) return null;

  return (
    <div className="toolbar-section transform-toolbar" data-testid="transform-toolbar">
      <ToolbarSelect
        ariaLabel={t('toolbar.transform.mode')}
        value={modeLock}
        options={modeOptions}
        onChange={onSetModeLock}
        className="transform-mode-select"
      />
      {modeLock === 'warp' ? (
        <span className="transform-warp-hint">{t('transform.warp.hint')}</span>
      ) : null}

      {propertyControls.map((control) => (
        <label key={control.key} className="setting transform-setting">
          <span className="setting-label">{control.label}</span>
          <input
            className="transform-value-input"
            value={propertyDraft[control.key]}
            onChange={(event) =>
              setPropertyDraft((prev) => ({
                ...prev,
                [control.key]: event.target.value,
              }))
            }
            onBlur={() => commitPropertyValue(control.key)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                commitPropertyValue(control.key);
              }
            }}
          />
        </label>
      ))}

      <label className="transform-link-toggle">
        <input
          type="checkbox"
          checked={linkEnabled}
          onChange={(event) => onSetLinkEnabled(event.target.checked)}
        />
        <span>{t('transform.property.link')}</span>
      </label>

      <button
        type="button"
        className="tool-option-btn"
        onClick={onUndoLocal}
        disabled={!canLocalUndo}
      >
        {t('toolbar.undo')}
      </button>
      <button
        type="button"
        className="tool-option-btn"
        onClick={onRedoLocal}
        disabled={!canLocalRedo}
      >
        {t('toolbar.redo')}
      </button>
      <button type="button" className="tool-option-btn" onClick={onCommit}>
        {t('transform.action.commit')}
      </button>
      <button type="button" className="tool-option-btn" onClick={onCancel}>
        {t('transform.action.cancel')}
      </button>
    </div>
  );
}
