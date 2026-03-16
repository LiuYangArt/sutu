import {
  ACCENT_COLORS,
  CANVAS_BG_COLORS,
  PANEL_BG_COLORS,
  type AppearanceSettings,
} from './schema';

function adjustBrightness(hex: string, percent: number): string {
  const num = parseInt(hex.replace('#', ''), 16);
  const amt = Math.round(2.55 * percent);
  const r = Math.min(255, Math.max(0, (num >> 16) + amt));
  const g = Math.min(255, Math.max(0, ((num >> 8) & 0x00ff) + amt));
  const b = Math.min(255, Math.max(0, (num & 0x0000ff) + amt));
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

function hexToRgba(hex: string, alpha: number): string {
  const num = parseInt(hex.replace('#', ''), 16);
  const r = (num >> 16) & 0xff;
  const g = (num >> 8) & 0xff;
  const b = num & 0xff;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function applyAppearanceSettings(appearance: AppearanceSettings): void {
  const root = document.documentElement;
  const accent = ACCENT_COLORS.find((color) => color.id === appearance.accentColor);
  if (accent) {
    root.style.setProperty('--primary', accent.value);
    root.style.setProperty('--accent', accent.value);
    root.style.setProperty('--primary-hover', adjustBrightness(accent.value, 15));
    root.style.setProperty('--primary-active', adjustBrightness(accent.value, -15));
    root.style.setProperty('--primary-bg', hexToRgba(accent.value, 0.2));
    root.style.setProperty('--primary-border', hexToRgba(accent.value, 0.4));
  }

  const panelBg = PANEL_BG_COLORS.find((color) => color.id === appearance.panelBgColor);
  if (panelBg) {
    if (appearance.enableBlur) {
      root.style.setProperty('--mica-bg', panelBg.value);
      root.style.setProperty('--mica-blur', 'blur(20px) saturate(120%)');
    } else {
      root.style.setProperty('--mica-bg', panelBg.solid);
      root.style.setProperty('--mica-blur', 'none');
    }
    root.style.setProperty('--mica-bg-solid', panelBg.solid);
  }

  const canvasBg = CANVAS_BG_COLORS.find((color) => color.id === appearance.canvasBgColor);
  if (canvasBg) {
    root.style.setProperty('--app-bg', canvasBg.value);
  }
}
