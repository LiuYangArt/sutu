import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Palette,
  Tablet,
  Brush,
  Settings2,
  Keyboard,
  ChevronsLeftRightEllipsis,
  Info,
} from 'lucide-react';
import {
  useSettingsStore,
  ACCENT_COLORS,
  PANEL_BG_COLORS,
  CANVAS_BG_COLORS,
  AccentColorId,
  PanelBgColorId,
  CanvasBgColorId,
  RenderMode,
  GPURenderScaleMode,
} from '@/stores/settings';
import { useI18n } from '@/i18n';
import { applyLanguageSelection } from '@/i18n/startup';
import { useStableScrollbarDrag } from '@/hooks/useStableScrollbarDrag';
import { ShortcutKeysSettings } from './ShortcutKeysSettings';
import { BridgeSettings } from './BridgeSettings';
import { AboutSettings } from './AboutSettings';
import { TabletSettings } from './SettingsPanelTabletSettings';
import { SettingsNumberInputRow } from './SettingsNumberInputRow';
import './SettingsPanel.css';

// Tab configuration
interface TabConfig {
  id: string;
  labelKey: string;
  icon: React.ReactNode;
}

interface SettingsSidebarProps {
  tabs: TabConfig[];
  activeTabId: string;
  onTabSelect: (id: string) => void;
}

interface ColorSwatchProps {
  color: string;
  isSelected: boolean;
  onClick: () => void;
}

const TABS: TabConfig[] = [
  { id: 'appearance', labelKey: 'settings.tab.appearance', icon: <Palette size={16} /> },
  { id: 'general', labelKey: 'settings.tab.general', icon: <Settings2 size={16} /> },
  { id: 'shortcutKeys', labelKey: 'settings.tab.shortcutKeys', icon: <Keyboard size={16} /> },
  { id: 'brush', labelKey: 'settings.tab.brush', icon: <Brush size={16} /> },
  { id: 'tablet', labelKey: 'settings.tab.tablet', icon: <Tablet size={16} /> },
  {
    id: 'blenderBridge',
    labelKey: 'settings.tab.blenderBridge',
    icon: <ChevronsLeftRightEllipsis size={16} />,
  },
  { id: 'about', labelKey: 'settings.tab.about', icon: <Info size={16} /> },
];
const FALLBACK_SCROLLBAR_HIT_WIDTH = 18;
const FALLBACK_SCROLLBAR_HIT_HEIGHT = 18;
const SETTINGS_SCROLL_DRAG_BLOCK_SELECTOR =
  'button, input, textarea, select, option, a, [role="button"], .toggle-switch, .settings-select, .settings-number-input, [data-pointer-drag-interactive="true"]';

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

interface SettingsScrollDragState {
  mode: 'content' | 'scrollbar';
  container: HTMLDivElement;
  pointerId: number;
  startY: number;
  startScrollTop: number;
  scrollScaleY: number;
}

function parsePixels(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parsePositiveIntegerInput(value: string): number | null {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return null;
  }
  return Math.max(1, parsed);
}

