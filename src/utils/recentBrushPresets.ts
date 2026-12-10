import { appHyphenStorageKey } from '@/constants/appMeta';

const RECENT_BRUSH_STORAGE_KEY = appHyphenStorageKey('recent-brush-presets-v1');
const MAX_RECENT_BRUSHES = 8;

type Listener = () => void;
const listeners = new Set<Listener>();

function readFromStorage(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(RECENT_BRUSH_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .slice(0, MAX_RECENT_BRUSHES);
  } catch {
    return [];
  }
}

function writeToStorage(ids: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(RECENT_BRUSH_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // Ignore storage quota errors.
  }
}

let cachedRecentIds: string[] | null = null;

export function getRecentBrushPresetIds(): string[] {
  if (cachedRecentIds === null) {
    cachedRecentIds = readFromStorage();
  }
  return cachedRecentIds;
}

export function recordRecentBrushPresetId(presetId: string): string[] {
  const trimmed = presetId.trim();
  if (!trimmed) return getRecentBrushPresetIds();
  const current = getRecentBrushPresetIds();
  const next = [trimmed, ...current.filter((id) => id !== trimmed)].slice(0, MAX_RECENT_BRUSHES);
  cachedRecentIds = next;
  writeToStorage(next);
  listeners.forEach((listener) => listener());
  return next;
}

export function subscribeRecentBrushPresetIds(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
