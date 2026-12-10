import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, Hash, Plus, RotateCcw } from 'lucide-react';
import { SaturationSquare } from './SaturationSquare';
import { VerticalHueSlider } from './VerticalHueSlider';
import { useToolStore, RECENT_SWATCH_LIMIT } from '@/stores/tool';
import { useToastStore } from '@/stores/toast';
import { useI18n } from '@/i18n';
import { hexToHsva, hsvaToHex, normalizeHex } from '@/utils/colorUtils';
import './ColorPanel.css';

interface HsvaColor {
  h: number;
  s: number;
  v: number;
  a: number;
}
const CONTROL_ICON_SIZE = 12;

function isSameHsva(a: HsvaColor, b: HsvaColor): boolean {
  return a.h === b.h && a.s === b.s && a.v === b.v && a.a === b.a;
}

function isSameColorToken(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function toCanonicalHex(color: string): string {
  const raw = color.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(raw)) {
    return '#000000';
  }
  return `#${normalizeHex(raw).toUpperCase()}`;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  const clipboardApi = (
    navigator as Navigator & {
      clipboard?: { writeText?: (value: string) => Promise<void> };
    }
  ).clipboard;

  if (clipboardApi?.writeText) {
    try {
      await clipboardApi.writeText(text);
      return true;
    } catch {
      // Fallback below.
    }
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const copied = document.execCommand('copy');
    document.body.removeChild(textarea);
    return copied;
  } catch {
    return false;
  }
}