function isPointerOnElementScrollbar(
  element: HTMLElement,
  clientX: number,
  clientY: number
): boolean {
  const rect = element.getBoundingClientRect();
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) {
    return false;
  }

  const hasVerticalOverflow = element.scrollHeight > element.clientHeight;
  const hasHorizontalOverflow = element.scrollWidth > element.clientWidth;
  if (!hasVerticalOverflow && !hasHorizontalOverflow) return false;

  const style = window.getComputedStyle(element);
  const borderLeft = parsePixels(style.borderLeftWidth);
  const borderRight = parsePixels(style.borderRightWidth);
  const borderTop = parsePixels(style.borderTopWidth);
  const borderBottom = parsePixels(style.borderBottomWidth);

  const scrollbarWidth = Math.max(
    0,
    element.offsetWidth - element.clientWidth - borderLeft - borderRight
  );
  const verticalScrollbarHitWidth =
    hasVerticalOverflow && scrollbarWidth <= 0 ? FALLBACK_SCROLLBAR_HIT_WIDTH : scrollbarWidth;
  if (hasVerticalOverflow && verticalScrollbarHitWidth > 0) {
    const scrollbarLeft = rect.right - borderRight - verticalScrollbarHitWidth;
    const scrollbarRight = rect.right - borderRight;
    if (clientX >= scrollbarLeft && clientX <= scrollbarRight) {
      return true;
    }
  }

  const scrollbarHeight = Math.max(
    0,
    element.offsetHeight - element.clientHeight - borderTop - borderBottom
  );
  const horizontalScrollbarHitHeight =
    hasHorizontalOverflow && scrollbarHeight <= 0 ? FALLBACK_SCROLLBAR_HIT_HEIGHT : scrollbarHeight;
  if (hasHorizontalOverflow && horizontalScrollbarHitHeight > 0) {
    const scrollbarTop = rect.bottom - borderBottom - horizontalScrollbarHitHeight;
    const scrollbarBottom = rect.bottom - borderBottom;
    if (clientY >= scrollbarTop && clientY <= scrollbarBottom) {
      return true;
    }
  }

  return false;
}

function isSettingsScrollDragBlockedTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return !!target.closest(SETTINGS_SCROLL_DRAG_BLOCK_SELECTOR);
}

function getVerticalScrollDragScale(element: HTMLElement): number {
  const scrollRange = element.scrollHeight - element.clientHeight;
  if (scrollRange <= 0) return 1;

  const trackSize = element.clientHeight;
  if (trackSize <= 0) return 1;

  // Approximate thumb size to map pointer travel to scrollTop.
  const estimatedThumbSize = Math.max(24, (trackSize * trackSize) / element.scrollHeight);
  const thumbTravelRange = Math.max(1, trackSize - estimatedThumbSize);
  return scrollRange / thumbTravelRange;
}

function releasePointerCaptureSafely(container: HTMLDivElement, pointerId: number): void {
  try {
    container.releasePointerCapture(pointerId);
  } catch {
    // Ignore invalid release attempts on edge cases.
  }
}

// Sidebar component
function SettingsSidebar({ tabs, activeTabId, onTabSelect }: SettingsSidebarProps) {
  const { t } = useI18n();
  const sidebarScroll = useStableScrollbarDrag<HTMLDivElement>();
  return (
    <div className="settings-sidebar" ref={sidebarScroll.containerRef} {...sidebarScroll.events}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          className={`settings-sidebar-item ${activeTabId === tab.id ? 'active' : ''}`}
          onClick={() => onTabSelect(tab.id)}
        >
          {tab.icon}
          <span>{t(tab.labelKey)}</span>
        </button>
      ))}
    </div>
  );
}

// Color swatch component
function ColorSwatch({ color, isSelected, onClick }: ColorSwatchProps) {
  return (
    <button
      className={`settings-color-swatch ${isSelected ? 'selected' : ''}`}
      style={{ backgroundColor: color }}
      onClick={onClick}
    >
      {isSelected && <span className="check-mark">✓</span>}
    </button>
  );
}

