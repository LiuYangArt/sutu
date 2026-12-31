import type { Layer } from '@/stores/document';

// Restore the previous mounted canvas when a temporary surface is disposed.
function slot<T>() {
  const mounts = new Map<symbol, T>();
  return {
    get: (): T | undefined => Array.from(mounts.values())[mounts.size - 1],
    register(action: T) {
      const key = Symbol();
      mounts.set(key, action);
      return () => {
        mounts.delete(key);
      };
    },
  };
}
export const alphaSelection = slot<(id: string) => Promise<'applied' | 'empty' | 'stale'>>();
export const featherDialog = slot<() => void>();
export const transformDialog = slot<() => boolean | Promise<boolean>>();
export const beforeSwitch = slot<(id: string) => Promise<boolean>>();
export const blendPreview = slot<{
  preview?: (ids: string[], mode: Layer['blendMode']) => number;
  clear?: () => number;
}>();
export const copyImage = slot<() => void | Promise<void>>();
export const contextMenu = slot<(x: number, y: number) => void>();
export const quickColor = slot<(x: number, y: number) => void>();
export const lastColor = slot<() => void>();
