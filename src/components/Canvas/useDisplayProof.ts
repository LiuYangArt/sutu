import { useEffect, useRef, type RefObject } from 'react';
import type { GpuCanvasRenderer } from '@/gpu/layers/GpuCanvasRenderer';
import { registerDisplay } from '@/document/displayActions';
import { onDocumentRetired } from '@/stores/desktopWorkspaceState';
import { inputBlocked } from '@/document/transactions';

export function useDisplayProof(
  enabled: boolean,
  renderer: RefObject<GpuCanvasRenderer | null>,
  render: () => void
) {
  const refresh = useRef(render);
  refresh.current = render;
  useEffect(() => {
    if (!enabled) return;
    const clear = () => renderer.current?.setDisplayProof?.(null);
    const release = onDocumentRetired(clear);
    const detach = registerDisplay({
      active: () => !!renderer.current?.hasDisplayProof?.(),
      set(table) {
        const gpu = renderer.current;
        if (!gpu || inputBlocked()) throw Error('DISPLAY_BUSY');
        gpu.setDisplayProof(table);
        refresh.current();
      },
    });
    return () => {
      detach();
      release();
      clear();
    };
  }, [enabled, renderer]);
}
