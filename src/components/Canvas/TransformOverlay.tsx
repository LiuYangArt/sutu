import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import type { TransformMode, TransformSessionState } from '@/types/transform';
import { getCornerAndEdgeHandles } from './transformHitTest';

interface TransformOverlayProps {
  session: TransformSessionState | null;
  scale: number;
  offsetX: number;
  offsetY: number;
  displayBounds: { x: number; y: number; width: number; height: number } | null;
  displayAngleDeg: number;
  canLocalUndo: boolean;
  canLocalRedo: boolean;
  onUndoLocal: () => void;
  onRedoLocal: () => void;
  onSetModeLock: (mode: TransformMode) => void;
  onSetLinkEnabled: (enabled: boolean) => void;
  onUpdateProperties: (next: {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    angleDeg?: number;
  }) => void;
  onCommit: () => void;
  onCancel: () => void;
}

const MODE_ORDER: TransformMode[] = [
  'auto',
  'scale',
  'rotate',
  'skew',
  'distort',
  'perspective',
  'warp',
];

function toInputValue(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  return `${Math.round(value * 100) / 100}`;
}

export function TransformOverlay({
  session,
  scale,
  offsetX,
  offsetY,
  displayBounds,
  displayAngleDeg,
  canLocalUndo,
  canLocalRedo,
  onUndoLocal,
  onRedoLocal,
  onSetModeLock,
  onSetLinkEnabled,
  onUpdateProperties,
  onCommit,
  onCancel,
}: TransformOverlayProps) {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [propertyDraft, setPropertyDraft] = useState({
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
  }, [displayAngleDeg, displayBounds, session?.sessionId]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const updateSize = () => {
      const rect = canvas.parentElement?.getBoundingClientRect() ?? canvas.getBoundingClientRect();
      setSize({
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
      });
    };

    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!session) return;

    ctx.save();
    ctx.translate(offsetX, offsetY);
    ctx.scale(scale, scale);

    const quad = session.quad;
    if (quad.length >= 4) {
      ctx.beginPath();
      ctx.moveTo(quad[0]!.x, quad[0]!.y);
      for (let i = 1; i < quad.length; i += 1) {
        const point = quad[i]!;
        ctx.lineTo(point.x, point.y);
      }
      ctx.closePath();
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      ctx.lineWidth = 1 / Math.max(scale, 0.001);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(0,0,0,0.85)';
      ctx.setLineDash([4 / Math.max(scale, 0.001), 4 / Math.max(scale, 0.001)]);
      ctx.stroke();
      ctx.setLineDash([]);

      const handles = getCornerAndEdgeHandles(quad);
      for (const handle of handles) {
        ctx.fillStyle = 'rgba(255,255,255,0.95)';
        ctx.strokeStyle = 'rgba(0,0,0,0.85)';
        ctx.lineWidth = 1 / Math.max(scale, 0.001);
        const radius = 4 / Math.max(scale, 0.001);
        ctx.beginPath();
        ctx.arc(handle.point.x, handle.point.y, radius, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      if (session.warpControlPoints.length >= 16) {
        ctx.strokeStyle = 'rgba(100, 180, 255, 0.7)';
        ctx.lineWidth = 1 / Math.max(scale, 0.001);
        for (let row = 0; row < 4; row += 1) {
          for (let col = 0; col < 3; col += 1) {
            const left = session.warpControlPoints[row * 4 + col];
            const right = session.warpControlPoints[row * 4 + col + 1];
            if (!left || !right) continue;
            ctx.beginPath();
            ctx.moveTo(left.x, left.y);
            ctx.lineTo(right.x, right.y);
            ctx.stroke();
          }
        }
        for (let col = 0; col < 4; col += 1) {
          for (let row = 0; row < 3; row += 1) {
            const top = session.warpControlPoints[row * 4 + col];
            const bottom = session.warpControlPoints[(row + 1) * 4 + col];
            if (!top || !bottom) continue;
            ctx.beginPath();
            ctx.moveTo(top.x, top.y);
            ctx.lineTo(bottom.x, bottom.y);
            ctx.stroke();
          }
        }
      }

      const pivot = session.pivot;
      const pivotRadius = 5 / Math.max(scale, 0.001);
      ctx.fillStyle = 'rgba(255,200,64,0.95)';
      ctx.strokeStyle = 'rgba(0,0,0,0.85)';
      ctx.lineWidth = 1 / Math.max(scale, 0.001);
      ctx.beginPath();
      ctx.arc(pivot.x, pivot.y, pivotRadius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    ctx.restore();
  }, [offsetX, offsetY, scale, session, size.width, size.height]);

  const propertyControls = useMemo(
    () => [
      { key: 'x', label: t('transform.property.x') },
      { key: 'y', label: t('transform.property.y') },
      { key: 'width', label: t('transform.property.w') },
      { key: 'height', label: t('transform.property.h') },
      { key: 'angleDeg', label: t('transform.property.angle') },
    ],
    [t]
  );

  const commitPropertyValue = (key: keyof typeof propertyDraft) => {
    const raw = propertyDraft[key].trim();
    if (!raw) return;
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) return;

    if (key === 'width') {
      onUpdateProperties({ width: parsed });
    } else if (key === 'height') {
      onUpdateProperties({ height: parsed });
    } else if (key === 'x') {
      onUpdateProperties({ x: parsed });
    } else if (key === 'y') {
      onUpdateProperties({ y: parsed });
    } else if (key === 'angleDeg') {
      onUpdateProperties({ angleDeg: parsed });
    }
  };

  if (!session) {
    return null;
  }

  return (
    <>
      <canvas
        ref={canvasRef}
        width={size.width}
        height={size.height}
        className="transform-overlay-canvas"
      />
      <div className="transform-property-bar" data-testid="transform-property-bar">
        <select
          value={session.modeLock}
          onChange={(event) => onSetModeLock(event.target.value as TransformMode)}
          className="transform-select"
        >
          {MODE_ORDER.map((mode) => (
            <option key={mode} value={mode}>
              {t(`transform.mode.${mode}`)}
            </option>
          ))}
        </select>

        {propertyControls.map((control) => (
          <label key={control.key} className="transform-field">
            <span>{control.label}</span>
            <input
              value={propertyDraft[control.key as keyof typeof propertyDraft]}
              onChange={(event) =>
                setPropertyDraft((prev) => ({
                  ...prev,
                  [control.key]: event.target.value,
                }))
              }
              onBlur={() => commitPropertyValue(control.key as keyof typeof propertyDraft)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitPropertyValue(control.key as keyof typeof propertyDraft);
                }
              }}
            />
          </label>
        ))}

        <label className="transform-link-toggle">
          <input
            type="checkbox"
            checked={session.linkEnabled}
            onChange={(event) => onSetLinkEnabled(event.target.checked)}
          />
          <span>{t('transform.property.link')}</span>
        </label>

        <button type="button" onClick={onUndoLocal} disabled={!canLocalUndo}>
          {t('toolbar.undo')}
        </button>
        <button type="button" onClick={onRedoLocal} disabled={!canLocalRedo}>
          {t('toolbar.redo')}
        </button>
        <button type="button" onClick={onCommit}>
          {t('transform.action.commit')}
        </button>
        <button type="button" onClick={onCancel}>
          {t('transform.action.cancel')}
        </button>
      </div>
    </>
  );
}