// Appearance settings tab
function AppearanceSettings() {
  const { appearance, setAccentColor, setPanelBgColor, setCanvasBgColor, setEnableBlur } =
    useSettingsStore();
  const { t } = useI18n();

  return (
    <div className="settings-content">
      <h3 className="settings-section-title">{t('settings.tab.appearance')}</h3>

      {/* Accent Color */}
      <div className="settings-section">
        <label className="settings-label">{t('settings.appearance.accentColor')}</label>
        <div className="color-grid">
          {ACCENT_COLORS.map((color) => (
            <ColorSwatch
              key={color.id}
              color={color.value}
              isSelected={appearance.accentColor === color.id}
              onClick={() => setAccentColor(color.id as AccentColorId)}
            />
          ))}
        </div>
      </div>

      {/* Panel Background */}
      <div className="settings-section">
        <label className="settings-label">{t('settings.appearance.panelBackground')}</label>
        <div className="color-grid">
          {PANEL_BG_COLORS.map((color) => (
            <ColorSwatch
              key={color.id}
              color={color.solid}
              isSelected={appearance.panelBgColor === color.id}
              onClick={() => setPanelBgColor(color.id as PanelBgColorId)}
            />
          ))}
        </div>
      </div>

      {/* Canvas Background */}
      <div className="settings-section">
        <label className="settings-label">{t('settings.appearance.canvasBackground')}</label>
        <div className="color-grid">
          {CANVAS_BG_COLORS.map((color) => (
            <ColorSwatch
              key={color.id}
              color={color.value}
              isSelected={appearance.canvasBgColor === color.id}
              onClick={() => setCanvasBgColor(color.id as CanvasBgColorId)}
            />
          ))}
        </div>
      </div>

      {/* Blur Effect Toggle */}
      <div className="settings-section">
        <label className="settings-label">{t('settings.appearance.blurEffect')}</label>
        <div className="settings-row">
          <span className="settings-description">{t('settings.appearance.blurEffectDesc')}</span>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={appearance.enableBlur}
              onChange={(e) => setEnableBlur(e.target.checked)}
            />
            <span className="toggle-slider" />
          </label>
        </div>
      </div>
    </div>
  );
}

