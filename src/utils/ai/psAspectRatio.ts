export interface PsAspectRatioItem {
  id: string;
  width: number;
  height: number;
}

export const PS_ASPECT_RATIOS: PsAspectRatioItem[] = [
  { id: '1:1', width: 1, height: 1 },
  { id: '1:8', width: 1, height: 8 },
  { id: '1:4', width: 1, height: 4 },
  { id: '2:3', width: 2, height: 3 },
  { id: '3:2', width: 3, height: 2 },
  { id: '3:4', width: 3, height: 4 },
  { id: '4:3', width: 4, height: 3 },
  { id: '4:1', width: 4, height: 1 },
  { id: '4:5', width: 4, height: 5 },
  { id: '5:4', width: 5, height: 4 },
  { id: '8:1', width: 8, height: 1 },
  { id: '16:9', width: 16, height: 9 },
  { id: '9:16', width: 9, height: 16 },
  { id: '21:9', width: 21, height: 9 },
];

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  if (x === 0) return Math.max(y, 1);
  if (y === 0) return Math.max(x, 1);
  while (y !== 0) {
    const next = x % y;
    x = y;
    y = next;
  }
  return Math.max(x, 1);
}

export function simplifyAspectRatio(width: number, height: number): string {
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  const divisor = gcd(safeWidth, safeHeight);
  return `${Math.round(safeWidth / divisor)}:${Math.round(safeHeight / divisor)}`;
}

export function parseAspectRatio(value: string): PsAspectRatioItem | null {
  const normalized = value.trim();
  const match = normalized.match(/^(\d+):(\d+)$/);
  if (!match) return null;
  const width = Number.parseInt(match[1] ?? '', 10);
  const height = Number.parseInt(match[2] ?? '', 10);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const id = simplifyAspectRatio(width, height);
  const parsed = id.split(':');
  const normalizedWidth = Number.parseInt(parsed[0] ?? '', 10);
  const normalizedHeight = Number.parseInt(parsed[1] ?? '', 10);
  if (!Number.isFinite(normalizedWidth) || !Number.isFinite(normalizedHeight)) {
    return null;
  }
  return {
    id,
    width: normalizedWidth,
    height: normalizedHeight,
  };
}

export function findNearestPsAspectRatio(width: number, height: number): string {
  return findNearestPsAspectRatioItem(width, height).id;
}

export function findNearestPsAspectRatioItem(width: number, height: number): PsAspectRatioItem {
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  const target = safeWidth / safeHeight;

  let best = PS_ASPECT_RATIOS[0] ?? { id: '1:1', width: 1, height: 1 };
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const ratio of PS_ASPECT_RATIOS) {
    const current = ratio.width / ratio.height;
    const delta = Math.abs(current - target);
    if (delta < bestDelta) {
      best = ratio;
      bestDelta = delta;
    }
  }
  return best;
}
