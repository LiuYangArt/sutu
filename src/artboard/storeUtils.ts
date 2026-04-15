import type { ArtboardDocumentV1, ArtboardItemV1 } from '@/artboard/types';
import type { ArtboardPersistTrigger } from '@/artboard/persistQueue';

export function getBoardScreenCenter(args: {
  workspaceSize: { width: number; height: number };
  currentBoard: ArtboardDocumentV1 | null;
}): { x: number; y: number } {
  const width = Math.max(1, args.workspaceSize.width || 1280);
  const height = Math.max(1, args.workspaceSize.height || 720);
  const viewport = args.currentBoard?.viewport ?? { scale: 1, offsetX: 0, offsetY: 0 };
  return {
    x: (width * 0.5 - viewport.offsetX) / viewport.scale,
    y: (height * 0.5 - viewport.offsetY) / viewport.scale,
  };
}

export function getSelectedArtboardItem(args: {
  currentBoard: ArtboardDocumentV1 | null;
  selectedItemId: string | null;
}): ArtboardItemV1 | null {
  if (!args.currentBoard || !args.selectedItemId) {
    return null;
  }
  return args.currentBoard.items.find((item) => item.id === args.selectedItemId) ?? null;
}

export function getNextCanvasName(board: ArtboardDocumentV1 | null): string {
  const count = board?.items.length ?? 0;
  return `Canvas ${count + 1}`;
}

export function shouldPromptForDesktopBoardSave(args: {
  saveAs: boolean;
  targetPath: string | null;
  isBoardTempPath: boolean;
  trigger: ArtboardPersistTrigger;
}): boolean {
  if (args.saveAs) return true;
  if (!args.targetPath) return true;
  return args.isBoardTempPath && args.trigger === 'explicit';
}