function GeneralSettings() {
  const general = useSettingsStore((s) => s.general);
  const setAutosaveIntervalMinutes = useSettingsStore((s) => s.setAutosaveIntervalMinutes);
  const setDesktopWorkspaceCheckpointLimit = useSettingsStore(
    (s) => s.setDesktopWorkspaceCheckpointLimit
  );
  const setEnableSutuInternalCheckpoints = useSettingsStore(
    (s) => s.setEnableSutuInternalCheckpoints
  );
  const setEnableContinuousWebDraftAutosave = useSettingsStore(
    (s) => s.setEnableContinuousWebDraftAutosave
  );
  const setWebDraftAutosaveIntervalSeconds = useSettingsStore(
    (s) => s.setWebDraftAutosaveIntervalSeconds
  );
  const setOpenLastFileOnStartup = useSettingsStore((s) => s.setOpenLastFileOnStartup);
  const { t, availableLocales } = useI18n();
  const isWebRuntime = !isTauriRuntime();
  const [intervalInput, setIntervalInput] = useState(String(general.autosaveIntervalMinutes));
  const [desktopCheckpointLimitInput, setDesktopCheckpointLimitInput] = useState(
    String(general.desktopWorkspaceCheckpointLimit)
  );
  const [webDraftIntervalInput, setWebDraftIntervalInput] = useState(
    String(general.webDraftAutosaveIntervalSeconds)
  );
  const startupHintKey = isWebRuntime
    ? 'settings.general.openLastFileOnStartupWebDesc'
    : 'settings.general.openLastFileOnStartupDesktopDesc';

  useEffect(() => {
    setIntervalInput(String(general.autosaveIntervalMinutes));
  }, [general.autosaveIntervalMinutes]);

  useEffect(() => {
    setDesktopCheckpointLimitInput(String(general.desktopWorkspaceCheckpointLimit));
  }, [general.desktopWorkspaceCheckpointLimit]);

  useEffect(() => {
    setWebDraftIntervalInput(String(general.webDraftAutosaveIntervalSeconds));
  }, [general.webDraftAutosaveIntervalSeconds]);

  const commitInterval = () => {
    const parsed = parsePositiveIntegerInput(intervalInput);
    if (parsed === null) {
      setIntervalInput(String(general.autosaveIntervalMinutes));
      return;
    }
    setAutosaveIntervalMinutes(parsed);
    setIntervalInput(String(parsed));
  };

  const commitDesktopWorkspaceCheckpointLimit = () => {
    const parsed = parsePositiveIntegerInput(desktopCheckpointLimitInput);
    if (parsed === null) {
      setDesktopCheckpointLimitInput(String(general.desktopWorkspaceCheckpointLimit));
      return;
    }
    setDesktopWorkspaceCheckpointLimit(parsed);
    setDesktopCheckpointLimitInput(
      String(useSettingsStore.getState().general.desktopWorkspaceCheckpointLimit)
    );
  };

  const commitWebDraftInterval = () => {
    const parsed = parsePositiveIntegerInput(webDraftIntervalInput);
    if (parsed === null) {
      setWebDraftIntervalInput(String(general.webDraftAutosaveIntervalSeconds));
      return;
    }
    setWebDraftAutosaveIntervalSeconds(parsed);
    setWebDraftIntervalInput(String(parsed));
  };

  return (
    <div className="settings-content">
      <h3 className="settings-section-title">{t('settings.tab.general')}</h3>

      <div className="settings-section">
        <label className="settings-label">{t('settings.general.language')}</label>
        <div className="settings-row">
          <span className="settings-description">{t('settings.general.languageDesc')}</span>
          <select
            className="settings-select"
            value={general.language}
            onChange={(e) => {
              applyLanguageSelection(e.target.value);
            }}
            aria-label={t('settings.general.language')}
          >
            {availableLocales.map((locale) => (
              <option key={locale.code} value={locale.code}>
                {locale.displayName} ({locale.nativeName})
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('settings.general.autoSave')}</label>
        {!isWebRuntime ? (
          <>
            <SettingsNumberInputRow
              description={t('settings.general.autoSaveDesc')}
              min={1}
              onCommit={commitInterval}
              onValueChange={setIntervalInput}
              value={intervalInput}
            />
            <SettingsNumberInputRow
              ariaLabel={t('settings.general.desktopWorkspaceCheckpointLimit')}
              description={t('settings.general.desktopWorkspaceCheckpointLimitDesc')}
              max={10}
              min={1}
              onCommit={commitDesktopWorkspaceCheckpointLimit}
              onValueChange={setDesktopCheckpointLimitInput}
              value={desktopCheckpointLimitInput}
            />
            <div className="settings-row">
              <span className="settings-description">
                {t('settings.general.enableSutuInternalCheckpoints')}
              </span>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  aria-label={t('settings.general.enableSutuInternalCheckpoints')}
                  checked={general.enableSutuInternalCheckpoints}
                  onChange={(e) => setEnableSutuInternalCheckpoints(e.target.checked)}
                />
                <span className="toggle-slider" />
              </label>
            </div>
            <div className="settings-row">
              <span className="settings-description">
                {t('settings.general.enableSutuInternalCheckpointsDesc')}
              </span>
            </div>
          </>
        ) : null}
        {isWebRuntime ? (
          <>
            <div className="settings-row">
              <span className="settings-description">
                {t('settings.general.continuousWebDraftAutosave')}
              </span>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  aria-label={t('settings.general.continuousWebDraftAutosave')}
                  checked={general.enableContinuousWebDraftAutosave}
                  onChange={(e) => setEnableContinuousWebDraftAutosave(e.target.checked)}
                />
                <span className="toggle-slider" />
              </label>
            </div>
            <div className="settings-row">
              <span className="settings-description">
                {t('settings.general.continuousWebDraftAutosaveDesc')}
              </span>
            </div>
            <SettingsNumberInputRow
              ariaLabel={t('settings.general.webDraftAutosaveIntervalSeconds')}
              description={t('settings.general.webDraftAutosaveIntervalSecondsDesc')}
              min={1}
              onCommit={commitWebDraftInterval}
              onValueChange={setWebDraftIntervalInput}
              value={webDraftIntervalInput}
            />
          </>
        ) : null}
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('settings.general.startup')}</label>
        <div className="settings-row">
          <span className="settings-description">
            {t('settings.general.openLastFileOnStartup')}
          </span>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={general.openLastFileOnStartup}
              onChange={(e) => setOpenLastFileOnStartup(e.target.checked)}
            />
            <span className="toggle-slider" />
          </label>
        </div>
        <div className="settings-row">
          <span className="settings-description">{t(startupHintKey)}</span>
        </div>
      </div>
    </div>
  );
}

// Brush settings tab (Renderer settings)
const RENDER_MODES: { id: RenderMode; labelKey: string; descriptionKey: string }[] = [
  {
    id: 'gpu',
    labelKey: 'settings.brush.renderer.mode.gpu.label',
    descriptionKey: 'settings.brush.renderer.mode.gpu.description',
  },
  {
    id: 'cpu',
    labelKey: 'settings.brush.renderer.mode.cpu.label',
    descriptionKey: 'settings.brush.renderer.mode.cpu.description',
  },
];

const GPU_RENDER_SCALE_MODES: {
  id: GPURenderScaleMode;
  labelKey: string;
  descriptionKey: string;
}[] = [
  {
    id: 'off',
    labelKey: 'settings.brush.renderer.downsample.off.label',
    descriptionKey: 'settings.brush.renderer.downsample.off.description',
  },
  {
    id: 'auto',
    labelKey: 'settings.brush.renderer.downsample.auto.label',
    descriptionKey: 'settings.brush.renderer.downsample.auto.description',
  },
];

function BrushSettings() {
  const isDevBuild = import.meta.env.DEV || import.meta.env.MODE === 'test';
  const brush = useSettingsStore((s) => s.brush);
  const setRenderMode = useSettingsStore((s) => s.setRenderMode);
  const setGpuRenderScaleMode = useSettingsStore((s) => s.setGpuRenderScaleMode);
  const setForceDomCursorDebug = useSettingsStore((s) => s.setForceDomCursorDebug);
  const setCursorLodPathLenLimit = useSettingsStore((s) => s.setCursorLodPathLenLimit);
  const resetCursorLodDebugDefaults = useSettingsStore((s) => s.resetCursorLodDebugDefaults);
  const setSplineHoldToEditDurationSec = useSettingsStore((s) => s.setSplineHoldToEditDurationSec);
  const { t } = useI18n();
  const {
    renderMode,
    gpuRenderScaleMode,
    forceDomCursorDebug,
    cursorLodDebug,
    splineHoldToEditDurationSec,
  } = brush;
  const forceDomCursorDebugDescription = t('settings.brush.cursor.forceDomDebug.description');
  const [lod0Input, setLod0Input] = useState(String(cursorLodDebug.lod0PathLenSoftLimit));
  const [lod1Input, setLod1Input] = useState(String(cursorLodDebug.lod1PathLenLimit));
  const [lod2Input, setLod2Input] = useState(String(cursorLodDebug.lod2PathLenLimit));
  const [splineHoldDurationInput, setSplineHoldDurationInput] = useState(
    String(splineHoldToEditDurationSec)
  );

  useEffect(() => {
    setLod0Input(String(cursorLodDebug.lod0PathLenSoftLimit));
    setLod1Input(String(cursorLodDebug.lod1PathLenLimit));
    setLod2Input(String(cursorLodDebug.lod2PathLenLimit));
  }, [
    cursorLodDebug.lod0PathLenSoftLimit,
    cursorLodDebug.lod1PathLenLimit,
    cursorLodDebug.lod2PathLenLimit,
  ]);

  useEffect(() => {
    setSplineHoldDurationInput(String(splineHoldToEditDurationSec));
  }, [splineHoldToEditDurationSec]);

  const commitCursorLodLimit = (
    key: 'lod0PathLenSoftLimit' | 'lod1PathLenLimit' | 'lod2PathLenLimit',
    inputValue: string,
    setInput: (value: string) => void
  ) => {
    const parsed = Number.parseInt(inputValue, 10);
    if (!Number.isFinite(parsed)) {
      setInput(String(cursorLodDebug[key]));
      return;
    }
    setCursorLodPathLenLimit(key, parsed);
    const normalized = useSettingsStore.getState().brush.cursorLodDebug[key];
    setInput(String(normalized));
  };

  const commitSplineHoldDuration = () => {
    const parsed = Number.parseFloat(splineHoldDurationInput);
    if (!Number.isFinite(parsed)) {
      setSplineHoldDurationInput(String(splineHoldToEditDurationSec));
      return;
    }
    setSplineHoldToEditDurationSec(parsed);
    const normalized = useSettingsStore.getState().brush.splineHoldToEditDurationSec;
    setSplineHoldDurationInput(String(normalized));
  };

  const activeRenderModeLabel = t(
    RENDER_MODES.find((m) => m.id === renderMode)?.labelKey ??
      'settings.brush.renderer.mode.gpu.label'
  );

  return (
    <div className="settings-content">
      <h3 className="settings-section-title">{t('settings.tab.brush')}</h3>

      <div className="settings-section">
        <div className="settings-row">
          <span title={t('settings.brush.splineHoldToEditDuration.description')}>
            {t('settings.brush.splineHoldToEditDuration.label')}
          </span>
          <input
            type="number"
            min={0.1}
            max={2}
            step={0.1}
            className="settings-number-input"
            value={splineHoldDurationInput}
            onChange={(e) => setSplineHoldDurationInput(e.target.value)}
            onBlur={commitSplineHoldDuration}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                commitSplineHoldDuration();
              }
            }}
          />
        </div>
      </div>

      {/* Advanced Renderer Settings (Progressive Disclosure) */}
      <details className="settings-advanced-disclosure">
        <summary className="settings-advanced-summary">
          {t('settings.brush.advancedRenderer', { mode: activeRenderModeLabel })}
        </summary>

        <div className="settings-section">
          <label className="settings-label">{t('settings.brush.renderer.title')}</label>

          <div className="settings-row">
            <span>{t('settings.brush.renderer.mode')}</span>
            <select
              className="settings-select"
              value={renderMode}
              onChange={(e) => setRenderMode(e.target.value as RenderMode)}
              title={t(
                RENDER_MODES.find((m) => m.id === renderMode)?.descriptionKey ??
                  'settings.brush.renderer.mode.gpu.description'
              )}
            >
              {RENDER_MODES.map((mode) => (
                <option key={mode.id} value={mode.id}>
                  {t(mode.labelKey)}
                </option>
              ))}
            </select>
          </div>

          {renderMode === 'gpu' && (
            <div className="settings-row">
              <span>{t('settings.brush.renderer.downsample')}</span>
              <select
                className="settings-select"
                value={gpuRenderScaleMode}
                onChange={(e) => setGpuRenderScaleMode(e.target.value as GPURenderScaleMode)}
                title={t(
                  GPU_RENDER_SCALE_MODES.find((m) => m.id === gpuRenderScaleMode)?.descriptionKey ??
                    'settings.brush.renderer.downsample.off.description'
                )}
              >
                {GPU_RENDER_SCALE_MODES.map((mode) => (
                  <option key={mode.id} value={mode.id}>
                    {t(mode.labelKey)}
                  </option>
                ))}
              </select>
            </div>
          )}

          {isDevBuild && (
            <div className="settings-row">
              <span title={forceDomCursorDebugDescription}>
                {t('settings.brush.cursor.forceDomDebug.label')}
              </span>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={forceDomCursorDebug}
                  onChange={(e) => setForceDomCursorDebug(e.target.checked)}
                />
                <span className="toggle-slider" />
              </label>
            </div>
          )}
        </div>
      </details>

      {isDevBuild && (
        <div className="settings-section">
          <label className="settings-label">{t('settings.brush.cursor.lodDebug.title')}</label>
          <div className="settings-row">
            <span className="settings-description">
              {t('settings.brush.cursor.lodDebug.description')}
            </span>
          </div>
          <div className="settings-row">
            <span>{t('settings.brush.cursor.lodDebug.lod0PathLenSoftLimit')}</span>
            <input
              type="number"
              min={1}
              step={1}
              className="settings-number-input"
              value={lod0Input}
              onChange={(e) => setLod0Input(e.target.value)}
              onBlur={() => commitCursorLodLimit('lod0PathLenSoftLimit', lod0Input, setLod0Input)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  commitCursorLodLimit('lod0PathLenSoftLimit', lod0Input, setLod0Input);
                }
              }}
            />
          </div>
          <div className="settings-row">
            <span>{t('settings.brush.cursor.lodDebug.lod1PathLenLimit')}</span>
            <input
              type="number"
              min={1}
              step={1}
              className="settings-number-input"
              value={lod1Input}
              onChange={(e) => setLod1Input(e.target.value)}
              onBlur={() => commitCursorLodLimit('lod1PathLenLimit', lod1Input, setLod1Input)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  commitCursorLodLimit('lod1PathLenLimit', lod1Input, setLod1Input);
                }
              }}
            />
          </div>
          <div className="settings-row">
            <span>{t('settings.brush.cursor.lodDebug.lod2PathLenLimit')}</span>
            <input
              type="number"
              min={1}
              step={1}
              className="settings-number-input"
              value={lod2Input}
              onChange={(e) => setLod2Input(e.target.value)}
              onBlur={() => commitCursorLodLimit('lod2PathLenLimit', lod2Input, setLod2Input)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  commitCursorLodLimit('lod2PathLenLimit', lod2Input, setLod2Input);
                }
              }}
            />
          </div>
          <div className="settings-actions">
            <button className="settings-btn" onClick={resetCursorLodDebugDefaults}>
              {t('settings.brush.cursor.lodDebug.resetDefaults')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Main Settings Panel
export function SettingsPanel() {
  const { activeTab, setActiveTab } = useSettingsStore();
  const scrollDragRef = useRef<SettingsScrollDragState | null>(null);

  const clearScrollDragSession = useCallback((pointerId?: number): boolean => {
    const drag = scrollDragRef.current;
    if (!drag) return false;
    if (typeof pointerId === 'number' && drag.pointerId !== pointerId) return false;
    releasePointerCaptureSafely(drag.container, drag.pointerId);
    scrollDragRef.current = null;
    return true;
  }, []);

  useEffect(() => {
    const handleWindowPointerMove = (event: PointerEvent): void => {
      const drag = scrollDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      if (drag.mode !== 'scrollbar') return;
      const deltaY = event.clientY - drag.startY;
      drag.container.scrollTop = drag.startScrollTop + deltaY * drag.scrollScaleY;
      event.preventDefault();
    };

    const handleWindowPointerUp = (event: PointerEvent): void => {
      clearScrollDragSession(event.pointerId);
    };

    const handleWindowPointerCancel = (event: PointerEvent): void => {
      clearScrollDragSession(event.pointerId);
    };

    const handleWindowBlur = (): void => {
      clearScrollDragSession();
    };

    const handleWindowPointerRawUpdate = (event: Event): void => {
      handleWindowPointerMove(event as PointerEvent);
    };

    window.addEventListener('pointermove', handleWindowPointerMove, { capture: true });
    window.addEventListener('pointerrawupdate', handleWindowPointerRawUpdate, { capture: true });
    window.addEventListener('pointerup', handleWindowPointerUp, { capture: true });
    window.addEventListener('pointercancel', handleWindowPointerCancel, { capture: true });
    window.addEventListener('blur', handleWindowBlur);

    return () => {
      clearScrollDragSession();
      window.removeEventListener('pointermove', handleWindowPointerMove, { capture: true });
      window.removeEventListener('pointerrawupdate', handleWindowPointerRawUpdate, {
        capture: true,
      });
      window.removeEventListener('pointerup', handleWindowPointerUp, { capture: true });
      window.removeEventListener('pointercancel', handleWindowPointerCancel, { capture: true });
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [clearScrollDragSession]);

  const handleSettingsMainPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const currentDrag = scrollDragRef.current;
    if (currentDrag && currentDrag.pointerId !== event.pointerId) {
      clearScrollDragSession();
    }

    if (event.button !== 0) return;
    if (isSettingsScrollDragBlockedTarget(event.target)) {
      clearScrollDragSession(event.pointerId);
      return;
    }
    const onScrollbar = isPointerOnElementScrollbar(
      event.currentTarget,
      event.clientX,
      event.clientY
    );
    // Some platforms report pen input as mouse on native scrollbars.
    // Keep scrollbar mode unrestricted by pointerType.
    if (!onScrollbar && event.pointerType !== 'pen' && event.pointerType !== 'touch') return;

    event.preventDefault();
    event.stopPropagation();

    scrollDragRef.current = {
      mode: onScrollbar ? 'scrollbar' : 'content',
      container: event.currentTarget,
      pointerId: event.pointerId,
      startY: event.clientY,
      startScrollTop: event.currentTarget.scrollTop,
      scrollScaleY: onScrollbar ? getVerticalScrollDragScale(event.currentTarget) : 1,
    };

    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore capture failures to avoid breaking scrolling.
    }
  };

  const handleSettingsMainPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = scrollDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.mode === 'scrollbar') {
      // Some pen implementations can temporarily report buttons=0 after leaving the scrollbar.
      // Keep the drag session alive until pointerup/pointercancel.
      event.preventDefault();
      const deltaY = event.clientY - drag.startY;
      event.currentTarget.scrollTop = drag.startScrollTop + deltaY * drag.scrollScaleY;
      return;
    }

    if (isPointerOnElementScrollbar(event.currentTarget, event.clientX, event.clientY)) {
      clearScrollDragSession(event.pointerId);
      return;
    }
    if ((event.buttons & 1) === 0) {
      clearScrollDragSession(event.pointerId);
      return;
    }

    event.preventDefault();
    const deltaY = event.clientY - drag.startY;
    event.currentTarget.scrollTop = drag.startScrollTop - deltaY;
  };

  const finishSettingsMainPointerDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    clearScrollDragSession(event.pointerId);
  };

  const handleSettingsMainLostPointerCapture = (event: React.PointerEvent<HTMLDivElement>) => {
    clearScrollDragSession(event.pointerId);
  };

  const renderContent = () => {
    switch (activeTab) {
      case 'appearance':
        return <AppearanceSettings />;
      case 'general':
        return <GeneralSettings />;
      case 'shortcutKeys':
        return <ShortcutKeysSettings />;
      case 'brush':
        return <BrushSettings />;
      case 'tablet':
        return <TabletSettings />;
      case 'blenderBridge':
        return <BridgeSettings />;
      case 'about':
        return <AboutSettings />;
      default:
        return <AppearanceSettings />;
    }
  };

  return (
    <div className="settings-panel-content">
      <div className="settings-body">
        <SettingsSidebar tabs={TABS} activeTabId={activeTab} onTabSelect={setActiveTab} />
        <div
          className="settings-main"
          onPointerDown={handleSettingsMainPointerDown}
          onPointerMove={handleSettingsMainPointerMove}
          onPointerUp={finishSettingsMainPointerDrag}
          onPointerCancel={finishSettingsMainPointerDrag}
          onLostPointerCapture={handleSettingsMainLostPointerCapture}
        >
          {renderContent()}
        </div>
      </div>
    </div>
  );
}