export function ColorPanel() {
  const { t } = useI18n();
  const {
    brushColor,
    backgroundColor,
    recentSwatches,
    setBrushColor,
    swapColors,
    resetColors,
    addRecentSwatch,
  } = useToolStore();
  const pushToast = useToastStore((s) => s.pushToast);

  // Use HSVA locally to control Saturation and Hue separately.
  const [hsva, setHsva] = useState<HsvaColor>(() => hexToHsva(brushColor));
  const [hexDraft, setHexDraft] = useState(() => toCanonicalHex(brushColor));
  const hsvaRef = useRef<HsvaColor>(hsva);
  const pendingPickerHexRef = useRef<string | null>(null);

  const syncLocalHsva = useCallback((nextHsva: HsvaColor) => {
    hsvaRef.current = nextHsva;
    setHsva((prev) => (isSameHsva(prev, nextHsva) ? prev : nextHsva));
  }, []);

  const commitPickerHsva = useCallback(
    (nextHsva: HsvaColor) => {
      syncLocalHsva(nextHsva);
      const hex = hsvaToHex(nextHsva);
      if (isSameColorToken(brushColor, hex)) return;
      pendingPickerHexRef.current = hex;
      setBrushColor(hex);
    },
    [brushColor, setBrushColor, syncLocalHsva]
  );

  useEffect(() => {
    const pendingHex = pendingPickerHexRef.current;
    if (pendingHex && isSameColorToken(pendingHex, brushColor)) {
      pendingPickerHexRef.current = null;
      return;
    }
    pendingPickerHexRef.current = null;

    const parsed = hexToHsva(brushColor);
    // For achromatic colors hue is undefined in hex; preserve current picker hue.
    const newHsva = parsed.s === 0 ? { ...parsed, h: hsvaRef.current.h } : parsed;
    syncLocalHsva(newHsva);
    setHexDraft(toCanonicalHex(brushColor));
  }, [brushColor, syncLocalHsva]);

  const commitHexDraft = useCallback(
    (rawValue: string) => {
      const cleaned = rawValue.trim().replace(/^#/, '');
      if (/^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(cleaned)) {
        const canonical = `#${normalizeHex(cleaned).toUpperCase()}`;
        setHexDraft(canonical);
        if (!isSameColorToken(brushColor, canonical)) {
          setBrushColor(canonical);
        }
        return;
      }
      setHexDraft(toCanonicalHex(brushColor));
    },
    [brushColor, setBrushColor]
  );

  const handleSaturationChange = useCallback(
    (newColor: HsvaColor) => {
      commitPickerHsva(newColor);
    },
    [commitPickerHsva]
  );

  const handleHueChange = useCallback(
    (newHue: number) => {
      commitPickerHsva({ ...hsvaRef.current, h: newHue });
    },
    [commitPickerHsva]
  );

  const handleCopyHex = useCallback(async () => {
    const hex = toCanonicalHex(brushColor);
    const copied = await copyTextToClipboard(hex);
    if (copied) {
      pushToast(t('colorPanel.toast.copied', { value: hex }), { variant: 'success' });
    } else {
      pushToast(t('colorPanel.toast.copyFailed'), { variant: 'error' });
    }
  }, [brushColor, pushToast, t]);

  const handleAddSwatch = useCallback(() => {
    addRecentSwatch(brushColor);
  }, [addRecentSwatch, brushColor]);

  return (
    <div className="color-panel">
      <div className="color-layout">
        <div className="color-control-column">
          <div className="main-swatches-card">
            <button
              type="button"
              className="main-color-swatch background"
              style={{ backgroundColor: backgroundColor }}
              onClick={swapColors}
              title={t('colorPanel.backgroundColor')}
              aria-label={t('colorPanel.backgroundColor')}
            />
            <button
              type="button"
              className="main-color-swatch foreground"
              style={{ backgroundColor: brushColor }}
              onClick={() => void handleCopyHex()}
              title={t('colorPanel.foregroundColor')}
              aria-label={t('colorPanel.foregroundColor')}
            />
          </div>

          <div className="control-button-grid">
            <button
              type="button"
              className="control-cell-btn color-action-btn"
              onClick={swapColors}
              title={t('colorPanel.swapColors')}
              aria-label={t('colorPanel.swapColors')}
            >
              <ArrowLeftRight size={CONTROL_ICON_SIZE} />
            </button>
            <button
              type="button"
              className="control-cell-btn color-action-btn"
              onClick={resetColors}
              title={t('colorPanel.resetColors')}
              aria-label={t('colorPanel.resetColors')}
            >
              <RotateCcw size={CONTROL_ICON_SIZE} />
            </button>
            <button
              type="button"
              className="control-cell-btn color-action-btn"
              onClick={() => void handleCopyHex()}
              title={t('colorPanel.copyHex')}
              aria-label={t('colorPanel.copyHex')}
            >
              <Hash size={CONTROL_ICON_SIZE} />
            </button>
            <button
              type="button"
              className="control-cell-btn color-action-btn"
              onClick={handleAddSwatch}
              title={t('colorPanel.addSwatch')}
              aria-label={t('colorPanel.addSwatch')}
            >
              <Plus size={CONTROL_ICON_SIZE} />
            </button>
          </div>

          <div className="swatch-grid" role="list" aria-label={t('colorPanel.recentSwatches')}>
            {Array.from({ length: RECENT_SWATCH_LIMIT }).map((_, index) => {
              const swatch = recentSwatches[index];
              if (!swatch) {
                return (
                  <button
                    key={`empty-${index}`}
                    type="button"
                    className="recent-swatch-slot empty"
                    data-testid="recent-swatch-slot"
                    aria-label={t('colorPanel.emptySwatchSlot', { index: index + 1 })}
                    disabled
                  />
                );
              }

              return (
                <button
                  key={swatch}
                  type="button"
                  className="recent-swatch-slot"
                  data-testid="recent-swatch-slot"
                  style={{ backgroundColor: swatch }}
                  aria-label={t('colorPanel.swatchLabel', { index: index + 1, color: swatch })}
                  title={swatch}
                  onClick={() => setBrushColor(swatch)}
                />
              );
            })}
          </div>
        </div>

        <div className="color-picker-wrapper">
          <div className="picker-area">
            <div className="saturation-wrapper">
              <SaturationSquare hsva={hsva} onChange={handleSaturationChange} />
            </div>
            <div className="hue-wrapper">
              <VerticalHueSlider hue={hsva.h} onChange={handleHueChange} />
            </div>
          </div>
          <div className="color-hex-row">
            <input
              type="text"
              className="color-hex-input"
              aria-label={t('colorPanel.hexInputLabel')}
              value={hexDraft}
              spellCheck={false}
              onChange={(event) => setHexDraft(event.target.value)}
              onBlur={() => commitHexDraft(hexDraft)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitHexDraft(hexDraft);
                  event.currentTarget.blur();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  setHexDraft(toCanonicalHex(brushColor));
                  event.currentTarget.blur();
                }
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
