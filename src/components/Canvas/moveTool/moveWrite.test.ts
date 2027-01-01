import { expect, it, vi } from 'vitest';
import { bindMoveWrite } from './moveWrite';
import { markLayerContentChanged } from '@/stores/canvasContentActivity';
import { documentTarget, documentWriteActive } from '@/document/transactions';
import { commitFullLayerMove } from '../moveToolSelectionPreview';
import { LayerRenderer } from '@/utils/layerRenderer';
it.each([true, false])(
  'accepts only staged GPU changes or baseline uploads (conflict=%s)',
  (conflict) => {
    const current = new LayerRenderer(4, 4);
    current.createLayer('a', {});
    const writer = bindMoveWrite({ current }, 'a');
    const before = documentTarget().expectedRevision;
    writer.stage(() => {
      expect(documentWriteActive()).toBe(true);
      markLayerContentChanged('a');
      markLayerContentChanged('a');
    });
    expect(documentWriteActive()).toBe(false);
    markLayerContentChanged('a', true);
    const save = vi.fn();
    if (conflict) {
      markLayerContentChanged('b');
      expect(() => writer.publish(save)).toThrow('STALE_MOVE');
      expect(save).not.toHaveBeenCalled();
    } else {
      writer.publish(save);
      expect(save).toHaveBeenCalledOnce();
    }
    expect(documentTarget().expectedRevision).toBe(before + (conflict ? 0 : 1));
  }
);
it('redraws the rollback canvas at the original origin on history failure', () => {
  const canvas: { getContext(kind: '2d'): Pick<CanvasRenderingContext2D, 'drawImage'> | null } =
    HTMLCanvasElement.prototype;
  const context = vi
    .spyOn(canvas, 'getContext')
    .mockReturnValueOnce({ drawImage: () => undefined });
  const drawImage = vi.fn();
  const layerCtx = {
    canvas: document.createElement('canvas'),
    clearRect: vi.fn(),
    drawImage,
  } as unknown as CanvasRenderingContext2D;
  expect(() =>
    commitFullLayerMove({
      layerCtx,
      width: 4,
      height: 4,
      offsetX: 2,
      offsetY: 1,
      publish: () => {
        throw Error('history');
      },
    })
  ).toThrow('history');
  context.mockRestore();
  const snapshot = drawImage.mock.calls[0]?.[0];
  expect(snapshot).toBeInstanceOf(HTMLCanvasElement);
  expect(drawImage).toHaveBeenNthCalledWith(1, snapshot, 2, 1);
  expect(drawImage).toHaveBeenLastCalledWith(snapshot, 0, 0);
});
