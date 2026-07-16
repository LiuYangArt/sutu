import type { FloatingEditMode, FloatingEditPhase } from './types';

export type FloatingEditTraceEventName =
  | 'open'
  | 'mode-transition'
  | 'preview-scheduled'
  | 'preview-presented'
  | 'close-started'
  | 'close-finished'
  | 'close-failed';

export interface FloatingEditTraceEvent {
  readonly event: FloatingEditTraceEventName;
  readonly sessionId: string;
  readonly generation: number;
  readonly mode: FloatingEditMode;
  readonly phase: FloatingEditPhase;
  readonly presentationOwner: FloatingEditMode | null;
  readonly historyTransaction: 'active' | 'finalized' | 'rolled-back';
  readonly resourceLease: 'active' | 'released';
}

export interface FloatingEditTraceSink {
  record(event: FloatingEditTraceEvent): void;
}

export class InMemoryFloatingEditTrace implements FloatingEditTraceSink {
  readonly events: FloatingEditTraceEvent[] = [];

  record(event: FloatingEditTraceEvent): void {
    this.events.push(event);
  }
}
