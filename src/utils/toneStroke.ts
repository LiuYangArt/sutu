export type ToneTool = 'dodge' | 'burn';
export type ToneRange = 'shadows' | 'midtones' | 'highlights';

export interface ToneSettings {
  range: ToneRange;
  exposure: number;
  protectTones: boolean;
}

export function isToneTool(tool: unknown): tool is ToneTool {
  return tool === 'dodge' || tool === 'burn';
}

export function oppositeToneTool(tool: ToneTool): ToneTool {
  return tool === 'dodge' ? 'burn' : 'dodge';
}

export interface ToneStroke {
  range: ToneRange;
  protectTones: boolean;
  // Signed change of tonal odds. Positive lifts, negative darkens.
  gain: number;
}

export type StrokeCompositeMode = 'paint' | 'erase' | ToneStroke;

// Photoshop RGB/8, pressure off, exposure 50%, opaque stroke on #545454.
// Fit the gain once per stroke. The rest of each curve is an approximation.
const reference = {
  dodge: { highlights: 96, midtones: 106, shadows: 102 },
  burn: { highlights: 79, midtones: 62, shadows: 48 },
};

function weight(range: ToneRange, value: number): number {
  return range === 'highlights' ? value : range === 'shadows' ? 1 - value : 1;
}

export function createToneStroke(tool: ToneTool, settings: ToneSettings): ToneStroke {
  const { range, protectTones, exposure } = settings;
  const input = 84 / 255;
  const output = reference[tool][range] / 255;
  const divisor = tool === 'dodge' ? input * (1 - output) : (1 - input) * output;
  const gain = ((output - input) / divisor / weight(range, input)) * (exposure / 50);
  return { range, protectTones, gain };
}

// Mirror tone_rgb in tileComposite.wgsl. Work on straight, encoded RGB.
export function tonePixel(
  r: number,
  g: number,
  b: number,
  alpha: number,
  coverage: number,
  mode: ToneStroke
): { r: number; g: number; b: number; alpha: number } {
  if (!alpha || !coverage || !mode.gain) return { r, g, b, alpha };
  if (!mode.protectTones) {
    const adjust = (channel: number): number => {
      const v = channel / 255;
      const delta = mode.gain * weight(mode.range, v) * (mode.gain > 0 ? v : 1 - v);
      return channel + coverage * (Math.max(0, Math.min(255, channel + 255 * delta)) - channel);
    };
    return { r: adjust(r), g: adjust(g), b: adjust(b), alpha };
  }

  const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  const lift = mode.gain > 0;
  const k = Math.abs(mode.gain) * weight(mode.range, luma) * (lift ? luma : 1 - luma);
  const amount = (coverage * k) / (1 + k);
  const target = lift ? 255 : 0;
  return {
    r: r + amount * (target - r),
    g: g + amount * (target - g),
    b: b + amount * (target - b),
    alpha,
  };
}
