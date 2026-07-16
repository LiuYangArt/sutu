import type { FreeTransformGpuPreviewPayload } from '../freeTransform/types';
import type { CompositeMovePreviewPayload } from '../movePreviewGpuSync';

export type FloatingEditPresentation =
  | {
      readonly kind: 'move';
      readonly payload: CompositeMovePreviewPayload;
      readonly generation: number;
    }
  | {
      readonly kind: 'transform';
      readonly payload: FreeTransformGpuPreviewPayload;
      readonly generation: number;
    };

/** Canvas composite reads one presentation owner instead of resolving tool priority itself. */
export class FloatingEditPresentationOwner {
  private generation = 0;
  private active: FloatingEditPresentation | null = null;

  present(
    presentation: Omit<FloatingEditPresentation, 'generation'> & { generation?: number }
  ): number {
    const generation = presentation.generation ?? this.generation + 1;
    if (generation <= this.generation && this.active !== null) return this.generation;
    this.generation = generation;
    this.active = { ...presentation, generation } as FloatingEditPresentation;
    return this.generation;
  }

  clear(kind?: FloatingEditPresentation['kind']): number {
    if (!kind || this.active?.kind === kind) this.active = null;
    this.generation += 1;
    return this.generation;
  }

  current(): FloatingEditPresentation | null {
    return this.active;
  }

  currentGeneration(): number {
    return this.generation;
  }

  beginTransform(payload: FreeTransformGpuPreviewPayload): number {
    return this.present({ kind: 'transform', payload, generation: this.generation + 1 });
  }

  presentMove(payload: CompositeMovePreviewPayload, generation: number): number {
    return this.present({ kind: 'move', payload, generation });
  }

  resetForTests(): void {
    this.generation = 0;
    this.active = null;
  }
}

export const floatingEditPresentationOwner = new FloatingEditPresentationOwner();
