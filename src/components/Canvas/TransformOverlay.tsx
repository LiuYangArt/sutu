import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '@/i18n';
import type { TransformMode, TransformSessionState } from '@/types/transform';
import { getCornerAndEdgeHandles } from './transformHitTest';

interface TransformOverlayProps {
  session: TransformSessionState | null;
  scale: number;
  offsetX: number;
  offsetY: number;
  previewSelectionPaths?: Array<Array<{ x: number; y: number }>> | null;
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
  previewSelectionPaths,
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

  const overlayGeometry = useMemo(() => {
    if (!session || session.quad.length < 4) {
      return null;
    }
    const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
    const toScreenPoint = (x: number, y: number) => ({
      x: offsetX + x * safeScale,
      y: offsetY + y * safeScale,
    });

    const quad = session.quad.map((point) => toScreenPoint(point.x, point.y));
    const quadPoints = quad.map((point) => `${point.x},${point.y}`).join(' ');
    const handles = getCornerAndEdgeHandles(session.quad).map((handle) => ({
      kind: handle.kind,
      point: toScreenPoint(handle.point.x, handle.point.y),
    }));
    const pivot = toScreenPoint(session.pivot.x, session.pivot.y);
    const warpSegments: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    if (session.warpControlPoints.length >= 16) {
      for (let row = 0; row < 4; row += 1) {
        for (let col = 0; col < 3; col += 1) {
          const left = session.warpControlPoints[row * 4 + col];
          const right = session.warpControlPoints[row * 4 + col + 1];
          if (!left || !right) continue;
          const l = toScreenPoint(left.x, left.y);
          const r = toScreenPoint(right.x, right.y);
          warpSegments.push({ x1: l.x, y1: l.y, x2: r.x, y2: r.y });
        }
      }
      for (let col = 0; col < 4; col += 1) {
        for (let row = 0; row < 3; row += 1) {
          const top = session.warpControlPoints[row * 4 + col];
          const bottom = session.warpControlPoints[(row + 1) * 4 + col];
          if (!top || !bottom) continue;
          const tPoint = toScreenPoint(top.x, top.y);
          const b = toScreenPoint(bottom.x, bottom.y);
          warpSegments.push({ x1: tPoint.x, y1: tPoint.y, x2: b.x, y2: b.y });
        }
      }
    }

    const selectionPolylines =
      previewSelectionPaths?.map((path) =>
        path
          .map((point) => toScreenPoint(point.x, point.y))
          .map((point) => `${point.x},${point.y}`)
          .join(' ')
      ) ?? [];

    return {
      quadPoints,
      handles,
      pivot,
      warpSegments,
      selectionPolylines,
    };
  }, [offsetX, offsetY, previewSelectionPaths, scale, session]);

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
      <svg className="transform-overlay-svg" aria-hidden="true">
        {overlayGeometry ? (
          <>
            <polygon
              points={overlayGeometry.quadPoints}
              fill="none"
              stroke="rgba(123, 179, 255, 0.95)"
              strokeWidth={1.5}
            />
            {overlayGeometry.handles.map((handle) => (
              <rect
                key={handle.kind}
                x={handle.point.x - 4}
                y={handle.point.y - 4}
                width={8}
                height={8}
                fill="rgba(214,233,255,0.96)"
                stroke="rgba(90,149,231,0.95)"
                strokeWidth={1}
              />
            ))}
            {overlayGeometry.selectionPolylines.map((points, index) => (
              <polyline
                key={`selection-preview-${index}`}
                points={points}
                fill="none"
                stroke="rgba(20,20,20,0.9)"
                strokeDasharray="4 4"
                strokeWidth={1}
              />
            ))}
            {session.modeLock === 'warp'
              ? overlayGeometry.warpSegments.map((segment, index) => (
                  <line
                    key={`warp-${index}`}
                    x1={segment.x1}
                    y1={segment.y1}
                    x2={segment.x2}
                    y2={segment.y2}
                    stroke="rgba(100,180,255,0.75)"
                    strokeWidth={1}
                  />
                ))
              : null}
            <circle
              cx={overlayGeometry.pivot.x}
              cy={overlayGeometry.pivot.y}
              r={5}
              fill="rgba(255,200,64,0.95)"
              stroke="rgba(0,0,0,0.85)"
              strokeWidth={1}
            />
          </>
        ) : null}
      </svg>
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
