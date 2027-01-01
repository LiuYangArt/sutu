import { afterEach } from 'vitest';
afterEach(resetCanvasMutationGuardForTests);
import {
  registerCanvasMutationGuard,
  resetCanvasMutationGuardForTests,
} from '@/stores/canvasMutationGuard';
import { describe, expect, it, vi } from 'vitest';
import { withAppNewDocumentAnchor, withAppResizeCanvasAnchor } from './appFloatingSelectionAnchors';
import type { ResizeCanvasOptions } from './stores/document';

const newDocument = {
  width: 320,
  height: 240,
  backgroundPreset: 'transparent' as const,
  presetId: 'custom',
  orientation: 'landscape' as const,
  documentKind: 'canvas' as const,
};

const resizeOptions: ResizeCanvasOptions = {
  width: 640,
  height: 480,
  anchor: 'center',
  scaleContent: false,
  extensionColor: 'transparent',
  resampleMode: 'nearest',
};

describe('app floating selection anchors', () => {
  it('anchors floating move before creating a new document', () => {
    const calls: string[] = [];
    const anchor = vi.fn((_reason: string) => calls.push('anchor'));
    registerCanvasMutationGuard((_, reason) => anchor(reason));
    const create = vi.fn(() => calls.push('create'));

    withAppNewDocumentAnchor(create)(newDocument);

    expect(anchor).toHaveBeenCalledWith('app-new-document');
    expect(create).toHaveBeenCalledWith(newDocument);
    expect(calls).toEqual(['anchor', 'create']);
  });

  it('anchors floating move before app-level canvas resize', () => {
    const calls: string[] = [];
    const anchor = vi.fn((_reason: string) => calls.push('anchor'));
    registerCanvasMutationGuard((_, reason) => anchor(reason));
    const resize = vi.fn(() => calls.push('resize'));

    withAppResizeCanvasAnchor(resize)(resizeOptions);

    expect(anchor).toHaveBeenCalledWith('app-resize-canvas');
    expect(resize).toHaveBeenCalledWith(resizeOptions);
    expect(calls).toEqual(['anchor', 'resize']);
  });
});
