import { useEffect, useMemo, useRef, useState } from 'react';
import { X, Link2, Unlink2 } from 'lucide-react';
import { useDocumentStore, type ResizeCanvasOptions } from '@/stores/document';
import { useToolStore } from '@/stores/tool';
import { useI18n } from '@/i18n';
import { useModalDialog } from '@/hooks/useModalDialog';
import './CanvasSizePanel.css';

type ExtensionPreset = 'transparent' | 'white' | 'black' | 'current-bg';
type LastEditedField = 'width' | 'height';

function parsePositiveInt(value: string): number | null {
  if (!value.trim()) return null;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

function getAnchorLabel(anchor: ResizeCanvasOptions['anchor']): string {
  switch (anchor) {
    case 'top-left':
      return '↖';
    case 'top':
      return '↑';
    case 'top-right':
      return '↗';
    case 'left':
      return '←';
    case 'center':
      return '•';
    case 'right':
      return '→';
    case 'bottom-left':
      return '↙';
    case 'bottom':
      return '↓';
    case 'bottom-right':
      return '↘';
  }
}

function getAnchorTitleKey(anchor: ResizeCanvasOptions['anchor']): string {
  switch (anchor) {
    case 'top-left':
      return 'canvasSize.anchor.topLeft';
    case 'top':
      return 'canvasSize.anchor.top';
    case 'top-right':
      return 'canvasSize.anchor.topRight';
    case 'left':
      return 'canvasSize.anchor.left';
    case 'center':
      return 'canvasSize.anchor.center';
    case 'right':
      return 'canvasSize.anchor.right';
    case 'bottom-left':
      return 'canvasSize.anchor.bottomLeft';
    case 'bottom':
      return 'canvasSize.anchor.bottom';
    case 'bottom-right':
      return 'canvasSize.anchor.bottomRight';
  }
}

function resolveExtensionColor(preset: ExtensionPreset, backgroundColor: string): string {
  switch (preset) {
    case 'transparent':
      return 'transparent';
    case 'white':
      return '#ffffff';
    case 'black':
      return '#000000';
    case 'current-bg':
      return backgroundColor;
  }
}

export interface CanvasSizePrefill {
  width: number;
  height: number;
  keepAspectRatio?: boolean;
}

interface CanvasSizePanelProps {
  isOpen: boolean;
  prefill?: CanvasSizePrefill | null;
  onClose: () => void;
  onApply: (options: ResizeCanvasOptions) => void;
}

export function CanvasSizePanel({
  isOpen,
  prefill,
  onClose,
  onApply,
}: CanvasSizePanelProps): JSX.Element | null {
  const { t } = useI18n();
  const { width: currentWidth, height: currentHeight } = useDocumentStore((s) => ({
    width: s.width,
    height: s.height,
  }));
  const backgroundColor = useToolStore((s) => s.backgroundColor);

  const [newWidth, setNewWidth] = useState(String(currentWidth));
  const [newHeight, setNewHeight] = useState(String(currentHeight));
  const [keepAspectRatio, setKeepAspectRatio] = useState(true);
  const [scaleContent, setScaleContent] = useState(false);
  const [anchor, setAnchor] = useState<ResizeCanvasOptions['anchor']>('center');
  const [extensionPreset, setExtensionPreset] = useState<ExtensionPreset>('transparent');
  const [resampleMode, setResampleMode] = useState<ResizeCanvasOptions['resampleMode']>('bicubic');

  const aspectRatioRef = useRef(currentWidth / currentHeight);
  const lastEditedRef = useRef<LastEditedField>('width');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const widthInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const initWidth = prefill?.width ?? currentWidth;
    const initHeight = prefill?.height ?? currentHeight;
    setNewWidth(String(initWidth));
    setNewHeight(String(initHeight));
    setKeepAspectRatio(prefill?.keepAspectRatio ?? true);
    setScaleContent(false);
    setAnchor('center');
    setExtensionPreset('transparent');
    setResampleMode('bicubic');
    aspectRatioRef.current = currentWidth / currentHeight;
    lastEditedRef.current = 'width';
  }, [isOpen, currentWidth, currentHeight, prefill]);

  const parsedSize = useMemo(() => {
    return {
      width: parsePositiveInt(newWidth),
      height: parsePositiveInt(newHeight),
    };
  }, [newWidth, newHeight]);

  const canApply = parsedSize.width !== null && parsedSize.height !== null;

  const updateAspectRatioFromCurrentInputs = () => {
    const w = parsedSize.width;
    const h = parsedSize.height;
    if (w && h) {
      aspectRatioRef.current = w / h;
    } else {
      aspectRatioRef.current = currentWidth / currentHeight;
    }
  };

  const handleToggleKeepAspectRatio = () => {
    const next = !keepAspectRatio;
    setKeepAspectRatio(next);
    if (next) {
      updateAspectRatioFromCurrentInputs();
      const w = parsedSize.width;
      const h = parsedSize.height;
      if (w && aspectRatioRef.current > 0) {
        if (lastEditedRef.current === 'width') {
          setNewHeight(String(Math.max(1, Math.round(w / aspectRatioRef.current))));
        } else if (h) {
          setNewWidth(String(Math.max(1, Math.round(h * aspectRatioRef.current))));
        }
      }
    }
  };

  const handleWidthChange = (value: string) => {
    setNewWidth(value);
    lastEditedRef.current = 'width';
    if (!keepAspectRatio) return;

    const w = parsePositiveInt(value);
    if (!w || aspectRatioRef.current <= 0) return;
    const h = Math.max(1, Math.round(w / aspectRatioRef.current));
    setNewHeight(String(h));
  };

  const handleHeightChange = (value: string) => {
    setNewHeight(value);
    lastEditedRef.current = 'height';
    if (!keepAspectRatio) return;

    const h = parsePositiveInt(value);
    if (!h || aspectRatioRef.current <= 0) return;
    const w = Math.max(1, Math.round(h * aspectRatioRef.current));
    setNewWidth(String(w));
  };

  const handleApply = () => {
    const w = parsedSize.width;
    const h = parsedSize.height;
    if (!w || !h) return;

    const options: ResizeCanvasOptions = {
      width: w,
      height: h,
      anchor,
      scaleContent,
      extensionColor: resolveExtensionColor(extensionPreset, backgroundColor),
      resampleMode,
    };
    onApply(options);
  };

  const { backdropProps, dialogProps } = useModalDialog({
    isOpen,
    onClose,
    onSubmit: canApply ? handleApply : undefined,
    initialFocusRef: widthInputRef,
    dialogRef,
  });

  if (!isOpen) return null;

  const anchors: ResizeCanvasOptions['anchor'][] = [
    'top-left',
    'top',
    'top-right',
    'left',
    'center',
    'right',
    'bottom-left',
    'bottom',
    'bottom-right',
  ];

  return (
    <div className="canvas-size-overlay" role="presentation" {...backdropProps}>
      <div
        ref={dialogRef}
        className="canvas-size-panel mica-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="canvas-size-dialog-title"
        {...dialogProps}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mica-panel-header canvas-size-header">
          <h2 id="canvas-size-dialog-title">{t('canvasSize.title')}</h2>
          <button
            type="button"
            className="canvas-size-close-btn"
            onClick={onClose}
            title={t('common.close')}
            aria-label={t('common.close')}
          >
            <X size={18} />
          </button>
        </div>

        <div className="canvas-size-body">
          <div className="canvas-size-field">
            <label>{t('canvasSize.current')}</label>
            <div className="canvas-size-current">
              {currentWidth} × {currentHeight} px
            </div>
          </div>

          <div className="canvas-size-row">
            <div className="canvas-size-field">
              <label>{t('canvasSize.width')}</label>
              <input
                ref={widthInputRef}
                type="number"
                min={1}
                step={1}
                value={newWidth}
                onChange={(e) => handleWidthChange(e.target.value)}
              />
            </div>

            <button
              className={`canvas-size-link-btn ${keepAspectRatio ? 'active' : ''}`}
              onClick={handleToggleKeepAspectRatio}
              title={
                keepAspectRatio
                  ? t('canvasSize.keepAspectRatioOn')
                  : t('canvasSize.keepAspectRatioOff')
              }
            >
              {keepAspectRatio ? <Link2 size={16} /> : <Unlink2 size={16} />}
            </button>

            <div className="canvas-size-field">
              <label>{t('canvasSize.height')}</label>
              <input
                type="number"
                min={1}
                step={1}
                value={newHeight}
                onChange={(e) => handleHeightChange(e.target.value)}
              />
            </div>
          </div>

          <div className="canvas-size-row">
            <div className="canvas-size-field">
              <label>{t('canvasSize.mode')}</label>
              <div className="canvas-size-mode">
                <button
                  className={!scaleContent ? 'active' : ''}
                  onClick={() => setScaleContent(false)}
                  type="button"
                  title={t('canvasSize.cropExtend')}
                >
                  {t('canvasSize.cropExtend')}
                </button>
                <button
                  className={scaleContent ? 'active' : ''}
                  onClick={() => setScaleContent(true)}
                  type="button"
                  title={t('canvasSize.scaleContent')}
                >
                  {t('canvasSize.scaleContent')}
                </button>
              </div>
            </div>
          </div>

          {!scaleContent ? (
            <>
              <div className="canvas-size-section">
                <div className="canvas-size-section-title">{t('canvasSize.anchor')}</div>
                <div className="canvas-size-anchor-grid">
                  {anchors.map((a) => {
                    const anchorLabel = t(getAnchorTitleKey(a));
                    return (
                      <button
                        key={a}
                        type="button"
                        className={`canvas-size-anchor-btn ${a === anchor ? 'selected' : ''}`}
                        onClick={() => setAnchor(a)}
                        title={anchorLabel}
                        aria-label={anchorLabel}
                      >
                        {getAnchorLabel(a)}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="canvas-size-row">
                <div className="canvas-size-field">
                  <label>{t('canvasSize.extensionFill')}</label>
                  <select
                    className="canvas-size-select"
                    value={extensionPreset}
                    onChange={(e) => setExtensionPreset(e.target.value as ExtensionPreset)}
                  >
                    <option value="transparent">{t('canvasSize.background.transparent')}</option>
                    <option value="white">{t('canvasSize.background.white')}</option>
                    <option value="black">{t('canvasSize.background.black')}</option>
                    <option value="current-bg">
                      {t('canvasSize.background.currentBackground')}
                    </option>
                  </select>
                </div>
              </div>
            </>
          ) : (
            <div className="canvas-size-row">
              <div className="canvas-size-field">
                <label>{t('canvasSize.resample')}</label>
                <select
                  className="canvas-size-select"
                  value={resampleMode}
                  onChange={(e) =>
                    setResampleMode(e.target.value as ResizeCanvasOptions['resampleMode'])
                  }
                >
                  <option value="nearest">{t('canvasSize.resampleNearest')}</option>
                  <option value="bilinear">{t('canvasSize.resampleBilinear')}</option>
                  <option value="bicubic">{t('canvasSize.resampleBicubic')}</option>
                </select>
              </div>
            </div>
          )}

          {!canApply && (
            <div className="canvas-size-validation" role="alert">
              {t('canvasSize.validation.invalidSize')}
            </div>
          )}

          <div className="canvas-size-actions">
            <button className="canvas-size-btn" onClick={onClose} type="button">
              {t('common.cancel')}
            </button>
            <button
              className="canvas-size-btn primary"
              onClick={handleApply}
              disabled={!canApply}
              type="button"
            >
              {t('common.apply')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
