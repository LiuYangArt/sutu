import type { Rect } from '@/utils/strokeBuffer';

export function clampStrokeAccumulatorDirtyRect(
  dirtyRect: Rect,
  width: number,
  height: number
): Rect {
  return {
    left: Math.max(0, dirtyRect.left),
    top: Math.max(0, dirtyRect.top),
    right: Math.min(width, dirtyRect.right),
    bottom: Math.min(height, dirtyRect.bottom),
  };
}

export async function prepareStrokeAccumulatorEnd(args: {
  isActive: () => boolean;
  hasFallbackRequest: () => boolean;
  isDeviceLost: () => boolean;
  onDeviceLost: () => void;
  flush: () => void;
  waitForSubmittedWork: () => Promise<void>;
  getCurrentPreviewPromise: () => Promise<void> | null;
  isPreviewReadbackEnabled: () => boolean;
  updatePreview: () => Promise<void>;
}): Promise<void> {
  if (!args.isActive()) {
    return;
  }
  if (args.hasFallbackRequest()) {
    return;
  }
  if (args.isDeviceLost()) {
    args.onDeviceLost();
    return;
  }

  args.flush();
  const previewReadbackEnabled = args.isPreviewReadbackEnabled();
  if (previewReadbackEnabled) {
    await args.waitForSubmittedWork();
  }

  const currentPreviewPromise = args.getCurrentPreviewPromise();
  if (currentPreviewPromise) {
    await currentPreviewPromise;
  }

  if (previewReadbackEnabled) {
    await args.updatePreview();
  }
}
